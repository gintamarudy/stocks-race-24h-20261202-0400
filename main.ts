// Stocks race bot: slow momentum rider, three staged tranches, evening flat.
//
// Idea (validated on the frozen 24 h dev window, see README.md):
//   - The four xStocks drift in multi-hour trends, but 1-minute noise is far
//     smaller than the ~42 bps a full round trip costs, so the bot only acts
//     on a 120-minute trailing return: it buys when that return clears +20 bps.
//   - A buy is staged in three equal tranches of equity, one per minute, so a
//     winner is built gradually and every round trip counts three buy fills.
//   - A position exits on the first of: +120 bps take-profit from its entry
//     close, a 100 bps trailing stop from its peak close, or the 120-minute
//     return turning below -40 bps.
//   - A symbol sold on one batch is not re-entered on that same batch: its
//     first tranche would size against the weight room of the position still
//     held (the sell only fills at the next open), so it would come back
//     crippled. It may re-enter from the next batch, with the proceeds in cash.
//   - The evening is toxic on the dev window (every strategy lost money
//     22:00-04:00 UTC, when the pools trade with no market behind them): the
//     bot flattens everything at 22:00 UTC and takes no new entries until
//     04:00 UTC. Exits by the rules above stay live in those hours.
//   - Pure function of the bars: no clock, no network, no randomness, no
//     files. The hour above is read from the batch's own bar time (batch.t).
//
// Dev-window grade (kit local grader, process driver): net PnL +$11.37 on
// $1,000, 36 trades, max drawdown 1.4% (numbers in README.md).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** Lookback for the entry and reversal signals, in bars (minutes). */
const LOOKBACK_BARS = 120;
/** Entry: trailing LOOKBACK_BARS return at or above this, in bps. */
const ENTRY_BPS = 20n;
/** Exit: take profit above the entry close, in bps. */
const TAKE_PROFIT_BPS = 120n;
/** Exit: trailing stop below the peak close since entry, in bps. */
const TRAIL_BPS = 100n;
/** Exit: trailing LOOKBACK_BARS return below this (negative), in bps. */
const REVERSAL_BPS = -40n;
/** The three entry tranches, each a share of equity in bps (sum 5000 = 50%). */
const TRANCHES_BPS = [1667n, 1667n, 1666n];
/** The most positions held at once. */
const MAX_POSITIONS = 2;
/** Flatten everything at this UTC hour; take no new entries in these hours. */
const FLAT_HOUR_UTC = 22;
const NO_ENTRY_HOURS = new Set([22, 23, 0, 1, 2, 3]);
/** Slippage allowance, in bps from the latest close (wide open: the bot sizes
    against the pool depth itself and never wants a fill refused for this). */
const MAX_SLIPPAGE_BPS = 10_000;
/** Minimum buy notional, in quote units ($1 = 1,000,000). */
const MIN_NOTIONAL = 1_000_000n;

const BPS = 10_000n;

/** Per-symbol close history, by batch seq (null where a bar was missing). */
const history = new Map<string, (bigint | null)[]>();
/** Per-symbol live trade state. */
const trade = new Map<string, { entry: bigint; peak: bigint; tranches: number }>();
/** Whether the 22:00 UTC flatten already ran for this hour. */
let flattened = false;

/** UTC hour of a batch's bar time (ms since epoch). */
function hourUtc(t: number): number {
  return Math.floor(t / 3_600_000) % 24;
}

/** Trailing LOOKBACK_BARS return of `symbol` at batch `seq`, in bps, or null
    when either close is missing. */
function trailingReturn(symbol: string, seq: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = closes[seq - LOOKBACK_BARS];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  return (now * BPS) / then - BPS;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  const hour = hourUtc(batch.t);
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;

  // Record this batch's closes first: every decision below reads them.
  for (const { symbol } of state.hello.symbols) {
    let closes = history.get(symbol);
    if (closes === undefined) {
      closes = [];
      history.set(symbol, closes);
    }
    closes[seq] = state.close(symbol);
  }

  // Evening flatten: sell every position once when the 22:00 UTC batch lands.
  if (hour === FLAT_HOUR_UTC) {
    if (!flattened) {
      flattened = true;
      for (const [symbol, pos] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        trade.delete(symbol);
      }
    }
    return orders;
  }
  flattened = false;

  const held = new Set(state.positions.keys());
  let cashLeft = state.cash;
  // Symbols sold on this batch: re-entering one the same minute would size
  // its first tranche against the weight room of the position still held
  // (the sell only fills at the next open), so it comes back crippled.
  // Wait one batch instead; the sell's proceeds are in cash by then.
  const exitedThisBatch = new Set<string>();

  // Exits first, then the next tranche of a position still building.
  for (const { symbol } of state.hello.symbols) {
    if (!held.has(symbol)) continue;
    const pos = state.positions.get(symbol);
    const close = state.close(symbol);
    if (pos === undefined || close === null) continue;
    let st = trade.get(symbol);
    if (st === undefined) {
      st = { entry: close, peak: close, tranches: 1 };
      trade.set(symbol, st);
    }
    if (close > st.peak) st.peak = close;
    const ret = trailingReturn(symbol, seq);
    const takeProfit = close >= (st.entry * (BPS + TAKE_PROFIT_BPS)) / BPS;
    const trailingStop = close <= (st.peak * (BPS - TRAIL_BPS)) / BPS;
    const reversal = ret !== null && ret < REVERSAL_BPS;
    if (takeProfit || trailingStop || reversal) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      trade.delete(symbol);
      held.delete(symbol);
      exitedThisBatch.add(symbol);
      continue;
    }
    // Still building: buy the next tranche, one per batch, in active hours.
    if (st.tranches < TRANCHES_BPS.length && !NO_ENTRY_HOURS.has(hour)) {
      const want = (state.equity * TRANCHES_BPS[st.tranches]) / BPS;
      const room = state.weightRoom(symbol);
      const amt = want < room ? want : room;
      if (amt >= MIN_NOTIONAL && amt <= cashLeft) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amt;
        st.tranches += 1;
      }
    }
  }

  // Entries: trailing 120-minute return at or above +20 bps, in active hours.
  if (held.size < MAX_POSITIONS && !NO_ENTRY_HOURS.has(hour) && seq >= LOOKBACK_BARS) {
    for (const { symbol } of state.hello.symbols) {
      if (held.has(symbol) || exitedThisBatch.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const ret = trailingReturn(symbol, seq);
      if (ret === null || ret < ENTRY_BPS) continue;
      const want = (state.equity * TRANCHES_BPS[0]) / BPS;
      const room = state.weightRoom(symbol);
      const amt = want < room ? want : room;
      if (amt < MIN_NOTIONAL || amt > cashLeft) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amt;
      trade.set(symbol, { entry: close, peak: close, tranches: 1 });
      held.add(symbol);
      if (held.size >= MAX_POSITIONS) break;
    }
  }

  return orders;
}

await runBars({ onBatch });
