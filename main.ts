// Pump.fun 6H paper sprint bot (Dec 16 edition).
//
// Protocol shape: the harness sends one hello, then one batch per slot that
// carries events; each batch is answered with a list of orders. Orders
// decided on a batch fill two slots later (latency), so every entry below
// demands enough recent flow that a 2-slot delay does not erase the signal.
//
// Strategy, three sleeves sharing at most 5 open positions:
//   1. Mature momentum: curves a few minutes old with many distinct buyers,
//      buy-dominated flow, a real but not vertical run-up, and price still
//      near its peak. This is the profit sleeve.
//   2. Dip-buy: older liquid curves 30-55% below peak whose flow has turned
//      net-positive again. Smaller stake, mean-reversion exit.
//   3. Guardrail churn: minimum-size round trips on calm, liquid curves,
//      paced by elapsed slot so at least 20 distinct coins complete a
//      >= 0.01 SOL round trip well inside the 6h final window, without
//      paying churn fees on coins the profit sleeves already covered.
//
// Risk: stakes are capped by the 1%-of-real-reserve buy cap, entries stop
// late in the window (a position opened near the end only pays fees), and a
// loss brake halts new sleeve entries after a deep session loss. Fully
// deterministic: no clock, no environment, no randomness.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (variant-tested head-to-head on the dev replay) ----
const P = {
  momStakeSol: 0.20, // momentum stake before the reserve cap
  dipStakeSol: 0.10, // dip-buy stake before the reserve cap
  churnSol: 0.0108, // just over the 0.01 SOL round-trip minimum
  churnHoldSlots: 120, // hold churn coins briefly for drift, then exit
  churnTarget: 22, // distinct round-tripped coins to aim for (bar is 20;
  // variant E: raising the target 24->32 cost 0.0059 SOL in churn fees on
  // dev, ~0.0007 SOL per extra coin, so a 2-coin buffer over the bar keeps
  // guardrail headroom while paying for fewer fee-only round trips; the
  // urgent floor below still forces churn until 22 are done late-window)
  churnDoneBySlot: 38000, // elapsed slot by which pacing wants the target met
  sleeveStopSlot: 47000, // no new sleeve entries after this elapsed slot
  lossBrakeSol: -0.22, // halt new sleeve entries below this session PnL
  // (tightened from -0.35: stress copies median -0.02 SOL and the prize
  // needs net PnL > 0, so capping sleeve bleed earlier protects the
  // guardrail-churn-only downside; churn itself is never braked)
};

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL in lamports

interface Coin {
  firstSlot: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  trades: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  flowEma: number; // signed SOL flow, decayed with a ~300-slot half-life-ish
  flowSlot: number;
  lastTradeSlot: number;
  samples: { slot: number; price: number }[]; // sparse price history
  cooldownUntil: number;
}

interface Held {
  sleeve: 'mom' | 'dip' | 'churn';
  entrySlot: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, Held['sleeve']>(); // client_id -> sleeve
const pendingSellMint = new Set<string>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // ... and a later filled sell
let startSlot = -1;
let lastScanSlot = -1;
let realizedSol = 0;
const spentByMint = new Map<string, number>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt); // lamports per token unit
}

function coinFor(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      firstSlot: slot, firstPrice: price, peakPrice: price, price,
      trades: 0, buyers: new Set(), buySol: 0, sellSol: 0,
      flowEma: 0, flowSlot: slot, lastTradeSlot: slot,
      samples: [{ slot, price }], cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      coinFor(e.mint, e.slot, p);
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const c = coinFor(e.mint, e.slot, p);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const dt = Math.max(0, e.slot - c.flowSlot);
      c.flowEma *= Math.exp(-dt / 300);
      c.flowSlot = e.slot;
      c.flowEma += e.is_buy ? sol : -sol;
      if (e.is_buy) { c.buySol += sol; if (c.buyers.size < 400) c.buyers.add(e.user); }
      else c.sellSol += sol;
      c.trades += 1;
      c.price = p;
      if (p > c.peakPrice) c.peakPrice = p;
      if (c.firstPrice === 0) c.firstPrice = p;
      c.lastTradeSlot = e.slot;
      const last = c.samples[c.samples.length - 1];
      if (!last || e.slot - last.slot >= 50) {
        c.samples.push({ slot: e.slot, price: p });
        if (c.samples.length > 48) c.samples.shift();
      }
    }
  }
}

