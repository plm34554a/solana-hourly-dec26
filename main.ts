// Hourly Solana cross-sectional momentum bot (bars-replay/v1).
//
// Wire protocol: the harness sends one JSON line per message on stdin —
// first a `hello` (universe, capital, caps, fees, optional warm-up), then
// one `batch` per hourly bar carrying that bar's OHLCV for every symbol,
// the fills of earlier orders, and the account snapshot. For every batch
// we reply with exactly one JSON line: {type:"reply", seq, orders:[...]}.
// Orders decided on bar k fill at bar k+1's open; a sell's proceeds never
// fund a buy in the same reply, so rotations are staged sell-then-buy.
//
// Strategy (designed for a 72-hour scored window after warm-up):
//   * Score every symbol by multi-horizon momentum (6h/18h/42h log
//     returns, weighted toward the recent leg) divided by its trailing
//     24h hourly volatility — strong, smooth trends rank first.
//   * Hold only the top few names whose 18h trend is actually positive,
//     sized inversely to volatility and capped by the harness weight cap.
//   * Gross exposure scales with market breadth (share of the universe in
//     an uptrend): full size when everything rises, mostly cash when the
//     tape is falling, which is how a long-only book beats buy-and-hold
//     in a down window instead of riding it to the flatten.
//   * A drawdown brake trims exposure as equity falls from its peak, and
//     a per-name air-pocket exit drops anything that gaps down hard.
//   * Rebalances run on a fixed 4-bar cadence with a no-trade band, so
//     turnover (fees + pool impact) stays small relative to the signal.
//
// Deterministic: no clock, no environment, no randomness — the same bars
// always produce byte-identical orders.

import { createInterface } from 'node:readline';

// ------------------------------------------------------------------ types

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  fills: unknown[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ------------------------------------------------------------- parameters

const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [[6, 0.45], [18, 0.35], [42, 0.20]];
const VOL_WINDOW = 24;          // hours of returns for the volatility estimate
const VOL_FLOOR = 0.0035;       // keeps a dead-quiet name from looking infinite-Sharpe
const TOP_N = 3;                // names held at once
const REBALANCE_EVERY = 4;      // bars between scheduled rebalances
const NO_TRADE_BAND = 0.035;    // ignore target drifts under 3.5% of equity
const MIN_GROSS = 0.45;         // exposure floor when at least one trend is up
const AIR_POCKET_6H = -0.045;   // 6h drop that forces an exit
const MAX_SLIPPAGE_BPS = 320;   // room for next-open drift + pool impact
const HISTORY_KEEP = 96;        // closes retained per symbol

// ------------------------------------------------------------------ state

let hello: Hello | null = null;
const scales = new Map<string, HelloSymbol>();
const closes = new Map<string, number[]>();   // log closes, oldest first
const lastCloseRaw = new Map<string, bigint>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let peakEquity = 0n;
let orderCounter = 0;
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight, after sells land
let lastRebalanceSeq = -1000;

function nextId(): string { orderCounter += 1; return `d26-${orderCounter}`; }

function positionValue(symbol: string): bigint {
  const pos = positions.get(symbol);
  const meta = scales.get(symbol);
  const px = lastCloseRaw.get(symbol);
  if (!pos || !meta || px === undefined || !hello) return 0n;
  const num = pos.qty * px * 10n ** BigInt(hello.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

// ---------------------------------------------------------------- signals

interface Signal { symbol: string; score: number; trend18: number; vol: number; ret6: number }

function signalFor(symbol: string): Signal | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 8) return null;
  const n = hist.length;
  const ret = (h: number): number => hist[n - 1] - hist[Math.max(0, n - 1 - h)];
  let momentum = 0;
  let weightUsed = 0;
  for (const [h, w] of LOOKBACKS) {
    if (n - 1 >= Math.min(h, 12)) { momentum += w * ret(h); weightUsed += w; }
  }
  if (weightUsed === 0) return null;
  momentum /= weightUsed;
  // Trailing hourly volatility from log-return differences.
  const span = Math.min(VOL_WINDOW, n - 1);
  let mean = 0;
  const diffs: number[] = [];
  for (let i = n - span; i < n; i += 1) { const d = hist[i] - hist[i - 1]; diffs.push(d); mean += d; }
  mean /= diffs.length;
  let variance = 0;
  for (const d of diffs) variance += (d - mean) * (d - mean);
  const vol = Math.sqrt(variance / Math.max(1, diffs.length - 1));
  return {
    symbol,
    score: momentum / (vol + VOL_FLOOR),
    trend18: ret(18),
    vol,
    ret6: ret(6),
  };
}

/** Target weights (fraction of equity) for the coming bars. */
function targetWeights(): Map<string, number> {
  const targets = new Map<string, number>();
  if (!hello) return targets;
  const signals: Signal[] = [];
  for (const { symbol } of hello.symbols) {
    const s = signalFor(symbol);
    if (s) signals.push(s);
  }
  if (signals.length === 0) return targets;

  const breadth = signals.filter((s) => s.trend18 > 0).length / signals.length;
  const ranked = signals
    .filter((s) => s.trend18 > 0 && s.score > 0)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, Math.min(TOP_N, hello.caps.max_open_positions));
  if (ranked.length === 0) return targets; // nothing trending up: stay in cash

  // Gross exposure: breadth-driven (concave — a few strong leaders are
  // enough to be mostly invested), then the drawdown brake.
  let gross = MIN_GROSS + (1 - MIN_GROSS) * Math.pow(breadth, 0.7);
  if (peakEquity > 0n && equity > 0n) {
    const drawdown = 1 - Number(equity) / Number(peakEquity);
    if (drawdown > 0.10) gross *= 0.35;
    else if (drawdown > 0.06) gross *= 0.60;
    else if (drawdown > 0.035) gross *= 0.82;
  }
  gross = Math.min(gross, 0.985);

  // Inverse-volatility sizing inside the gross budget, weight-capped.
  const cap = hello.caps.max_weight_bps / 10000;
  const inv = ranked.map((s) => 1 / (s.vol + VOL_FLOOR));
  const invSum = inv.reduce((a, b) => a + b, 0);
  ranked.forEach((s, i) => {
    targets.set(s.symbol, Math.min(cap * 0.97, (gross * inv[i]) / invSum));
  });
  // Redistribute whatever the per-name cap clipped to names with room,
  // so a low-volatility leader cannot leave the book under-invested.
  let clipped = gross - [...targets.values()].reduce((a, b) => a + b, 0);
  for (let round = 0; round < 3 && clipped > 0.001; round += 1) {
    const room = ranked.filter((s) => (targets.get(s.symbol) ?? 0) < cap * 0.97 - 0.001);
    if (room.length === 0) break;
    const roomInv = room.reduce((a, s) => a + 1 / (s.vol + VOL_FLOOR), 0);
    for (const s of room) {
      const add = Math.min(cap * 0.97 - (targets.get(s.symbol) ?? 0), (clipped * (1 / (s.vol + VOL_FLOOR))) / roomInv);
      targets.set(s.symbol, (targets.get(s.symbol) ?? 0) + add);
    }
    clipped = gross - [...targets.values()].reduce((a, b) => a + b, 0);
  }
  return targets;
}

