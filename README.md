# makefun-solana-1h-paper-dec26

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/rengorengoku-a11y/makefun-solana-1h-paper-dec26/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/rengorengoku-a11y/makefun-solana-1h-paper-dec26/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

Vol-normalized 18h trend rotation holds top 4 of 7 Solana assets, rebalances
every 8h, 26 dev trades at 1.67% max drawdown.

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, ranked by `net_pnl` on a 72-hour final window).
It stays in cash unless an asset shows a volatility-scaled uptrend, then
holds the strongest few names near the weight cap — cash beats buy-and-hold
in a falling tape, concentration in the leaders is what can beat an
equal-weight basket in a rising one. See [STRATEGY.md](STRATEGY.md).

## How it trades

- Score per symbol: `(18h log return + 0.5 × 3h log return) / (hourly vol × √18)`,
  hourly vol from the last up-to-24 hourly returns, floored at 20 bps.
- Every 8 bars (first decision at bar 18 of a cold start) target the top 4
  symbols scoring above 0.3, sized by score across 95% of equity, each
  capped at 24% (inside the 2500 bps cap); trade only past a 4%-of-equity
  band so the 10 bps fee + 5 bps slippage does not eat the edge.
- A held symbol whose score falls below −1.2 is sold in full (crash exit).
- Pace guard: fewer than 8 fills by bar 40 (12 by bar 56) forces a small
  rotation into the two relatively strongest symbols, so the 8-trade
  minimum bar is met even in a flat window.
- 300 bps max-slippage bound on every order; buys respect cash on hand,
  weight room, and the minimum notional before they are sent.

## Local validation (dev window, 136 hourly bars, 10,000 USDC)

Split cold-start: fit bars 0–89, holdout bars 90–135, plus the last 72 bars
as a final-window rehearsal. Numbers from `tools/backtest.mjs` (published
market model: next-open fills, 5 bps slippage, pool-depth impact, 10 bps
fee); buy-and-hold is the kit baseline run through the same driver.

| Window | Bot PnL | Bot trades | Bot max DD | Buy-and-hold PnL | Hold-cash PnL |
|---|---|---|---|---|---|
| Fit 0–89 (90 bars) | +46.64 | 22 | 1.26% | −700.36 | 0 |
| Holdout 90–135 (46 bars) | −50.27 | 8 (+4 flatten) | 0.52% | −214.89 | 0 |
| Last 72 bars (64–135) | −89.99 | 13 | 1.26% | −311.78 | 0 |
| Full dev 0–135 (136 bars) | −6.19 | 26 | 1.67% | −869.34 | 0 |

Final balance on the holdout: 9,949.73 USDC (vs 9,785.11 buy-and-hold,
10,000.00 hold-cash). The dev tape fell ~9% equal-weight, so the honest
read is: the bot gives up a little to cash while beating buy-and-hold by
~165–863 USDC on every slice, with drawdown far under the 25% guardrail.

Kit `grade-local` (process driver, worktree) on the full dev window:
net PnL −6,177,960 micro-USDC, 26 trades, 6 distinct symbols, max drawdown
0.01667, constraints compliant, two executions reproduced
(`l1.reproduced: true`). Running `tools/backtest.mjs` twice produces
byte-identical replies (same reply sha256).

## Requirements map

- [x] Deterministic paper bot on `solana-bars-1h` / `bars-forward-72h`, ranked by `net_pnl` — `main.ts`, no clock/random/environment reads
- [x] Harness `agent-fun/bars-replay/v1`, executed twice byte-identical — vendored SDK `vendor/makefun-bars.ts` (byte-identical to kit `sdk/makefun-bars.ts`); grade-local reproduced, backtest reply hashes match across runs
- [x] Minimum bar ≥8 trades, max drawdown ≤25% — 26 dev trades, 1.67% dev drawdown, pace guard for flat final windows
- [x] Beat buy-and-hold to be prize-eligible — cash-in-downtrend / concentrated-in-uptrend design; beat it on every dev slice above
- [x] Capital 10,000 USDC, latency 1 bar, caps (10 positions, 16 orders/bar, 2500 bps weight, no shorts/leverage) — targets ≤24%, long-only, ≤7 orders per reply
- [x] Fees 10 bps + 5 bps slippage, min notional — 4% rebalance band limits turnover; min-notional and weight-room checked before sending
- [x] Runtime node22, entrypoint `main.ts` at repo root, no network, no dependencies
- [x] OSI license — MIT, see `LICENSE`
- [x] Exactly 3 linked live badges above

## Files

- `main.ts` — the bot (strategy + protocol via the vendored SDK)
- `vendor/makefun-bars.ts` — kit SDK, vendored byte-identically
- `tools/backtest.mjs` — local replay driver for dev-window validation (not run by the grader)
- `STRATEGY.md` — design notes and validation detail
- `LICENSE` — MIT
