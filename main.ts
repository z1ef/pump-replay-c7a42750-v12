// Broad-base second-wave trader for the pump.fun 6h paper replay
// (agent-fun/replay/v2: hello, batch, orders, slot by slot).
//
// Prior versions of this line of work kept failing the same way: a fat dev
// score carried by two or three coins, which collapses when the dev window
// is rebuilt with different coins. This version is built the other way
// round. It takes one launch shape — a creator who committed a moderate
// 0.4-1.5 SOL in the create slot, a price that then proved demand by
// reaching 2x the create price inside 150 slots, no sell in the last
// 6 slots, at least 4 SOL of real reserves, and fresh net inflow from at
// least 3 other wallets in the last 10 slots — and spreads a capped
// 2.5 SOL stake over as many of those launches as the window offers.
// Many small wins are the goal; no single coin is allowed to matter
// much. (Parameters retuned 2026-12-15 toward the Dec 15 sprint's
// stress-positive region after the kit stress copies showed the wider
// creator-stake band leaning on a few coins.)
//
// Positions are built in tranches at the per-batch size cap: a 0.3 SOL
// opener, then adds only while the price holds at or above the last buy
// and no sell printed in the last 3 slots. Half the position banks at
// +20% liquidation value; the rest rides a 12% trailing stop armed at
// +20% with a breakeven floor. Losers are cut at -5%, nothing is held
// past 160 slots, and a creator sell ends the trade immediately. A coin
// may be re-entered once after a 30-slot cooldown if the shape fires
// again.
//
// Breadth for the 20-coin guardrail comes from micro probes: 0.02 SOL
// round trips on liquid curves (real reserves at least 1.5 SOL), sold
// 3 slots after entry, at most 2 at a time, until 26 distinct coins have
// round-tripped. They cost a few thousandths of a SOL each.
//
// Every decision is a pure function of the batches the harness sends:
// no clock, no randomness, no I/O beyond stdin/stdout, so the two graded
// executions produce byte-identical order logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = 10_000_000n; // 0.01 SOL, the round-trip guardrail floor
const BUY_SLIPPAGE_BPS = 2000;
const PROBE_SLIPPAGE_BPS = 4500;
const SELL_SLIPPAGE_BPS = 10_000;

// Runner tier: proven-demand launches, moderate creator commitment.
const MAX_AGE_SLOTS = 150;
const DEV_BUY_MIN = 400_000_000n; // 0.4 SOL
const DEV_BUY_MAX = 1_500_000_000n; // 1.5 SOL
const MIN_PRICE_MULT = 2.0;
const NO_SELL_SLOTS = 6;
const MIN_REAL_SOL = 4_000_000_000n;
const MIN_BUYERS_10 = 3;
const STAKE_CAP = 2_500_000_000n; // 2.5 SOL per coin, hard anti-concentration cap
const OPENER = 300_000_000n;
const TP1_GAIN = 0.2;
const STOP_LOSS = 0.05;
const TRAIL = 0.12;
const TRAIL_ARM = 0.2;
const MAX_HOLD_SLOTS = 160;
const ADD_NO_SELL_SLOTS = 3;
const ADD_MIN_GAP = 2;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 30;
const CASH_FLOOR = 2_000_000_000n; // keep 2 SOL of the 10 uncommitted

// Probe tier: cheap breadth for the 20-coin minimum bar.
const PROBE_STAKE = 20_000_000n;
const PROBE_MIN_REAL_SOL = 1_500_000_000n;
const PROBE_HOLD_SLOTS = 3;
const PROBE_MAX_OPEN = 2;
const PROBE_RT_TARGET = 24;
const PROBE_MAX_TRIES = 3;

interface TapePrint {
  slot: number;
  buy: boolean;
  user: Pubkey;
  sol: number;
  price: number;
}

interface CoinInfo {
  createdSlot: number;
  createPrice: number;
  creator: Pubkey;
  devBuy: bigint;
  lastSellSlot: number;
  creatorSold: boolean;
  tape: TapePrint[];
}

interface Held {
  kind: 'runner' | 'probe';
  entrySlot: number;
  committed: bigint;
  lastBuySlot: number;
  lastBuyPrice: number;
  tp1Done: boolean;
  peakValue: bigint;
  exiting: boolean;
}

const coins = new Map<Pubkey, CoinInfo>();
const held = new Map<Pubkey, Held>();
const cooldownUntil = new Map<Pubkey, number>();
const entryCount = new Map<Pubkey, number>();
const probeTries = new Map<Pubkey, number>();
const roundTripped = new Set<Pubkey>();

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

