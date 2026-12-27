# Strategy notes

## Problem shape

The final window is 72 hourly bars that do not exist yet when entries
close, over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, starting
from cash with no warm-up guaranteed. A prize requires net PnL above
equal-weight buy-and-hold, plus at least 8 trades and ≤25% max drawdown.
That asymmetry drives the design:

- If the tape falls, buy-and-hold loses on all 7 names; holding cash (or
  near-cash) beats it by construction.
- If the tape rises, cash cannot beat buy-and-hold; only concentration in
  the strongest names (up to the 25% weight cap each) can.
- So the bot needs a fast, cold-start trend test that says "invest, and in
  these names" within the first day, and otherwise sits still — while
  still trading enough to clear the 8-trade bar in a flat window.

## Signal

Per symbol, from closes only:

```
score = (log return 18h + 0.5 * log return 3h) / (hourly vol * sqrt(18))
```

Hourly vol is the stdev of the last up-to-24 hourly log returns, floored
at 20 bps. Dividing by vol puts a quiet asset (WETH, ~55 bps/h on dev)
and a wild one (FARTCOIN, ~109 bps/h) on the same scale, so ranking is by
drift per unit of noise, not raw return. The 3h term makes the score react
to a fresh turn without letting one bar dominate. On the dev window,
short-horizon (≤4h) returns were weakly positively autocorrelated while
12–24h moves partly mean-reverted inside the downtrend; an 18h
vol-normalized drift with a 0.3 entry threshold was the setting that held
up across overlapping 72-bar slices and on a sign-flipped (mirrored) copy
of the dev tape used as an uptrend sanity check, where faster lookbacks
(8–12h) and hourly rebalancing churned fees and lagged.

## Portfolio rules

- Rebalance every 8 bars; first decision at bar 18 (19 closes). Seven
  decisions in a 72-bar window.
- Target the top 4 symbols with score > 0.3, weights proportional to score
  across 95% of equity, each capped at 24%.
- Trade a symbol only when |target − current| > 4% of equity. Round-trip
  cost is ~30 bps plus impact, so small adjustments are never worth it.
- Crash exit: a held symbol scoring below −1.2 is sold in full at the next
  open, checked every bar, not just at rebalances.
- Pace guard: if filled trades < 8 by bar 40 (or < 12 by bar 56), rotate
  into the two relatively strongest symbols at 20% total exposure even if
  nothing clears 0.3. This bounds the cost of meeting the trade minimum
  while guaranteeing it in a signal-free window.
- Every order: 300 bps max-slippage bound; buys capped by cash on hand
  (sell proceeds cannot fund same-reply buys), by remaining weight room,
  and by the minimum notional.

## Validation

Dev window: 136 hourly bars, equal-weight −8.7% (every symbol down).
Cold-start slices via `tools/backtest.mjs`; buy-and-hold is the kit
baseline through the same driver. See README for the table. Headlines:
fit (0–89) +46.64 USDC / 22 trades; holdout (90–135) −50.27 / 8 trades
(+4 flatten), final balance 9,949.73 vs 9,785.11 buy-and-hold and
10,000.00 hold-cash; last-72 rehearsal −89.99 / 13 trades vs −311.78
buy-and-hold; full dev −6.19 / 26 trades / 1.67% max drawdown vs −869.34
buy-and-hold. Kit `grade-local` agrees: −6,177,960 micro-USDC, 26 trades,
drawdown 0.01667, compliant, reproduced across two executions.

Honest limits: one 136-bar downtrend is weak evidence. Parameters were
chosen for robustness across slices and the mirrored-tape check rather
than best dev PnL (several nearby settings scored higher on dev and were
rejected for worse holdout/mirror behaviour). The main risks on the final
window are a sharp V-shaped reversal (the 18h score is late both ways)
and a strong broad rally in the first 18 bars, before the first decision.
