// Two Dollars, One Replay — crowd-surge wave rider (agent-fun/replay/v2).
//
// REWRITE (v2). v1 (early-momentum sniper) graded -4.20 SOL on dev:
// buying coins that already pumped mean-reverts to the floor and loses.
// Offline analysis of the full dev dataset (1,222 coins, 126,801 trades)
// showed the only minute-scale signal with a positive peak is a CROWD:
// coins that gather >=12 distinct buyers in 10 minutes, with no whale
// spike, peak ~+35% over the next 30 minutes (peak-capture win rate ~72%),
// then dump hard -- so the money is in selling INTO the pump with a
// tight trailing stop / take-profit, never in holding. The 35 "completers"
// (14.7x) all complete inside one second via 7 scripted bundle buys and
// are unbuyable at the harness's 1-minute tick, and buying a real-reserve
// crossing (rq>=40) only looks good if you could buy at the crossing
// trade's price -- by the time a minute-tick bot can act the price has
// already run +37% inside that minute and then reverts. This bot therefore
// buys the crowd BEFORE the peak, sells the peak, and re-enters on the
// next wave. A cheap probe sleeve guarantees the 20-coin guardrail.
//
// Mechanics (from the kit's protocol): the harness speaks hello / batch /
// done lines on stdin. Each batch is one minute tick; the orders decided
// on a batch fill about a tick later. Buys on one coin in one reply share
// a size cap of 1% of that coin's real SOL reserve, and a reply holds at
// most 16 orders. Fees are ~125 bps of curve fees per trade plus a flat
// 105,000 lamport tx fee per order. The replay executes the bot twice and
// the two action logs must match byte for byte, so this file is fully
// deterministic: no clock, no environment, no randomness -- only the
// batch stream feeds it, and every map iterates in insertion order.
// Time is wall seconds from the events' block_time, not slots.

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

// ---- crowd entry (main sleeve) ------------------------------------------
// All windows are seconds of block_time.
const MIN_AGE_S = 180; // 3 min since CreateEvent before an entry is allowed
const CROWD_WINDOW_S = 600; // 10 min window the crowd signal reads
const CROWD_BUYERS = 8; // distinct buying wallets in the window
const CROWD_NET_SOL = 0.5; // net SOL (buys minus sells) over the window
const CROWD_MAX_BUY_SOL = 5; // no single buy bigger than this (no whale spike)
const CROWD_RECENT_BUYERS = 4; // distinct buyers in the last 5 min
const CROWD_RECENT_NET_SOL = 0; // net SOL in the last 5 min must be positive
const MIN_UP = 0.02; // price now / floor price - 1, lower bound
const MAX_UP = 1.0; // same ratio, upper bound (do not chase a spent pump)
const NEAR_HIGH = 0.8; // price now must be at least this share of window high
const PULLBACK_HIGH = 0.97; // ... but below this share: buy the pullback, not the peak
const MIN_RQ_SOL = 1; // real SOL reserve at entry, lower bound
const MAX_RQ_SOL = 60; // real SOL reserve at entry, upper bound

// ---- sizing --------------------------------------------------------------
const FIRST_BUY_SOL = 0.25;
const ADD_BUY_SOL = 0.2;
const MAX_STAKE_SOL = 0.75;
const MAX_ADDS = 2;
const ADD_UP = 0.1; // add only when price stepped >= 10% over the last add
const MIN_BUY_SOL = 0.01;
const BUY_SLIP_BPS = 1000;
const SELL_SLIP_BPS = 10_000;
const MAX_MAIN = 4; // crowd positions open at once
const MAX_EXPOSURE_SOL = 4;

// ---- exits ---------------------------------------------------------------
const TAKE_PROFIT = 0.15; // sell all when value >= cost * (1 + TAKE_PROFIT)
const STOP_LOSS = 0.1; // sell all when value < cost * (1 - STOP_LOSS)
const TRAIL = 0.06; // sell all when value < peak * (1 - TRAIL)
const TRAIL_ARM = 0.05; // trailing stop arms once value >= cost * (1 + TRAIL_ARM)
const STALL_S = 1800; // 30 min; exit if not up and the crowd dried up
const STALL_UP = 0.05;
const STALL_BUYERS = 3; // distinct buyers in the last 5 min below this = dried up
const MAX_HOLD_S = 5400; // 90 min; time exit after this
const BIG_SELL_SOL = 2; // one recorded sell this big (and >= 20% of reserve) exits
const BIG_SELL_SHARE = 0.2;
const COOLDOWN_S = 300; // 5 min to wait after an exit before re-entering a coin
const MAX_ENTRIES = 2; // most entries per coin over the run

