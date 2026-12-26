# solana-hourly-dec26

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/plm34554a/solana-hourly-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/plm34554a/solana-hourly-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic hourly Solana trading bot for the bars-replay harness. It ranks the universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF and peers) by volatility-scaled multi-horizon momentum (6h/18h/42h), holds the top three names in a genuine uptrend sized inversely to trailing volatility, scales gross exposure with market breadth, and applies a drawdown brake plus a per-name air-pocket exit. Rebalances run every four bars behind a no-trade band to keep fees and pool impact small; rotations stage sells before buys since proceeds cannot fund same-reply buys. No clock, environment or randomness is read, so two runs on the same bars produce byte-identical order logs.

## Run it

```sh
node main.ts   # speaks bars-replay/v1: hello/batch JSON lines on stdin, reply lines on stdout
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