// ----------------------------------------------------------------- orders

function sellOrders(targets: Map<string, number>): Order[] {
  if (!hello || equity <= 0n) return [];
  const orders: Order[] = [];
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  for (const [symbol, pos] of positions) {
    if (orders.length >= hello.caps.max_orders_per_bar) break;
    const value = positionValue(symbol);
    if (value <= 0n || pos.qty <= 0n) continue;
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
    const excess = value - targetValue;
    if (excess <= 0n) continue;
    // Skip dust trims, but always allow a full exit.
    if (targetValue > 0n && excess < minNotional * 2n) continue;
    if (targetValue > 0n && Number(excess) / Number(equity) < NO_TRADE_BAND) continue;
    const qty = targetValue <= 0n ? pos.qty : (pos.qty * excess) / value;
    if (qty <= 0n) continue;
    orders.push({ side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function buyOrders(targets: Map<string, number>): Order[] {
  if (!hello || equity <= 0n || cash <= 0n) return [];
  const orders: Order[] = [];
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  let spendable = (cash * 995n) / 1000n; // leave a fee/rounding cushion
  const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of ranked) {
    if (orders.length >= hello.caps.max_orders_per_bar || spendable <= minNotional) break;
    if (lastCloseRaw.get(symbol) === undefined) continue;
    const targetValue = BigInt(Math.floor(weight * Number(equity)));
    const shortfall = targetValue - positionValue(symbol);
    if (shortfall <= minNotional) continue;
    if (positions.has(symbol) && Number(shortfall) / Number(equity) < NO_TRADE_BAND) continue;
    const notional = shortfall < spendable ? shortfall : spendable;
    if (notional <= minNotional) continue;
    orders.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    spendable -= notional;
  }
  return orders;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return []; // warm-up bars: history only, orders rejected
  const scoredSeq = batch.seq - warmup;

  // Stage two of a rotation: sells decided last bar have now filled.
  if (pendingBuys) {
    const targets = pendingBuys;
    pendingBuys = null;
    const buys = buyOrders(targets);
    if (buys.length > 0) return buys;
  }

  // Air-pocket exit between rebalances: a held name down hard over 6h goes.
  const pocketed = [...positions.keys()].filter((symbol) => {
    const s = signalFor(symbol);
    return s !== null && s.ret6 < AIR_POCKET_6H;
  });
  const due = scoredSeq === 0 || batch.seq - lastRebalanceSeq >= REBALANCE_EVERY;
  if (!due && pocketed.length === 0) return [];

  const targets = targetWeights();
  for (const symbol of pocketed) targets.delete(symbol);
  lastRebalanceSeq = batch.seq;

  const sells = sellOrders(targets);
  if (sells.length > 0) {
    pendingBuys = targets; // buys wait for the proceeds, next bar
    return sells;
  }
  return buyOrders(targets);
}

// -------------------------------------------------------------------- I/O

function onHello(msg: Hello): void {
  hello = msg;
  for (const s of msg.symbols) { scales.set(s.symbol, s); closes.set(s.symbol, []); }
  cash = equity = peakEquity = BigInt(msg.capital.quote_units);
}

function onBatch(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const meta = scales.get(bar.symbol);
    if (!meta) continue;
    const raw = BigInt(bar.c);
    lastCloseRaw.set(bar.symbol, raw);
    const price = Number(raw) / 10 ** meta.price_scale;
    if (price > 0) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Math.log(price));
      if (hist.length > HISTORY_KEEP) hist.splice(0, hist.length - HISTORY_KEEP);
      closes.set(bar.symbol, hist);
    }
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  positions = new Map(batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]));
  return decide(batch);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text) as Hello | Batch | { type: string };
  if (msg.type === 'hello') { onHello(msg as Hello); return; }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = onBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  }
  // 'done': nothing to reply; the harness flattens what is left.
});
