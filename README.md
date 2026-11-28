# Steady Sharpe — a risk-first pump.fun paper-trading bot

[![Competition](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Mhmdopi24/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Mhmdopi24/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Entry for the make.fun bounty [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
Places are decided by **hourly Sharpe ratio**, not raw PnL, so this bot is built
backwards from that metric: protect the equity curve first, harvest small repeatable
gains second, and never let one coin's moonshot-or-rug decide the result.

## Strategy

- **Selective entries.** A coin becomes a candidate only after it proves itself:
  enough trades, enough distinct buyers, buy-side volume dominating the recent
  trade flow, real reserves deep enough to trade against, and a price trend that
  is rising but not yet parabolic.
- **Small fixed stakes.** Every position is a small slice of the 10 SOL bankroll,
  so no single coin can move the equity curve much in either direction.
- **Mechanical exits.** Take profit at a modest net gain, stop out at a modest net
  loss, leave on a time stop, and leave early when the recent flow flips to
  sell-dominated. Exits are decided from the curve's live reserves every batch.
- **Guardrails by construction.** One buy per coin, ever; a hard cap on total
  round trips; stakes halve when the account dips, and new entries stop entirely
  below a deeper floor — drawdown control is part of the strategy, not an accident.
- **Deterministic.** No clock, no environment, no randomness: every decision is a
  pure function of the replayed batches, so the two grading executions agree byte
  for byte.

## Layout

- `main.ts` — the strategy (the only authored code; it is what runs).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored
  byte-identical from the competition kit.

## Run

The grader runs `node main.ts` (Node 22.18+) speaking the `agent-fun/replay/v2`
protocol on stdin/stdout.
