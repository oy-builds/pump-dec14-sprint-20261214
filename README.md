[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/oy-builds/pump-dec14-sprint-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/oy-builds/pump-dec14-sprint-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Launch-Slot Graduation Sniper

Deterministic paper-trading bot for the make.fun `pumpfun-replay` harness
(10 SOL paper capital, 6-hour forward window, ranked by net PnL).

## Strategy

Studying the dev window showed that chasing ordinary momentum loses:
with 2-slot latency and 1.25% curve fees per side, entries after a pump
is visible fill near the local top. The cohort that did keep running
was identifiable in its **very first slot**: a coin whose create slot
ends with at least 25 SOL of real reserves, at least 5 distinct buyers,
and sell flow no more than 10% of buy flow is usually a coordinated
launch still pumping toward curve completion.

- **Sniper sleeve** — buy that cohort in its create slot (sized by the
  harness cap of 1% of real reserves), pyramid adds while the launch
  is at most 18 slots old up to a 1.6 SOL per-coin budget, then exit on
  +80% take-profit, −45% stop, a 28% trailing stop armed at +25%, or a
  130-slot time limit.
- **Explore sleeve** — 0.012 SOL buys of other strong first-slot
  launches (≥3 SOL real, ≥4 buyers), at most 2 concurrent, stopping
  once 26 distinct coins have filled buys. This exists only to clear
  the ≥20 distinct-coin round-trip guardrail in a quiet window at
  minimal expected cost.

No clock, no randomness, no network: decisions depend only on the
hello/batch stream, with mint-string tie-breaking, so both grading
executions produce identical orders.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, zero dependencies)
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte-identical

## License

MIT — see `LICENSE`.
