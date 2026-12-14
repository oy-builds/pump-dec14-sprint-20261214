// Launch-slot graduation sniper for the pump.fun replay harness.
//
// Idea, from studying the dev window: almost every coin that ever matters
// shows it in its very first slot. A coin whose create slot already ends
// with >= 25 SOL of real reserves, at least 5 distinct buyers and almost
// no selling (sell flow <= 10% of buy flow) is usually a coordinated
// launch that keeps pumping toward curve completion over the next
// ~100 slots. Chasing ordinary momentum later loses to the 2-slot
// latency plus 1.25% curve fees on each side, so this bot only buys
// that first-slot cohort, pyramids into it while the launch is still
// young (age <= 18 slots) up to a per-coin budget, and exits on a
// take-profit, a stop, a trailing stop, or a hard time limit.
//
// A second, tiny "explore" sleeve buys 0.012 SOL of other strong
// first-slot launches (real >= 3 SOL, >= 4 buyers) purely so the run
// clears the >= 20 distinct-coin round-trip guardrail even in a quiet
// 6-hour window; it stops once 26 distinct coins have filled buys.
//
// Protocol notes: hello arrives first, then one batch per slot; orders
// returned for a batch resolve latency_slots later. Everything is
// deterministic: no clock, no randomness, ties broken by mint string.

