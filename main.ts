// Steady Sharpe: a risk-first paper-trading bot for the pump.fun replay.
//
// Places in this competition go by hourly Sharpe ratio and a prize needs a net
// PnL above zero, so the bot trades as little as the guardrails allow, in the
// one segment that backtests near breakeven before fees, and protects the
// equity curve everywhere else.
//
// What the dev window's 1,222 coins say (offline study of the kit dataset):
// confirmed momentum, mean reversion and deep-coin scalping all lose several
// percent per round trip after the ~2.5% curve fees. The least-bad segment is
// the launch burst: a coin that pulls at least 8 distinct buyers and 3 SOL of
// buy volume inside its first 30 seconds, bought immediately — while fresh
// buyers are still arriving and no single wallet dominates the burst — with a
// wide take-profit, a contained stop and a 10-minute time stop. Its forward
// drift is roughly flat, so the result turns on cost control: stakes stay
// small, a tight buy slippage cap refuses late chases for free (rejected
// orders pay nothing), and entries stop for good once 22 round trips are
// done — the guardrail asks for 20, and every extra trade is pure fee drag.
//
// Every decision is a pure function of the batches the harness sends (no
// clock, no environment, no randomness), so the two grading executions agree
// byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// --------------------------------------------------------------------- tuning

/** The launch-burst window: a coin's first seconds decide everything. */
const BURST_WINDOW_SEC = 30;
/** Entries are still allowed this long after creation (batch timing slack). */
const ENTRY_DEADLINE_SEC = 45;
const BURST_MIN_BUYERS = 8;
const BURST_MIN_BUY_LAMPORTS = 3n * LAMPORTS_PER_SOL;
const BURST_MIN_BUY_SHARE = 0.7; // of the window's total traded volume
const BURST_MAX_GAIN = 2.0; // never chase a coin already up more than +200%
/** One wallet dominating the burst is the classic bundled-launch rug setup. */
const BURST_MAX_TOP_BUYER_SHARE = 0.45;

/** Stake per position: small, and never below the size that makes fees silly. */
const STAKE_LAMPORTS = 80_000_000n; // 0.08 SOL
const STAKE_MIN_LAMPORTS = 20_000_000n; // 0.02 SOL (round trips need >= 0.01)

/** The burst must still be alive when we can fill: fresh buying in the last
 * CONTINUATION_SEC seconds, not just a burst that already ended. */
const CONTINUATION_SEC = 10;
const CONTINUATION_MIN_BUY_LAMPORTS = 1n * LAMPORTS_PER_SOL;
const CONTINUATION_MIN_BUYERS = 3;

/** Exits, on the position's estimated net return (after curve + tx fees).
 * Wide take-profit, contained stop: the segment's value sits in its right
 * tail (a few burst coins run far), so winners are given room. */
const TAKE_PROFIT = 0.2;
const STOP_LOSS = -0.1;
const TIME_STOP_SEC = 600;

/** Slippage guards: tight on the way in (refuse chases), wide on the way out.
 * A stop or time-stop sell takes any price: riding a rug while slippage
 * rejections pile up is how one coin becomes a third of all losses. */
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 2_500;
const EXIT_ANY_PRICE_BPS = 10_000;

/** Portfolio-level brakes. */
const TARGET_ROUND_TRIPS = 22; // guardrail minimum is 20
const MAX_DISTINCT_COINS = 30;
const EQUITY_STOP_LAMPORTS = 9_400_000_000n; // below this, no new entries
const LOSS_PAUSE_SEC = 900; // pause entries after two losing round trips

/** Curve fee estimate for exit maths: protocol + creator fallback, in bps. */
const CURVE_FEE_BPS = 125n;

// ---------------------------------------------------------------------- state

interface CoinStats {
  createdAt: number;
  firstPrice: number;
  buyers: Set<string>;
  /** Buy volume per wallet inside the window (concentration check). */
  buyerVol: Map<string, bigint>;
  buyLamports: bigint;
  totalLamports: bigint;
  /** Every trade inside the first minute, for the continuation check. */
  early: { t: number; buy: boolean; sol: bigint; user: string }[];
}

const coins = new Map<string, CoinStats>();
/** Coins still inside their entry window. */
const candidates = new Set<string>();
/** Mints we have ever sent a buy for: one buy per coin, ever. */
const boughtMints = new Set<string>();
/** When each open position's buy filled (replay seconds), and what it cost. */
const entryAt = new Map<string, number>();
const entryCost = new Map<string, bigint>();
/** Completed round trips (a filled sell or a harness close of a bought coin). */
let roundTripsDone = 0;
/** Realised result of the last two closed round trips, for the loss pause. */
const lastResults: boolean[] = [];
let pauseUntil = 0;
/** Latest replay time seen (seconds, from event timestamps). */
let now = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  return vToken === 0n ? 0 : Number(vQuote) / Number(vToken);
}