function momentum(c: Coin, slot: number, lookback: number): number {
  // Price change versus the sample closest to `lookback` slots ago.
  let old = c.samples[0];
  for (const s of c.samples) {
    if (s.slot <= slot - lookback) old = s;
    else break;
  }
  if (!old || old.price === 0 || slot - old.slot < lookback / 2) return 0;
  return c.price / old.price - 1;
}

function valueRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return 1;
  const value = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  return value / Number(pos.cost_lamports);
}

function exits(state: BotState, slot: number, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    if (pendingSellMint.has(mint)) continue;
    const h = held.get(mint) ?? { sleeve: 'mom' as const, entrySlot: slot, peakRatio: 1 };
    const ratio = valueRatio(state, mint);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    held.set(mint, h);
    const age = slot - h.entrySlot;
    const c = coins.get(mint);
    const stale = c !== undefined && slot - c.lastTradeSlot > 900;
    let sell = false;
    if (h.sleeve === 'churn') {
      sell = age >= P.churnHoldSlots || ratio >= 1.03 || ratio <= 0.94;
    } else if (h.sleeve === 'mom') {
      sell =
        ratio >= 1.55 ||
        ratio <= 0.89 ||
        (h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.88) ||
        age >= 750 ||
        (stale && ratio < 1.02);
    } else {
      sell =
        ratio >= 1.34 ||
        ratio <= 0.86 ||
        (h.peakRatio >= 1.15 && ratio <= h.peakRatio * 0.90) ||
        age >= 900 ||
        (stale && ratio < 1.0);
    }
    if (sell) {
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: h.sleeve === 'churn' ? 900 : 1600,
      });
      pendingSellMint.add(mint);
    }
  }
}

function tryBuy(
  state: BotState, mint: string, stakeSol: number,
  sleeve: Held['sleeve'], slippageBps: number, orders: OrderInput[],
): boolean {
  const cap = state.maxBuyLamports(mint);
  const want = BigInt(Math.floor(stakeSol * SOL));
  const amount = want < cap ? want : (cap * 97n) / 100n;
  if (amount < MIN_ROUND_TRIP) return false;
  if (amount + state.txFeeLamports() > state.freeCashLamports()) return false;
  const id = state.clientId();
  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: slippageBps, client_id: id });
  pendingBuy.set(id, sleeve);
  return true;
}

