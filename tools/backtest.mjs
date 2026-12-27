// Local replay driver for the dev window (not run by the grader).
// Feeds a bot the agent-fun/bars-replay/v1 protocol over a slice of the kit
// dataset and applies the published market model approximately: orders
// decided on bar k fill at bar k+1's open with 5 bps slippage, constant-
// product impact against that bar's o_depth, and a 10 bps fee; positions
// flatten at the last close against c_depth. Buy-and-hold / hold-cash
// comparisons come from running the kit baselines through this same driver.
//
// Usage: node tools/backtest.mjs <kit-dataset-dir> <bot-main.ts> [start:end ...]
// Prints one JSON line per window; run it twice and diff to check that the
// bot's replies are byte-identical (the reply hash is included).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';

const [datasetDir, botPath, ...windowArgs] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(join(datasetDir, 'manifest.json'), 'utf8'));
const symbols = manifest.symbols.map((s) => ({
  symbol: s.symbol,
  mint: s.mint,
  price_scale: s.price_scale,
  qty_scale: s.qty_scale,
}));
const bars = {};
for (const s of manifest.symbols) {
  const text = gunzipSync(readFileSync(join(datasetDir, s.file))).toString('utf8');
  bars[s.symbol] = text.trim().split('\n').map((line) => JSON.parse(line));
}
const totalBars = bars[symbols[0].symbol].length;
const windows = windowArgs.length
  ? windowArgs.map((w) => w.split(':').map(Number))
  : [[0, totalBars]];

const CAPITAL = 10_000; // USDC
const FEE = 0.001;
const SLIP = 0.0005;

function priceUsd(symbol, raw) {
  const meta = symbols.find((s) => s.symbol === symbol);
  return Number(BigInt(raw)) / 10 ** meta.price_scale;
}
function impact(symbol, bar, amountUsd, depthKey) {
  let factor = 1;
  for (const depth of bar[depthKey]) factor += amountUsd / (Number(BigInt(depth)) / 1e6);
  return factor;
}

async function runWindow(start, end) {
  const child = spawn('node', [botPath], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  const replyWaiters = [];
  const replyHash = createHash('sha256');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      replyHash.update(line + '\n');
      const waiter = replyWaiters.shift();
      if (waiter) waiter(JSON.parse(line));
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const nextReply = () => new Promise((resolve) => replyWaiters.push(resolve));

  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols,
    capital: { quote: 'USDC', quote_scale: 6, quote_units: String(CAPITAL * 1e6) },
    bar_interval: '1h',
    first_close_ms: bars[symbols[0].symbol][start].t,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  });

  let cash = CAPITAL;
  const held = new Map(); // symbol -> {qty (units), cost (USDC)}
  let pending = [];
  let trades = 0;
  let peak = CAPITAL;
  let maxDrawdown = 0;

  const accountMsg = (barIndex) => {
    let equity = cash;
    const positions = [];
    for (const [symbol, pos] of held) {
      if (pos.qty <= 0) continue;
      const meta = symbols.find((s) => s.symbol === symbol);
      equity += pos.qty * priceUsd(symbol, bars[symbol][barIndex].c);
      positions.push({
        symbol,
        qty: String(Math.round(pos.qty * 10 ** meta.qty_scale)),
        cost_quote_units: String(Math.round(pos.cost * 1e6)),
      });
    }
    return {
      cash_quote_units: String(Math.round(cash * 1e6)),
      positions,
      equity_quote_units: String(Math.round(equity * 1e6)),
    };
  };

  for (let i = start; i < end; i++) {
    const fills = [];
    for (const order of pending) {
      const bar = bars[order.symbol][i];
      const open = priceUsd(order.symbol, bar.o);
      if (order.side === 'buy') {
        const notional = Number(BigInt(order.notional_quote_units)) / 1e6;
        const fillPrice = open * (1 + SLIP) * impact(order.symbol, bar, notional, 'o_depth');
        const qty = (notional * (1 - FEE)) / fillPrice;
        cash -= notional;
        const pos = held.get(order.symbol) ?? { qty: 0, cost: 0 };
        pos.qty += qty;
        pos.cost += notional;
        held.set(order.symbol, pos);
        trades++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: i - 1 - start, fill_bar: i - start, price: bar.o, qty: String(Math.round(qty * 1e6)), notional_quote_units: order.notional_quote_units, fee_quote_units: String(Math.round(notional * FEE * 1e6)) });
      } else {
        const meta = symbols.find((s) => s.symbol === order.symbol);
        const pos = held.get(order.symbol) ?? { qty: 0, cost: 0 };
        const qty = Math.min(Number(BigInt(order.qty)) / 10 ** meta.qty_scale, pos.qty);
        const gross = qty * open;
        const proceeds = (gross / ((1 + SLIP) * impact(order.symbol, bar, gross, 'o_depth'))) * (1 - FEE);
        cash += proceeds;
        pos.cost = pos.qty > 0 ? pos.cost * (1 - qty / pos.qty) : 0;
        pos.qty -= qty;
        if (pos.qty < 1e-12) held.delete(order.symbol);
        else held.set(order.symbol, pos);
        trades++;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: i - 1 - start, fill_bar: i - start, price: bar.o, qty: order.qty, notional_quote_units: String(Math.round(proceeds * 1e6)), fee_quote_units: String(Math.round(gross * FEE * 1e6)) });
      }
    }
    pending = [];

    const account = accountMsg(i);
    const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);

    send({
      type: 'batch',
      seq: i - start,
      t: bars[symbols[0].symbol][i].t,
      bars: symbols.map((s) => ({ symbol: s.symbol, ...bars[s.symbol][i] })),
      fills,
      account,
    });
    const reply = await nextReply();
    if (i < end - 1) pending = reply.orders;
  }

  // Flatten at the last close.
  let final = cash;
  let flattenTrades = 0;
  for (const [symbol, pos] of held) {
    const bar = bars[symbol][end - 1];
    const gross = pos.qty * priceUsd(symbol, bar.c);
    final += (gross / ((1 + SLIP) * impact(symbol, bar, gross, 'c_depth'))) * (1 - FEE);
    flattenTrades++;
  }
  send({
    type: 'done',
    seq: end - start,
    reason: 'end_of_data',
    account: { cash_quote_units: String(Math.round(final * 1e6)), positions: [], equity_quote_units: String(Math.round(final * 1e6)) },
  });
  child.stdin.end();
  await new Promise((resolve) => child.on('exit', resolve));

  return {
    window: [start, end],
    bars: end - start,
    final_usdc: Number(final.toFixed(2)),
    net_pnl_usdc: Number((final - CAPITAL).toFixed(2)),
    trades,
    flatten_trades: flattenTrades,
    max_drawdown_pct: Number((maxDrawdown * 100).toFixed(2)),
    reply_sha256: replyHash.digest('hex'),
  };
}

for (const [start, end] of windows) {
  console.log(JSON.stringify(await runWindow(start, end)));
}
