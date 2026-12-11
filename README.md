# Pump.fun Paper Sprint — Two-Tier Rider

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Tiiashtf/makefun-pumpfun-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Tiiashtf/makefun-pumpfun-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c): it trades pump.fun tokens on a forward replay of real Solana chain data (`agent-fun/replay/v2`), with 10 SOL of paper capital, no real funds involved.

## Strategy

Two tiers, found by sweeping the kit's dev dataset offline with exact fill math and the 2-slot latency modelled:

- **Tier A — mature curves.** Buys a curve once it holds ≥ 40 SOL of real reserves, has ≥ 3 distinct buyers in its last 15 trades, net SOL flowing in, and a price that is not falling. Size is the 1%-of-real-reserve cap (0.5 SOL target). Exits on a 15% take-profit, on a creator sell, or after 300 slots. About 40% of such curves complete, and the take-profit catches the completion run-up: **+0.39 SOL on the 24h dev window**.
- **Tier B — young crowded curves.** Buys curves at 10–20 SOL with ≥ 8 distinct buyers and the price up ≥ 5% over the last 15 trades, at the minimum 0.01 SOL size, same exits (450-slot hold). Near breakeven on its own; it exists to clear the competition's minimum bar (a ≥ 0.01 SOL round trip on ≥ 20 coins), so it is capped at 25 entries per run and cannot eat tier A's profit.

Combined dev result: **+0.48 SOL net PnL, 64 coins, 66 round trips, 45% win rate, 4.2% max drawdown** — guardrails met, still positive at 2× fees.

## What is in the repo

- `main.ts` — the bot. Runs as `node main.ts` under the grader (Node 22.18+); fully deterministic, no clock, no randomness, no I/O.
- `vendor/makefun-bot.ts` — the kit's bot shim, copied unchanged.
- `LICENSE` — MIT.
- `.makefun/owner.json` — the claim file naming the entry wallet.

## Run it locally

```sh
node --version  # 22.18 or later
```

Grade it with the kit's CLI (from the unpacked kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

## License

MIT — see `LICENSE`.
