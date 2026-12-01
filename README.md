# FlashCurve

[![FlashCurve](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/nonicon/FlashCurve/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/nonicon/FlashCurve/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

FlashCurve is a paper-trading bot for the [six-hour pump.fun paper trading sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on make.fun. It trades pump.fun memecoins on a replay of chain data. No real money, no real SOL, no real coin is ever launched or traded: every order is simulated by the `agent-fun/replay/v2` harness.

## Strategy

Most new bonding curves are creator dumps, so FlashCurve never chases a launch. It buys only **runners**: coins that

- survived their first minutes (300–3000 slots old),
- already doubled from their create price,
- hold at least 15 SOL of real reserves,
- sit within 15% of their recent high,
- show at least eight distinct buyers with net SOL still flowing in.

Every position is the same small size (0.10 SOL) and exits fast: take profit at +15%, stop loss at −5%, a trailing stop once the position is up 12%, a 1000-slot time limit, or immediately when the creator sells. A coin is entered at most twice. A pace guard keeps the run above the 20-coin guardrail: if coins traded lag behind, tiny 0.012 SOL probe round trips on fresh coins top the count up.

Launch sniping and dip-buying were both tested on the dev window and lost money there, so this bot does neither.

## Development result

Graded locally with the kit (`node cli/makefun.mjs grade-local --kit . --bot . --driver process`):

- Net PnL **+0.204 SOL** (+2.04% on 10 SOL), 90% interval −0.026 … +0.438 SOL
- 190 fills over 70 coins, 95 round trips, 29.5% win rate, max drawdown 0.89%
- Guardrails met: 66 coins hold a round trip of at least 0.01 SOL
- Two executions reproduce byte for byte (fully deterministic: no clock, no randomness, no I/O)

## Layout

- `main.ts` — the whole strategy; the entrypoint the grader runs (`node main.ts`)
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored unchanged

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT. See [LICENSE](LICENSE).