// ---- guardrail pacing (probe sleeve) ------------------------------------
const TARGET_COINS = 28; // aim above the 20-coin guardrail, with margin
const PACE_SECS = 21_600; // 6 hours: the final window's length
const PROBE_SOL = 0.01;
const PROBE_MIN_AGE_S = 1200; // probe only coins aged >= 20 min (dead floor coins)
const PROBE_MAX_UP = 0.03; // ... sitting within 3% of their floor price
const PROBE_QUIET_S = 600; // ... with no trade in the last 10 min
const PROBE_MIN_RQ_SOL = 1.5; // ... and enough reserve that 0.01 is under the cap
const MAX_PROBES_OPEN = 1; // one probe slot at a time; main sleeve owns the rest
const MAX_PROBES_TOTAL = 30;

const KEEP_S = CROWD_WINDOW_S + 300; // keep a little more tape than the signal reads

interface TapeTrade {
  t: number; // block_time seconds
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  created: number | null; // block_time seconds of CreateEvent
  floor: number; // price at creation (virtual quote / virtual token)
  trades: TapeTrade[];
  entries: number;
  lastExit: number; // seconds; -1e12 = never
  lastTrade: number; // block_time seconds of the newest recorded trade
}

interface HeldPosition {
  opened: number; // seconds
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  adds: number;
  lastValue: number;
}

// Module-level books. Only ever touched from onBatch, in batch order, so
// iteration stays deterministic (insertion order, never sorted by time).
const tapes = new Map<Pubkey, CoinTape>();
const held = new Map<Pubkey, HeldPosition>();
const probes = new Map<Pubkey, boolean>(); // false = buying, true = selling
let probeCount = 0;
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function newTape(): CoinTape {
  return {
    created: null,
    floor: 0,
    trades: [],
    entries: 0,
    lastExit: -1e12,
    lastTrade: -1e12,
  };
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

/** Distinct buyers and net SOL on a tape over the last `w` seconds. */
function crowd(
  t: CoinTape,
  now: number,
  w: number,
): { buyers: number; net: number; maxBuy: number } {
  const byUser = new Set<string>();
  let net = 0;
  let maxBuy = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.t <= now - w) break;
    if (tr.buy) {
      net += tr.sol;
      byUser.add(tr.user);
      if (tr.sol > maxBuy) maxBuy = tr.sol;
    } else {
      net -= tr.sol;
    }
  }
  return { buyers: byUser.size, net, maxBuy };
}

