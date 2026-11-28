# Steady Sharpe — a risk-first pump.fun paper-trading bot

[![Competition](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Mhmdopi24/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Mhmdopi24/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Entry for the make.fun bounty [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/c/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
Places are decided by **hourly Sharpe ratio**, not raw PnL, so this bot is built
backwards from that metric: protect the equity curve first, harvest small repeatable
gains second, and never let one coin's moonshot-or-rug decide the result.

## Strategy

- **One segment only.** Offline study of the dev window's 1,222 coins showed
  confirmed momentum, mean reversion and deep-coin scalping all lose several
  percent per round trip after curve fees. The least-bad segment is the
  **launch burst**: a coin that pulls at least 8 distinct buyers and 3 SOL of
  buy volume inside its first 30 seconds — bought immediately, while the burst
  is still alive (fresh buyers in the last 10 seconds), with no single wallet
  dominating the burst (the bundled-launch rug pattern), and never after it has
  already run +200%.
- **Small fixed stakes.** Every position is a small slice of the 10 SOL
  bankroll, so no single coin can move the equity curve much either way.
- **Mechanical exits.** A wide take-profit gives the segment's right tail room;
  a contained stop and a 10-minute time stop recycle the slots. Stop exits
  accept any price — riding a rug while slippage rejections pile up is how one
  coin becomes a third of all losses.
- **Cost discipline.** A tight buy slippage cap refuses late chases for free
  (rejected orders pay nothing), and entries stop for good once 22 round trips
  are done — the guardrail asks for 20, and every extra trade is pure fee drag.
  Entries also pause after two losing round trips, and stop entirely below an
  equity floor.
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