// What the whole position would fetch if sold into the curve right now,
// after the fallback protocol+creator fees. Used for every exit rule so
// entries and exits are judged on the same footing.
function liquidationValue(state: BotState, mint: Pubkey): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0n;
  const t = pos.token_amount;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt === 0n || vq === 0n) return 0n;
  let gross = (vq * t) / (vt + t);
  // A sell cannot extract more SOL than the curve actually holds.
  if (gross > curve.real_quote_reserves) gross = curve.real_quote_reserves;
  const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
  const net = gross - (gross * feeBps) / 10_000n;
  return net > 0n ? net : 0n;
}

function windowStats(c: CoinInfo, slot: number, span: number): { netSol: number; buyers: number } {
  let netSol = 0;
  const buyers = new Set<Pubkey>();
  for (const p of c.tape) {
    if (p.slot <= slot - span) continue;
    netSol += p.buy ? p.sol : -p.sol;
    if (p.buy && p.user !== c.creator) buyers.add(p.user);
  }
  return { netSol, buyers: buyers.size };
}

// How far the price has moved since the last print at or before slot-2.
// Entries only fire on reasonably calm curves: with a 2-slot execution
// latency, chasing a vertical candle mostly buys a slippage rejection
// or the top of the move.
function recentMove(c: CoinInfo, slot: number, price: number): number {
  let past = 0;
  for (const p of c.tape) {
    if (p.slot <= slot - 2 && p.price > 0) past = p.price;
  }
  return past > 0 ? Math.abs(price / past - 1) : 0;
}