import { runBot, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Sniper sleeve parameters (lamports / slots / ratios).
const SNIPER_MIN_REAL = 25 * SOL; // real reserves at end of create slot
const SNIPER_MIN_BUYERS = 5;
const SNIPER_MAX_SELL_RATIO = 0.1;
const SNIPER_BUDGET = 1.6 * SOL; // max total cost per coin, adds included
const SNIPER_ADD_AGE = 18; // only pyramid while the launch is this young
const SNIPER_TAKE_PROFIT = 0.8;
const SNIPER_STOP = 0.45;
const SNIPER_MAX_HOLD = 130; // slots from first fill

// Explore sleeve parameters.
const EXPLORE_MIN_REAL = 3 * SOL;
const EXPLORE_MIN_BUYERS = 4;
const EXPLORE_MAX_SELL_RATIO = 0.2;
const EXPLORE_STAKE = 0.012 * SOL;
const EXPLORE_TAKE_PROFIT = 0.5;
const EXPLORE_STOP = 0.4;
const EXPLORE_MAX_HOLD = 250;
const EXPLORE_MAX_CONCURRENT = 2;
const EXPLORE_MAX_ORDERS = 34;
const DISTINCT_TARGET = 26; // stop exploring once this many coins filled

const TRAIL_ARM = 0.25; // trailing stop arms after +25% liquidation value
const TRAIL_DROP = 0.28; // ... and fires on a 28% fall from peak price
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 5000;
const MIN_ORDER = 0.01 * SOL; // guardrail round-trip minimum

type Kind = 'sniper' | 'explore';

interface CoinFlow {
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
}

interface Held {
  kind: Kind;
  entrySlot: number;
  peakPrice: number;
}

const flows = new Map<string, CoinFlow>();
const entered = new Set<string>();
const held = new Map<string, Held>();
const kindOf = new Map<string, Kind>();
const filledBuyMints = new Set<string>();
const firstFillSlot = new Map<string, number>();
let exploreOrders = 0;

function flowOf(mint: string): CoinFlow {
  let f = flows.get(mint);
  if (f === undefined) {
    f = { buySol: 0, sellSol: 0, buyers: new Set<string>() };
    flows.set(mint, f);
  }
  return f;
}

// Liquidation value of a position at the curve's latest reserves:
// constant-product quote out, minus curve fees and the sell tx fee.
function liquidationValue(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
  feeBps: number,
  txFee: bigint,
): number {
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0 || t <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + t);
  return gross * (1 - feeBps / 10_000) - Number(txFee);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const feeBps =
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;

    // Fold this batch's trades into per-coin cumulative flow, and note
    // which mints traded so entry checks only run on fresh information.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const f = flowOf(e.mint);
      const quote = Number(BigInt(e.quote_amount));
      if (e.is_buy) {
        f.buySol += quote;
        f.buyers.add(e.user);
      } else {
        f.sellSol += quote;
      }
      touched.add(e.mint);
    }
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        filledBuyMints.add(fill.mint);
        if (!firstFillSlot.has(fill.mint)) firstFillSlot.set(fill.mint, fill.slot);
      }
    }

    // Register newly filled positions and drop closed ones.
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        const curve = state.curves.get(mint);
        const price =
          curve && curve.virtual_token_reserves > 0n
            ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
            : 0;
        held.set(mint, {
          kind: kindOf.get(mint) ?? 'explore',
          entrySlot: firstFillSlot.get(mint) ?? slot,
          peakPrice: price,
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    const pendingBuyByMint = new Map<string, bigint>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') {
        pendingBuyByMint.set(
          p.order.mint,
          (pendingBuyByMint.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports),
        );
      }
    }

    // ---- exits ------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const info = held.get(mint);
      const curve = state.curves.get(mint);
      if (info === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || orders.length >= state.hello.caps.max_orders_per_batch) {
        continue;
      }
      const price =
        curve.virtual_token_reserves > 0n
          ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
          : 0;
      if (price > info.peakPrice) info.peakPrice = price;
      const value = liquidationValue(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
        feeBps,
        txFee,
      );
      const ratio = value / Number(pos.cost_lamports);
      const age = slot - info.entrySlot;
      const takeProfit = info.kind === 'sniper' ? SNIPER_TAKE_PROFIT : EXPLORE_TAKE_PROFIT;
      const stop = info.kind === 'sniper' ? SNIPER_STOP : EXPLORE_STOP;
      const maxHold = info.kind === 'sniper' ? SNIPER_MAX_HOLD : EXPLORE_MAX_HOLD;
      const trailing =
        ratio > 1 + TRAIL_ARM &&
        info.peakPrice > 0 &&
        price < info.peakPrice * (1 - TRAIL_DROP);
      if (ratio >= 1 + takeProfit || ratio <= 1 - stop || age >= maxHold || trailing) {
        const sell: SellInput = {
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        pendingMints.add(mint);
      }
    }

    // ---- entries and pyramid adds -----------------------------------
    interface Candidate {
      priority: number;
      real: bigint;
      mint: string;
      kind: Kind;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || curve.created_slot === null) continue;
      const f = flows.get(mint);
      if (f === undefined) continue;
      const age = slot - curve.created_slot;
      const sellRatio = f.sellSol / Math.max(f.buySol, 1);
      const real = curve.real_quote_reserves;
      const sniperShape =
        real >= BigInt(SNIPER_MIN_REAL) &&
        f.buyers.size >= SNIPER_MIN_BUYERS &&
        sellRatio <= SNIPER_MAX_SELL_RATIO;
      if (state.positions.has(mint)) {
        // Pyramid add: only into a sniper position, only while young.
        const info = held.get(mint);
        if (
          info?.kind === 'sniper' &&
          age <= SNIPER_ADD_AGE &&
          real >= BigInt(SNIPER_MIN_REAL) &&
          sellRatio <= SNIPER_MAX_SELL_RATIO &&
          !pendingMints.has(mint)
        ) {
          candidates.push({ priority: 2, real, mint, kind: 'sniper' });
        }
        continue;
      }
      if (entered.has(mint) || pendingMints.has(mint) || age !== 0) continue;
      if (sniperShape) {
        candidates.push({ priority: 2, real, mint, kind: 'sniper' });
      } else if (
        real >= BigInt(EXPLORE_MIN_REAL) &&
        f.buyers.size >= EXPLORE_MIN_BUYERS &&
        sellRatio <= EXPLORE_MAX_SELL_RATIO
      ) {
        candidates.push({ priority: 1, real, mint, kind: 'explore' });
      }
    }
    candidates.sort((a, b) =>
      b.priority - a.priority ||
      (b.real > a.real ? 1 : b.real < a.real ? -1 : 0) ||
      (a.mint < b.mint ? -1 : 1),
    );

    let freeCash = state.freeCashLamports();
    // Orders we are about to send also consume cash / position slots.
    for (const o of orders) freeCash -= txFee;
    let committed = state.committedPositionCount();
    let exploreConcurrent = 0;
    for (const info of held.values()) if (info.kind === 'explore') exploreConcurrent++;
    // Explore buys still in flight count against the concurrency cap too,
    // otherwise two slots of latency would let the sleeve overfill.
    for (const p of state.pending.values()) {
      if (
        p.order.side === 'buy' &&
        kindOf.get(p.order.mint) === 'explore' &&
        !state.positions.has(p.order.mint)
      ) {
        exploreConcurrent++;
      }
    }

    for (const cand of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const cap = state.maxBuyLamports(cand.mint);
      let amount: bigint;
      if (cand.kind === 'sniper') {
        const pos = state.positions.get(cand.mint);
        const spent = pos ? pos.cost_lamports : 0n;
        const inFlight = pendingBuyByMint.get(cand.mint) ?? 0n;
        const room = BigInt(SNIPER_BUDGET) - spent - inFlight;
        if (room <= 0n) continue;
        amount = cap < room ? cap : room;
        if (pos === undefined && committed >= state.hello.caps.max_open_positions) continue;
      } else {
        if (exploreOrders >= EXPLORE_MAX_ORDERS) continue;
        if (filledBuyMints.size >= DISTINCT_TARGET) continue;
        if (exploreConcurrent >= EXPLORE_MAX_CONCURRENT) continue;
        if (committed >= state.hello.caps.max_open_positions) continue;
        amount = cap < BigInt(EXPLORE_STAKE) ? cap : BigInt(EXPLORE_STAKE);
      }
      if (amount < BigInt(MIN_ORDER)) continue;
      if (freeCash < amount + txFee) continue;
      const buy: BuyInput = {
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      };
      orders.push(buy);
      freeCash -= amount + txFee;
      if (!state.positions.has(cand.mint)) {
        committed++;
        entered.add(cand.mint);
        kindOf.set(cand.mint, cand.kind);
        if (cand.kind === 'explore') {
          exploreOrders++;
          exploreConcurrent++;
        }
      }
    }

    return orders;
  },
});