/** What selling `tokens` into the curve would net now, after curve + tx fees. */
function netSellProceeds(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || tokens <= 0n) return 0n;
  const gross = (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  const fees = (gross * CURVE_FEE_BPS) / 10_000n;
  const net = gross - fees - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (t > now) now = t;
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, { createdAt: t, firstPrice: 0, buyers: new Set<string>(), buyerVol: new Map<string, bigint>(), buyLamports: 0n, totalLamports: 0n, early: [] });
      candidates.add(e.mint);
    } else if (e.event === 'TradeEvent') {
      const stats = coins.get(e.mint);
      if (stats === undefined) continue;
      if (stats.firstPrice === 0) {
        stats.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      }
      // Only the burst window feeds the entry decision.
      if (t - stats.createdAt <= BURST_WINDOW_SEC) {
        const amount = BigInt(e.sol_amount);
        stats.totalLamports += amount;
        if (e.is_buy) {
          stats.buyLamports += amount;
          if (stats.buyers.size <= 400) stats.buyers.add(e.user);
          stats.buyerVol.set(e.user, (stats.buyerVol.get(e.user) ?? 0n) + amount);
        }
      }
      if (t - stats.createdAt <= 60 && stats.early.length <= 500) {
        stats.early.push({ t, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
      }
    } else {
      candidates.delete(e.mint);
    }
  }
  // Retire coins whose entry window has closed.
  for (const mint of candidates) {
    const stats = coins.get(mint);
    if (stats === undefined || now - stats.createdAt > ENTRY_DEADLINE_SEC) candidates.delete(mint);
  }
}

function trackFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'sell') {
      // Our exit or a harness close: the round trip is complete either way.
      if (boughtMints.has(f.mint)) roundTripsDone += 1;
      if (!f.client_id.startsWith('_')) {
        const cost = entryCost.get(f.mint);
        if (cost !== undefined && cost > 0n) {
          lastResults.push(BigInt(f.quote_lamports) > cost);
          if (lastResults.length > 2) lastResults.shift();
          if (lastResults.length === 2 && !lastResults[0] && !lastResults[1]) {
            pauseUntil = now + LOSS_PAUSE_SEC;
          }
        }
      }
      entryAt.delete(f.mint);
      entryCost.delete(f.mint);
    } else if (!f.client_id.startsWith('_')) {
      entryAt.set(f.mint, now);
      const held = state.positions.get(f.mint);
      if (held !== undefined) entryCost.set(f.mint, held.cost_lamports);
    }
  }
}

function pendingOn(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === side) return true;
  return false;
}

// ------------------------------------------------------------------ decisions

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, held] of state.positions) {
    if (pendingOn(state, mint, 'sell')) continue;
    const cost = entryCost.get(mint) ?? held.cost_lamports;
    if (cost <= 0n) continue;
    const net = netSellProceeds(state, mint, held.token_amount);
    const ret = Number(net - cost) / Number(cost);
    const heldFor = now - (entryAt.get(mint) ?? now);
    if (ret >= TAKE_PROFIT) {
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (ret <= STOP_LOSS || heldFor >= TIME_STOP_SEC) {
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: EXIT_ANY_PRICE_BPS });
    }
  }
  return orders;
}

function entryOrders(state: BotState, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (now < pauseUntil) return orders;
  if (roundTripsDone >= TARGET_ROUND_TRIPS) return orders;
  if (boughtMints.size >= MAX_DISTINCT_COINS) return orders;
  if (state.cash < EQUITY_STOP_LAMPORTS) return orders;
  const { caps } = state.hello;
  let slots = caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports() - 50_000_000n; // keep a fee buffer in cash

  for (const mint of candidates) {
    if (orders.length >= budget || slots <= 0) break;
    if (boughtMints.has(mint)) continue;
    const stats = coins.get(mint);
    const curve = state.curves.get(mint);
    if (stats === undefined || curve === undefined || curve.complete) continue;
    if (stats.buyers.size < BURST_MIN_BUYERS) continue;
    if (stats.buyLamports < BURST_MIN_BUY_LAMPORTS) continue;
    if (stats.totalLamports === 0n) continue;
    const share = Number(stats.buyLamports) / Number(stats.totalLamports);
    if (share < BURST_MIN_BUY_SHARE) continue;
    // Concentration: no single wallet may dominate the burst's buy volume.
    let topBuyer = 0n;
    for (const v of stats.buyerVol.values()) if (v > topBuyer) topBuyer = v;
    if (Number(topBuyer) / Number(stats.buyLamports) > BURST_MAX_TOP_BUYER_SHARE) continue;
    // Continuation: fresh buyers must still be arriving in the last seconds.
    let contVol = 0n;
    const contBuyers = new Set<string>();
    for (const tick of stats.early) {
      if (tick.buy && tick.t >= now - CONTINUATION_SEC) {
        contVol += tick.sol;
        contBuyers.add(tick.user);
      }
    }
    if (contVol < CONTINUATION_MIN_BUY_LAMPORTS || contBuyers.size < CONTINUATION_MIN_BUYERS) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (stats.firstPrice > 0 && p / stats.firstPrice - 1 > BURST_MAX_GAIN) continue;

    const cap = state.maxBuyLamports(mint);
    const stake = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (stake < STAKE_MIN_LAMPORTS) continue;
    if (free < stake + state.txFeeLamports()) continue;

    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    boughtMints.add(mint);
    candidates.delete(mint);
    free -= stake + state.txFeeLamports();
    slots -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    trackEvents(batch);
    trackFills(state, batch);
    const exits = exitOrders(state);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = room > 0 ? entryOrders(state, room) : [];
    return [...exits, ...entries];
  },
});
