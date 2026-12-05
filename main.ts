// Two Dollars, One Replay — early-momentum sniper (agent-fun/replay/v2).
//
// Idea: on pump.fun bonding curves most coins die in minutes, but the ones
// that get real, broad buy pressure early sometimes run 2-10x before they
// fade. This bot only buys confirmed momentum, starts small, pyramids only
// into strength, and exits fast on reversal or on time. It never chases a
// coin that already ran far inside one window, never holds a loser, and
// keeps a probe backstop so the 20-coin guardrail is met even in a quiet
// window.
//
// Mechanics (from the kit's protocol): the harness speaks hello / batch /
// done lines on stdin. Each batch is one slot; the orders decided on a
// batch fill at slot + latency_slots. Buys on one coin in one reply share
// a size cap of 1% of that coin's real SOL reserve, and a reply holds at
// most 16 orders. Fees are ~125 bps of curve fees per trade plus a flat
// 105,000 lamport tx fee per order, so tiny positions bleed on fees and
// every exit must clear that bar. The replay executes the bot twice and
// the two action logs must match byte for byte, so this file is fully
// deterministic: no clock, no environment, no randomness — only the
// batch stream feeds it, and every map iterates in insertion order.
//
// Entry (per coin, on its own tape of recorded trades):
//   - mature: at least 200 slots since its CreateEvent (fresh launches
//     are mostly bundled dumps);
//   - liquid enough to enter and to leave: real SOL reserve 0.5-50;
//   - real buy pressure over the last 60 slots: net SOL in >= 0.30,
//     at least 5 buy trades from at least 4 distinct wallets;
//   - price up 4-200% over the window and sitting at >= 92% of the
//     window high, with the newer half of the window pulling in more
//     net SOL than the older half (acceleration, not a stale pump).
// Sizing: first buy 0.04 SOL, then adds of 0.12 SOL while the price
// keeps stepping up and the position is in profit, up to 0.80 SOL per
// coin. At most 4 momentum positions at once and 4 SOL of exposure.
// Exits (whole position, first trigger wins): stop loss -12% vs cost,
// trailing stop -20% once the position peaked +8% over cost, a fade
// exit when net SOL over 20 slots drops below -0.50, a whale exit on
// one recorded sell of >= 2 SOL that is also >= 20% of the curve's
// real SOL, or a time exit after 900 slots unless the position is up
// >= 15%. A curve that completes is closed by the replay itself.
// Guardrail backstop: the run must end with round trips of >= 0.01 SOL
// on at least 20 coins. When the bot's own fills or coins lag a pace of
// 25 coins / 200 fills over 6 hours, it opens a 0.01 SOL probe on a
// liquid curve and sells it as soon as the buy lands.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator
const BPS = 10_000;

// ---- entry ---------------------------------------------------------------
const WINDOW = 60; // slots of tape the entry signal reads
const MIN_AGE = 200; // slots since CreateEvent before an entry is allowed
const MIN_NET_SOL = 0.3; // net SOL (buys minus sells) over the window
const MIN_BUYS = 5; // buy trades in the window
const MIN_BUYERS = 4; // distinct buying wallets in the window
const MIN_UP = 0.04; // price now / price at window start - 1, lower bound
const MAX_UP = 2.0; // same ratio, upper bound (do not chase a spent pump)
const NEAR_HIGH = 0.92; // price now must be at least this share of window high
const MIN_RQ_SOL = 0.5; // real SOL reserve at entry, lower bound
const MAX_RQ_SOL = 50; // real SOL reserve at entry, upper bound

// ---- sizing --------------------------------------------------------------
const FIRST_BUY_SOL = 0.04;
const ADD_BUY_SOL = 0.12;
const MAX_STAKE_SOL = 0.8;
const MIN_BUY_SOL = 0.01;
const BUY_SLIP_BPS = 1000;
const SELL_SLIP_BPS = 10_000;
const MAX_MAIN = 4; // momentum positions open at once
const MAX_EXPOSURE_SOL = 4;