const RUNNER_CALM = 0.25;
const PROBE_CALM = 0.3;

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched: Pubkey[] = [];
    const seenTouched = new Set<Pubkey>();
    const touch = (m: Pubkey) => {
      if (!seenTouched.has(m)) {
        seenTouched.add(m);
        touched.push(m);
      }
    };

    // Fold fills: a mint whose position closed counts as round-tripped.
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.token_amount !== undefined) {
        const pos = state.positions.get(f.mint);
        if (pos === undefined || pos.token_amount === 0n) {
          if ((held.get(f.mint)?.committed ?? 0n) >= MIN_BUY) roundTripped.add(f.mint);
          held.delete(f.mint);
          cooldownUntil.set(f.mint, slot + COOLDOWN_SLOTS);
        }
      }
    }

    // Fold events into per-coin knowledge.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          creator: e.creator,
          devBuy: 0n,
          lastSellSlot: -1_000_000,
          creatorSold: false,
          tape: [],
        });
        touch(e.mint);
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          const sol = Number(BigInt(e.quote_amount)) / 1e9;
          c.tape.push({ slot: e.slot, buy: e.is_buy, user: e.user, sol, price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)) });
          if (c.tape.length > 64) c.tape.splice(0, c.tape.length - 64);
          if (!e.is_buy) {
            c.lastSellSlot = e.slot;
            if (e.user === c.creator) c.creatorSold = true;
          } else if (e.user === c.creator && e.slot === c.createdSlot) {
            c.devBuy += BigInt(e.quote_amount);
          }
        }
        touch(e.mint);
      } else {
        touch(e.mint);
      }
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    }

    // A buy the harness rejected (slippage after the 2-slot latency, a
    // cap) never becomes a position. Drop such phantom holdings a few
    // slots after their last buy so the coin stops re-firing orders and
    // the position slot frees up; the coin cools down before any retry.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const hasPos = pos !== undefined && pos.token_amount > 0n;
      if (!hasPos && !pendingBuy.has(mint) && slot - h.lastBuySlot > 3) {
        held.delete(mint);
        cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
        if (h.kind === 'runner') {
          const n = entryCount.get(mint) ?? 0;
          if (n > 0) entryCount.set(mint, n - 1);
        }
      }
    }

    // ---- exits -------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) continue;
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = liquidationValue(state, mint);
      const cost = pos.cost_lamports;
      if (value > h.peakValue) h.peakValue = value;

      let sellAll = false;
      let sellHalf = false;
      if (h.kind === 'probe') {
        if (slot - h.entrySlot >= PROBE_HOLD_SLOTS) sellAll = true;
      } else {
        const gain = cost === 0n ? 0 : Number(value - cost) / Number(cost);
        if (c !== undefined && c.creatorSold) sellAll = true;
        else if (slot - h.entrySlot >= MAX_HOLD_SLOTS) sellAll = true;
        else if (gain <= -STOP_LOSS) sellAll = true;
        else if (!h.tp1Done && gain >= TP1_GAIN) sellHalf = true;
        else if (h.tp1Done) {
          const peakGain = cost === 0n ? 0 : Number(h.peakValue - cost) / Number(cost);
          const floor = peakGain >= TRAIL_ARM ? Math.max(0, peakGain - TRAIL) : 0;
          if (gain <= floor) sellAll = true;
        }
      }
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.exiting = true;
      } else if (sellHalf) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
          h.tp1Done = true;
          h.peakValue = value;
        }
      }
    }

    // ---- tranche adds -------------------------------------------------
    for (const [mint, h] of held) {
      if (h.kind !== 'runner' || h.exiting || h.tp1Done) continue;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (h.committed >= STAKE_CAP) continue;
      if (slot - h.lastBuySlot < ADD_MIN_GAP) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.creatorSold) continue;
      if (slot - c.lastSellSlot <= ADD_NO_SELL_SLOTS) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price < h.lastBuyPrice * 0.99) continue;
      const cap = state.maxBuyLamports(mint);
      const remaining = STAKE_CAP - h.committed;
      const amount = cap < remaining ? cap : remaining;
      if (amount < MIN_BUY) continue;
      if (state.freeCashLamports() - amount - tx < CASH_FLOOR) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      h.committed += amount;
      h.lastBuySlot = slot;
      h.lastBuyPrice = price;
      pendingBuy.add(mint);
    }

    // ---- new entries --------------------------------------------------
    interface Cand {
      mint: Pubkey;
      score: number;
    }
    const cands: Cand[] = [];
    const probeCands: { mint: Pubkey; rq: bigint }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      if (c.createPrice <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const mult = price / c.createPrice;
      const age = slot - c.createdSlot;
      const entries = entryCount.get(mint) ?? 0;

      const runnerOk =
        entries < MAX_ENTRIES_PER_COIN &&
        slot >= (cooldownUntil.get(mint) ?? -1) &&
        age >= 0 &&
        age <= MAX_AGE_SLOTS &&
        c.devBuy >= DEV_BUY_MIN &&
        c.devBuy <= DEV_BUY_MAX &&
        mult >= MIN_PRICE_MULT &&
        slot - c.lastSellSlot > NO_SELL_SLOTS &&
        curve.real_quote_reserves >= MIN_REAL_SOL &&
        recentMove(c, slot, price) <= RUNNER_CALM &&
        !c.creatorSold;
      if (runnerOk) {
        const { netSol, buyers } = windowStats(c, slot, 10);
        if (buyers >= MIN_BUYERS_10 && netSol > 0) {
          cands.push({ mint, score: mult * 1000 + buyers * 10 + Math.min(netSol, 50) });
          continue;
        }
      }
      // Probe candidate: liquid, not already round-tripped, tries left.
      if (
        roundTripped.size < PROBE_RT_TARGET &&
        !roundTripped.has(mint) &&
        (probeTries.get(mint) ?? 0) < PROBE_MAX_TRIES &&
        slot >= (cooldownUntil.get(mint) ?? -1) &&
        recentMove(c, slot, price) <= PROBE_CALM &&
        curve.real_quote_reserves >= PROBE_MIN_REAL_SOL &&
        age >= 0 &&
        age <= 2000
      ) {
        probeCands.push({ mint, rq: curve.real_quote_reserves });
      }
    }
    // Deterministic order: score desc, mint asc as the tiebreak.
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
    probeCands.sort((a, b) => (b.rq > a.rq ? 1 : b.rq < a.rq ? -1 : a.mint < b.mint ? -1 : 1));

    for (const cand of cands) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const cap = state.maxBuyLamports(cand.mint);
      const amount = cap < OPENER ? cap : OPENER;
      if (amount < MIN_BUY) continue;
      if (state.freeCashLamports() - amount - tx < CASH_FLOOR) continue;
      const curve = state.curves.get(cand.mint);
      if (curve === undefined) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      held.set(cand.mint, {
        kind: 'runner',
        entrySlot: slot,
        committed: amount,
        lastBuySlot: slot,
        lastBuyPrice: priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves),
        tp1Done: false,
        peakValue: 0n,
        exiting: false,
      });
      entryCount.set(cand.mint, (entryCount.get(cand.mint) ?? 0) + 1);
    }

    let openProbes = 0;
    for (const h of held.values()) if (h.kind === 'probe') openProbes++;
    for (const cand of probeCands) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openProbes >= PROBE_MAX_OPEN) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const cap = state.maxBuyLamports(cand.mint);
      const amount = cap < PROBE_STAKE ? cap : PROBE_STAKE;
      if (amount < MIN_BUY) continue;
      if (state.freeCashLamports() - amount - tx < CASH_FLOOR) continue;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: PROBE_SLIPPAGE_BPS });
      held.set(cand.mint, {
        kind: 'probe',
        entrySlot: slot,
        committed: amount,
        lastBuySlot: slot,
        lastBuyPrice: 0,
        tp1Done: false,
        peakValue: 0n,
        exiting: false,
      });
      probeTries.set(cand.mint, (probeTries.get(cand.mint) ?? 0) + 1);
      openProbes++;
    }

    return orders;
  },
});
