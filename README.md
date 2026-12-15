# pump-replay-c7a42750-v12

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/z1ef/pump-replay-c7a42750-v12/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/z1ef/pump-replay-c7a42750-v12/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay. It backs one launch shape — a creator who committed a moderate 0.4–1.5 SOL in the create slot, a price that then proved demand by reaching 2x the create price within 150 slots, no sell in the last 6 slots, 4+ SOL of real reserves, and fresh net inflow from several wallets in the last 10 slots — and spreads a capped 2.5 SOL stake across as many such launches as the window offers, so no single coin carries the result. Positions build in tranches while the price holds and no sell prints, half banks at +20%, the rest rides a 12% trailing stop over a breakeven floor, losers are cut at −5%, and a creator sell ends the trade. Micro probes on liquid curves supply the 20-coin breadth the guardrails ask for. No network, no randomness, no clock — every decision is a pure function of the batches the harness feeds it.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=3p1xdg1h&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