function entries(state: BotState, slot: number, orders: OrderInput[]): void {
  const elapsed = slot - startSlot;
  const open = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
  if (open >= state.hello.caps.max_open_positions) return;
  const churnOpen = [...held.values()].filter((h) => h.sleeve === 'churn').length;
  const churnDone = roundTripped.size;
  const paceWanted = Math.min(P.churnTarget, Math.floor((elapsed / P.churnDoneBySlot) * P.churnTarget) + 2);
  const churnBehind = churnDone + churnOpen < paceWanted;
  const churnUrgent = elapsed > 30000 && churnDone < 22;
  const sleevesAllowed = elapsed < P.sleeveStopSlot && realizedSol > P.lossBrakeSol;
  // After a solid profit, halve sleeve stakes: a prize needs PnL > 0, so
  // protecting a banked gain beats chasing the same variance.
  // Threshold lowered 0.4 -> 0.12 in revision: dev net was only +0.044 SOL
  // and stress median negative, so 0.4 would almost never arm; 0.12 arms
  // after one solid sleeve win while the 1%-of-reserve cap (variant B)
  // still binds small-reserve entries either way.
  const stakeScale = realizedSol > 0.12 ? 0.5 : 1;

  interface Cand { mint: string; score: number; sleeve: Held['sleeve']; stake: number; slip: number }
  const cands: Cand[] = [];

  for (const [mint, c] of coins) {
    if (state.positions.has(mint) || held.has(mint)) continue;
    if (slot < c.cooldownUntil) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const rq = Number(curve.real_quote_reserves) / SOL;
    const age = slot - c.firstSlot;
    const sellShare = c.buySol > 0 ? c.sellSol / c.buySol : 1;
    const runup = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
    const offPeak = c.peakPrice > 0 ? c.price / c.peakPrice : 1;
    const mom200 = momentum(c, slot, 200);
    const quiet = slot - c.lastTradeSlot <= 250;

    if (sleevesAllowed && quiet && age >= 150 && age <= 3600 && rq >= 6 && rq <= 140 &&
        c.trades >= 25 && c.buyers.size >= 15 && sellShare <= 0.30 &&
        runup >= 1.3 && runup <= 5 && offPeak >= 0.82 &&
        c.flowEma >= 0.10 && mom200 >= 0.02 && mom200 <= 0.60) {
      const score = c.flowEma * 2 + mom200 + Math.min(c.buyers.size, 60) / 100 - sellShare;
      cands.push({ mint, score, sleeve: 'mom', stake: P.momStakeSol * stakeScale, slip: 700 });
      continue;
    }
    if (sleevesAllowed && quiet && age >= 600 && rq >= 10 && rq <= 160 &&
        c.trades >= 40 && c.buyers.size >= 20 && sellShare <= 0.45 &&
        offPeak >= 0.45 && offPeak <= 0.70 && c.flowEma >= 0.15 && mom200 >= -0.05) {
      const score = c.flowEma + (0.70 - offPeak);
      cands.push({ mint, score, sleeve: 'dip', stake: P.dipStakeSol * stakeScale, slip: 500 });
      continue;
    }
    // Guardrail churn: calm, liquid, gently bid curves we have not covered.
    if ((churnBehind || churnUrgent) && !boughtBig.has(mint) && quiet &&
        age >= 300 && rq >= 2.5 && rq <= 90 && c.trades >= 30 &&
        sellShare <= (churnUrgent ? 0.65 : 0.5) && offPeak >= 0.8 &&
        c.flowEma >= (churnUrgent ? -0.05 : 0.02) && mom200 >= -0.03 && mom200 <= 0.25) {
      cands.push({ mint, score: -1 + c.flowEma, sleeve: 'churn', stake: P.churnSol, slip: 400 });
    }
  }

  cands.sort((a, b) => b.score - a.score);
  let slotsLeft = state.hello.caps.max_open_positions - open;
  let churnSlots = churnUrgent ? 3 : 2;
  // Keep one seat for churn while behind pace, so sleeves cannot starve it.
  const sleeveCap = churnBehind && churnOpen === 0 ? slotsLeft - 1 : slotsLeft;
  let sleeveBuys = 0;
  for (const cand of cands) {
    if (slotsLeft <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (cand.sleeve === 'churn') {
      if (churnOpen + (2 - churnSlots) >= (churnUrgent ? 3 : 2) && churnSlots <= 0) continue;
      if (churnSlots <= 0) continue;
    } else if (sleeveBuys >= sleeveCap) {
      continue;
    }
    if (tryBuy(state, cand.mint, cand.stake, cand.sleeve, cand.slip, orders)) {
      slotsLeft -= 1;
      if (cand.sleeve === 'churn') churnSlots -= 1;
      else sleeveBuys += 1;
      const c = coins.get(cand.mint);
      if (c) c.cooldownUntil = slot + 1600; // no immediate re-entry either way
    }
  }
}

await runBot({
  onHello(state) {
    // hello arrives once, before the first batch of orders is decided.
    void state;
  },
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const sleeve = pendingBuy.get(f.client_id);
        pendingBuy.delete(f.client_id);
        if (f.status === 'filled') {
          held.set(f.mint, { sleeve: sleeve ?? 'mom', entrySlot: f.slot, peakRatio: 1 });
          spentByMint.set(f.mint, (spentByMint.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / SOL);
          if (BigInt(f.quote_lamports) >= MIN_ROUND_TRIP) boughtBig.add(f.mint);
        }
      } else {
        pendingSellMint.delete(f.mint);
        if (f.status === 'filled') {
          realizedSol += Number(BigInt(f.quote_lamports)) / SOL - (spentByMint.get(f.mint) ?? 0);
          spentByMint.delete(f.mint);
          held.delete(f.mint);
          if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
        }
      }
    }
    observe(batch);
    const orders: OrderInput[] = [];
    exits(state, batch.slot, orders);
    // Scanning every curve every slot is wasteful; entries are re-evaluated
    // on a fixed slot cadence, exits every batch.
    if (batch.slot - lastScanSlot >= 40) {
      lastScanSlot = batch.slot;
      entries(state, batch.slot, orders);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
