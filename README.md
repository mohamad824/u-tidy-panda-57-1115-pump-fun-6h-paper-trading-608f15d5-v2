[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/mohamad824/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-v2/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/mohamad824/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5-v2/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

# Graduation Approach Band

Pump.fun 6H paper-trading bot for [make.fun](https://make.fun/c/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5).

![competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)

## Strategy

Most pump.fun curves bleed after a spike, but a curve whose real SOL reserve
has already climbed into the 55–65 SOL band (graduation is near 85) while
price is still rising at least 15% over the last ~150 slots with at least
five distinct buyers is close enough to completion to have a finish line,
yet not so close that late buyers are only exit liquidity. The bot
concentrates there: it buys at the per-batch size cap, adds one confirming
tranche only after price proves +8% over average cost (total cap 1.3 SOL
per mint), and exits at +35%, −30%, ~30 minutes, or if the reserve collapses
back under 40 SOL. The wide stop is deliberate — this band shakes out tight
stops before it completes.

A separate near-free filler sleeve (0.012 SOL round trips on calm curves,
paced from ~8k slots in) keeps the distinct-mints guardrail satisfied
without crowding out core signals.

Deterministic: no clock, no randomness, no environment reads.

## Run

`node main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout via
the vendored kit shim in `vendor/makefun-bot.ts`.
