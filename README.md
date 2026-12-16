# Selective Sleeves, Guardrail Pace

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/bento14/pump-6h-sprint-dec16-4637/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/bento14/pump-6h-sprint-dec16-4637/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 16)](https://make.fun) on make.fun:
a deterministic paper-trading bot for the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only.

## Strategy

Three sleeves share at most 5 open positions, all sized under the
1%-of-real-reserve buy cap:

- **Mature momentum** — curves a few minutes old with many distinct buyers,
  buy-dominated flow, a real but not vertical run-up, price near its peak.
  Exits: +55% take-profit, -11% stop, trailing stop off the peak, time stop.
- **Dip-buy** — older liquid curves 30-55% below peak whose flow has turned
  net-positive again; smaller stake, mean-reversion exits.
- **Guardrail churn** — minimum-size (0.0108 SOL) round trips on calm,
  liquid curves, paced by elapsed slot so at least 20 distinct coins
  complete a >= 0.01 SOL round trip inside the 6-hour window.

New sleeve entries stop late in the window (a late position only pays fees),
and a session loss brake halts sleeve entries after a deep drawdown.
No clock, environment, or randomness: two executions produce identical
action logs.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is, no dependencies)
- `vendor/makefun-bot.ts` — the kit's bot shim, vendored unmodified
- `LICENSE` — MIT