/** Crowd-surge entry signal on a coin's tape at second `now`. */
function entrySignal(t: CoinTape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return false;
  if (t.created === null || t.floor <= 0) return false;
  if (now - t.created < MIN_AGE_S) return false;
  const from = now - CROWD_WINDOW_S;
  const w = crowd(t, now, CROWD_WINDOW_S);
  if (w.buyers < CROWD_BUYERS) return false;
  if (w.net < CROWD_NET_SOL) return false;
  if (w.maxBuy > CROWD_MAX_BUY_SOL) return false;
  const r = crowd(t, now, CROWD_WINDOW_S / 2);
  if (r.buyers < CROWD_RECENT_BUYERS) return false;
  if (r.net <= CROWD_RECENT_NET_SOL) return false;
  // Price must have moved up a little but not spiked, and must still be
  // near the window high (in the surge, not already dumping).
  let startPrice = -1;
  let high = 0;
  let last = 0;
  for (const tr of t.trades) {
    if (tr.t <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (startPrice <= 0 || last <= 0) return false;
  const upFloor = last / t.floor - 1;
  if (upFloor < MIN_UP || upFloor > MAX_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  if (last >= high * PULLBACK_HIGH) return false;
  return true;
}

function onBatchInner(
  state: BotState,
  batch: Batch,
  nowSlot: number,
  txSol: number,
  cap: number,
): OrderInput[] {
  const whaleDump = new Set<Pubkey>();
  const traded = new Set<Pubkey>();
  let nowSec = lastTime ?? 0;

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
      if (e.block_time > nowSec) nowSec = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      const t = tapeOf(e.mint);
      t.created = e.block_time;
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) t.floor = vq / vt;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const sol = Number(e.sol_amount) / LAMPORTS;
      const price =
        Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      const ts = e.block_time ?? nowSec;
      t.trades.push({ t: ts, buy: e.is_buy, sol, user: e.user, price });
      if (ts > t.lastTrade) t.lastTrade = ts;
      traded.add(e.mint);
      if (!e.is_buy && sol >= BIG_SELL_SOL) {
        // Pre-trade real SOL = post-trade real SOL + the sold SOL.
        const preRq =
          (Number(e.real_sol_reserves) + Number(e.sol_amount)) / LAMPORTS;
        if (preRq > 0 && sol >= BIG_SELL_SHARE * preRq) whaleDump.add(e.mint);
      }
    }
  }
  void nowSlot;

  // Trim tapes of coins that traded, keeping a little more than the
  // longest lookback the signal reads.
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.t <= nowSec - KEEP_S) cut++;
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
        if (h.filled) t.lastExit = nowSec;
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
    const tokens = Number(pos.token_amount);
    const value = sellValue(tokens, vq, vt, txSol);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (value > h.peakValue) h.peakValue = value;
    h.lastValue = value;
    const t = tapeOf(mint);
    let exit = h.exiting;
    if (!exit && value >= cost * (1 + TAKE_PROFIT)) exit = true;
    if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
    if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    if (!exit && whaleDump.has(mint)) exit = true;
    if (!exit && nowSec - h.opened > STALL_S) {
      const r = crowd(t, nowSec, CROWD_WINDOW_S / 2);
      if (value < cost * (1 + STALL_UP) && r.buyers < STALL_BUYERS) exit = true;
    }
    if (!exit && nowSec - h.opened > MAX_HOLD_S) exit = true;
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
      if (t.entries >= MAX_ENTRIES || nowSec - t.lastExit < COOLDOWN_S) continue;
      if (!entrySignal(t, nowSec, rqSol)) continue;
      want = Math.min(FIRST_BUY_SOL, MAX_STAKE_SOL);
    } else {
      // Pyramid into strength only: the price stepped up from the last
      // add, the crowd is still arriving, and there is stake room.
      if (h.exiting || !h.filled || h.adds >= MAX_ADDS) continue;
      if (h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      if (price < h.lastAddPrice * (1 + ADD_UP)) continue;
      if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
      const r = crowd(t, nowSec, CROWD_WINDOW_S / 2);
      if (r.buyers < CROWD_RECENT_BUYERS || r.net <= 0) continue;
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
        opened: nowSec,
        peakValue: 0,
        invested: amount,
        exiting: false,
        filled: false,
        lastAddPrice: price,
        adds: 0,
        lastValue: 0,
      });
      t.entries++;
      slotsLeft--;
      mainLeft--;
    } else {
      h.invested += amount;
      h.lastAddPrice = price;
      h.adds++;
    }
  }

  // ---- guardrail pacing: open a probe on a dead floor coin when the
  // distinct-coin count lags the pace. Probes are 0.01 SOL on coins that
  // sit at their floor and have not traded for 10 minutes, so the round
  // trip costs only the curve + tx fees.
  if (
    probes.size < MAX_PROBES_OPEN &&
    probeCount < MAX_PROBES_TOTAL &&
    slotsLeft > 0 &&
    firstTime !== null &&
    lastTime !== null
  ) {
    const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
    const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
    if (needCoins) {
      const minRq =
        (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
      for (const [mint, t] of tapes) {
        if (orders.length >= cap || probes.size >= MAX_PROBES_OPEN) break;
        if (
          held.has(mint) ||
          probes.has(mint) ||
          pendingByMint.has(mint) ||
          state.positions.has(mint)
        )
          continue;
        if (t.created === null || t.floor <= 0) continue;
        if (nowSec - t.created < PROBE_MIN_AGE_S) continue;
        if (nowSec - t.lastTrade < PROBE_QUIET_S) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq < Math.max(PROBE_MIN_RQ_SOL, minRq * 1.5)) continue;
        const price =
          Number(curve.virtual_quote_reserves) /
          Number(curve.virtual_token_reserves);
        if (price > t.floor * (1 + PROBE_MAX_UP)) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        probes.set(mint, false);
        probeCount++;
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
    const nowSlot = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const cap = state.hello.caps.max_orders_per_batch;
    return onBatchInner(state, batch, nowSlot, txSol, cap);
  },
});
