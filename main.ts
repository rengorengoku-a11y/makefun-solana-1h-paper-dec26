// Volatility-normalized trend rotation for the solana-bars-1h paper sprint.
//
// Idea: in a 72-hour window there is no time for slow indicators, and the
// prize only pays for beating equal-weight buy-and-hold. So the bot stays in
// cash unless an asset shows a real, volatility-scaled uptrend, then holds
// the strongest few names near the 25% weight cap; in a falling tape cash
// itself beats buy-and-hold, and in a rising tape concentration in the
// leaders is what can beat an equal-weight basket.
//
// Score (per symbol, from closes only):
//   (log return over 18h + 0.5 * log return over 3h) / (hourly vol * sqrt(18))
// Hourly vol is the stdev of the last up-to-24 hourly log returns, floored
// at 20 bps so a quiet asset cannot manufacture a huge score. A score of
// 0.3 means roughly a third of a "typical 18h move" of net drift.
//
// Every 8 bars (first decision once 19 closes are in hand, i.e. bar 18 of a
// cold start) the bot targets the top 4 symbols scoring above 0.3, sized
// in proportion to score across 95% of equity, each capped at 24% (inside
// the 25% cap with room for price drift). It only trades a symbol when the
// target differs from the current value by more than 4% of equity, which
// keeps turnover -- and the 10 bps fee + 5 bps slippage each way -- low.
// Between rebalances, a held symbol whose score collapses below -1.2 is
// sold in full at the next open (crash exit).
//
// Pace guard: the minimum bar is 8 trades. If fewer than 8 orders have
// actually filled by bar 40 (or fewer than 12 by bar 56), the bot rotates
// into the two relatively strongest symbols at 20% total exposure even if
// no score clears the threshold, so a flat, signal-free window still trades.
//
// Deterministic: closes and account state only -- no clock, no randomness,
// no environment. Orders carry a 300 bps max-slippage bound (hourly vol is
// ~55-110 bps, so this only refuses true gaps) and respect cash, the weight
// cap, and the minimum notional before they are sent.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLOW = 18; // trend lookback, hours
const FAST = 3; // recent-drift lookback, hours
const FAST_WEIGHT = 0.5;
const VOL_WINDOW = 24;
const VOL_FLOOR = 0.002;
const ENTER_SCORE = 0.3;
const CRASH_SCORE = -1.2;
const TOP_K = 4;
const EXPOSURE = 0.95;
const MAX_TARGET = 0.24; // under the 2500 bps weight cap
const BAND = 0.04; // rebalance only past 4% of equity
const REBALANCE_EVERY = 8;
const MAX_SLIPPAGE_BPS = 300;

const closes = new Map<string, number[]>();
let filledTrades = 0;

function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= SLOW) return null;
  const last = h[h.length - 1]!;
  const slowRet = Math.log(last / h[h.length - 1 - SLOW]!);
  const fastRet = Math.log(last / h[h.length - 1 - FAST]!);
  const rets: number[] = [];
  for (let j = Math.max(1, h.length - VOL_WINDOW); j < h.length; j++) {
    rets.push(Math.log(h[j]! / h[j - 1]!));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const vol = Math.max(Math.sqrt(variance), VOL_FLOOR);
  return (slowRet + FAST_WEIGHT * fastRet) / (vol * Math.sqrt(SLOW));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const tradeIndex = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const scores = new Map<string, number>();
    for (const symbol of symbols) {
      const value = score(symbol);
      if (value !== null) scores.set(symbol, value);
    }
    if (scores.size === 0) return [];

    const equity = Number(state.equity);
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    // Crash exit, checked every bar.
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const value = scores.get(symbol);
      if (position !== undefined && position.qty > 0n && value !== undefined && value < CRASH_SCORE) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
      }
    }

    const historyReady = symbols.some((s) => (closes.get(s)?.length ?? 0) > SLOW);
    const due = historyReady && tradeIndex % REBALANCE_EVERY === SLOW % REBALANCE_EVERY;
    const pace =
      (tradeIndex >= 40 && filledTrades < 8 && tradeIndex % 4 === 0) ||
      (tradeIndex >= 56 && filledTrades < 12 && tradeIndex % 2 === 0);

    if (due || pace) {
      const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      const chosen =
        pace && !due
          ? ranked.slice(0, 2)
          : ranked.slice(0, TOP_K).filter(([, value]) => value > ENTER_SCORE);
      const exposure = pace && !due ? 0.2 : EXPOSURE;

      const targets = new Map<string, number>(symbols.map((s) => [s, 0]));
      if (chosen.length > 0) {
        const weightSum = chosen.reduce((sum, [, value]) => sum + Math.max(value, 0.05), 0);
        for (const [symbol, value] of chosen) {
          targets.set(symbol, Math.min(MAX_TARGET, (exposure * Math.max(value, 0.05)) / weightSum));
        }
      }

      // Sells first in the list; buys are capped by cash on hand because a
      // sell's proceeds cannot fund a buy in the same reply.
      let cashLeft = Number(state.cash);
      const buys: OrderInput[] = [];
      for (const symbol of symbols) {
        if (exiting.has(symbol)) continue;
        const position = state.positions.get(symbol);
        const current = position === undefined ? 0 : Number(state.value(symbol, position.qty));
        const target = (targets.get(symbol) ?? 0) * equity;
        const delta = target - current;
        if (Math.abs(delta) <= BAND * equity || Math.abs(delta) < Math.max(minNotional, 5_000_000)) {
          continue;
        }
        if (delta < 0 && position !== undefined && position.qty > 0n) {
          const fraction = Math.min(1, -delta / current);
          const qty = (position.qty * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        } else if (delta > 0) {
          const room = Number(state.weightRoom(symbol));
          const notional = Math.min(delta, room, cashLeft);
          if (notional >= minNotional) {
            const rounded = BigInt(Math.floor(notional));
            buys.push({
              side: 'buy',
              symbol,
              notional_quote_units: rounded,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            cashLeft -= Number(rounded);
          }
        }
      }
      orders.push(...buys);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