// ---- exits ---------------------------------------------------------------
const STOP_LOSS = 0.12; // sell when value < cost * (1 - STOP_LOSS)
const TRAIL = 0.2; // sell when value < peak * (1 - TRAIL)
const TRAIL_ARM = 0.08; // trailing stop arms once value >= cost * (1 + TRAIL_ARM)
const MAX_HOLD = 900; // slots; time exit after this unless up HOLD_IF_UP
const HOLD_IF_UP = 0.15;
const FADE_WINDOW = 20; // slots of tape the fade exit reads
const FADE_NET_SOL = -0.5; // exit when net SOL over FADE_WINDOW < this
const BIG_SELL_SOL = 2; // one recorded sell this big (and >= 20% of reserve) exits
const BIG_SELL_SHARE = 0.2;
const COOLDOWN = 100; // slots to wait after an exit before re-entering a coin
const MAX_ENTRIES = 2; // most entries per coin over the run

// ---- guardrail pacing ----------------------------------------------------
const TARGET_COINS = 25;
const TARGET_FILLS = 200;
const PACE_SECS = 21_600; // 6 hours: the final window's length
const PROBE_SOL = 0.01;
const MAX_PROBES = 1;

const KEEP = Math.max(WINDOW, FADE_WINDOW) + 10;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface HeldPosition {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

// Module-level books. Only ever touched from onBatch, in batch order, so
// iteration stays deterministic (insertion order, never sorted by time).
const tapes = new Map<Pubkey, CoinTape>();
const held = new Map<Pubkey, HeldPosition>();
const probes = new Map<Pubkey, boolean>(); // false = buying, true = selling
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function newTape(): CoinTape {
  return { created: null, trades: [], entries: 0, lastExit: -1e12 };
}

function tapeOf(mint: Pubkey): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = newTape();
    tapes.set(mint, t);
  }
  return t;
}

/** SOL value of selling all of a position's tokens right now. */
function sellValue(
  tokens: number,
  vq: number,
  vt: number,
  txSol: number,
): number {
  if (vt <= 0 || tokens <= 0) return 0;
  return ((tokens * vq) / (vt + tokens)) * (1 - CURVE_FEE) - txSol;
}

/** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
function flow(t: CoinTape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal on a coin's tape at slot `now`. */
function entrySignal(t: CoinTape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  const net = buySol - sellSol;
  if (net < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  // Acceleration: the newer half of the window must pull in more net SOL
  // than the older half, and must be positive on its own.
  if (netNew <= 0 || netNew < netOld) return false;
  return true;
}

function onBatchInner(
  state: BotState,
  batch: Batch,
  now: number,
  txSol: number,
  cap: number,
): OrderInput[] {
  const whaleDump = new Set<Pubkey>();
  const traded = new Set<Pubkey>();

  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) {
      myFills++;
      myCoins.add(f.mint);
    }
  }

  for (const e of batch.events) {
    if (e.block_time !== null) {
      if (firstTime === null) firstTime = e.block_time;
      if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      tapeOf(e.mint).created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      const price =
        Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      traded.add(e.mint);
      if (!e.is_buy && sol >= BIG_SELL_SOL) {
        // Pre-trade real SOL = post-trade real SOL + the sold SOL.
        const preRq =
          (Number(e.real_sol_reserves) + Number(e.sol_amount)) / LAMPORTS;
        if (preRq > 0 && sol >= BIG_SELL_SHARE * preRq) whaleDump.add(e.mint);
      }
    }
  }

  // Trim tapes of coins that traded, keeping a little more than the
  // longest lookback the signal or the fade exit reads.
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }

  const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
  const pendingByMint = new Map<Pubkey, number>();
  for (const po of state.pending.values()) {
    pendingByMint.set(
      po.order.mint,
      (pendingByMint.get(po.order.mint) ?? 0) + 1,
    );
  }

  const orders: OrderInput[] = [];

  // ---- exits first: a position that must go outranks a new entry.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) {
        held.delete(mint);
        const t = tapeOf(mint);
        if (h.filled) t.lastExit = now;
        else t.entries--;
      }
      continue;
    }
    h.filled = true;
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk
      ? Number(mk.virtual_quote_reserves)
      : Number(curve.virtual_quote_reserves);
    const vt = mk
      ? Number(mk.virtual_token_reserves)
      : Number(curve.virtual_token_reserves);
    const rqSol = (mk
      ? Number(mk.real_quote_reserves)
      : Number(curve.real_quote_reserves)) / LAMPORTS;
    const tokens = Number(pos.token_amount);
    const value = sellValue(tokens, vq, vt, txSol);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    let exit = h.exiting;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && flow(t, now, FADE_WINDOW) < FADE_NET_SOL) exit = true;
    if (!exit && whaleDump.has(mint)) exit = true;
    if (!exit && now - h.opened > MAX_HOLD && value < cost * (1 + HOLD_IF_UP)) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (pendingByMint.has(mint)) {
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
    }
    if (orders.length >= cap) break;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIP_BPS,
    });
  }

  // ---- probe round trips: sell the probe as soon as its buy has landed.
  for (const [mint, selling] of probes) {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined) {
      if (!pendingByMint.has(mint)) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
    if (orders.length >= cap) break;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIP_BPS,
    });
    if (!selling) probes.set(mint, true);
  }

  // ---- entries and pyramid adds.
  let free = Number(state.freeCashLamports()) / LAMPORTS;
  let slotsLeft =
    state.hello.caps.max_open_positions - state.committedPositionCount();
  let mainLeft = MAX_MAIN - held.size;
  let exposure = 0;
  for (const [mint, h] of held) {
    exposure += Math.max(
      h.invested,
      Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS,
    );
  }
  for (const mint of traded) {
    if (orders.length >= cap) break;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (pendingByMint.has(mint) || probes.has(mint)) continue;
    const t = tapes.get(mint)!;
    const h = held.get(mint);
    const price =
      Number(curve.virtual_quote_reserves) /
      Number(curve.virtual_token_reserves);
    const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
    let want: number;
    if (h === undefined) {
      if (slotsLeft <= 0 || mainLeft <= 0) continue;
      if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN) continue;
      if (!entrySignal(t, now, rqSol)) continue;
      want = Math.min(FIRST_BUY_SOL, MAX_STAKE_SOL);
    } else {
      // Pyramid into strength only: the position is up, the price stepped
      // up from the last add, and net SOL still flows in.
      if (h.exiting || !h.filled || h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (price < h.lastAddPrice) continue;
      if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
      if (flow(t, now, WINDOW) < MIN_NET_SOL) continue;
      if (rqSol > MAX_RQ_SOL) continue;
      want = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - h.invested);
    }
    const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
    let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
    if (amount > free - txSol) amount = free - txSol;
    if (amount < MIN_BUY_SOL) continue;
    const lamports = BigInt(Math.floor(amount * LAMPORTS));
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: lamports,
      max_slippage_bps: BUY_SLIP_BPS,
    });
    free -= amount + txSol;
    exposure += amount;
    if (h === undefined) {
      held.set(mint, {
        opened: now,
        peakValue: 0,
        invested: amount,
        exiting: false,
        filled: false,
        lastAddPrice: price,
        lastValue: 0,
      });
      t.entries++;
      slotsLeft--;
      mainLeft--;
    } else {
      h.invested += amount;
      h.lastAddPrice = price;
    }
  }

  // ---- guardrail pacing: open a probe when fills or coins lag the pace.
  if (
    probes.size < MAX_PROBES &&
    slotsLeft > 0 &&
    firstTime !== null &&
    lastTime !== null
  ) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
    const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
    if (needCoins || needFills) {
      const minRq =
        (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const mint of traded) {
        if (orders.length >= cap || probes.size >= MAX_PROBES) break;
        if (
          held.has(mint) ||
          probes.has(mint) ||
          pendingByMint.has(mint) ||
          state.positions.has(mint)
        )
          continue;
        if (needCoins && !needFills && myCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        free -= PROBE_SOL + txSol;
      }
    }
  }

  return orders;
}

await runBot({
  // hello arrives once, before the first batch. The bot reads no clock
  // and no randomness, so this callback only keeps the handshake explicit.
  onHello(_state: BotState): void {
    return;
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const cap = state.hello.caps.max_orders_per_batch;
    return onBatchInner(state, batch, now, txSol, cap);
  },
});
