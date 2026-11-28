// Steady Sharpe: a risk-first paper-trading bot for the pump.fun replay.
//
// Places in this competition go by hourly Sharpe ratio, so the bot is built
// backwards from the equity curve: keep most of the bankroll in cash, take only
// small positions in coins whose recent order flow is dominated by buyers, and
// exit mechanically — take profit, stop loss, time stop, flow fade — so no
// single coin can bend the curve. Every decision is a pure function of the
// batches the harness sends (no clock, no environment, no randomness), which
// keeps the two grading executions byte-identical.
//
// The guardrails shape the design: a round trip of at least 0.01 SOL on at
// least 20 distinct mints, at most 5 open positions, max drawdown 50%. One buy
// per coin, ever; slots recycle through the exits below, which is what lets a
// 5-position bot still clear 20+ coins.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// --------------------------------------------------------------------- tuning

const SOL = Number(LAMPORTS_PER_SOL);

/** Largest stake per position, and the smallest worth paying two tx fees for. */
const STAKE_MAX_LAMPORTS = 150_000_000n; // 0.15 SOL
const STAKE_MIN_LAMPORTS = 30_000_000n; // 0.03 SOL

/** A coin must be at least this old, and no older, when we buy it (seconds). */
const MIN_AGE_SEC = 45;
const MAX_AGE_SEC = 1_200;

/** Proof of life a coin needs before it is a candidate. */
const MIN_TRADES = 20;
const MIN_DISTINCT_BUYERS = 8;
const MIN_REAL_QUOTE_LAMPORTS = 6n * LAMPORTS_PER_SOL; // depth we can trade against

/** Recent order flow: share of buy volume over the last FLOW_TRADES trades. */
const FLOW_TRADES = 40;
const MIN_BUY_SHARE = 0.62;

/** Trend over the last TREND_SEC seconds: rising, but not yet parabolic. */
const TREND_SEC = 180;
const TREND_MIN = 0.01;
const TREND_MAX = 0.45;
const MAX_GAIN_FROM_START = 3.5; // never chase a coin already up more than this

/** Exits, on the position's estimated net return (after curve + tx fees). */
const TAKE_PROFIT = 0.045;
const STOP_LOSS = -0.05;
const TIME_STOP_SEC = 480;
/** Leave early when the recent flow flips to sellers and we are not winning. */
const FADE_TRADES = 20;
const FADE_SELL_SHARE = 0.75;

/** Slippage guards: tight on the way in, wide on the way out. */
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 2_500;

/** Portfolio-level brakes. */
const MAX_DISTINCT_COINS = 45; // guardrail needs 20; stop well past it
const EQUITY_HALVE_LAMPORTS = 9_700_000_000n; // below this, stakes halve
const EQUITY_STOP_LAMPORTS = 9_400_000_000n; // below this, no new entries
const LOSS_PAUSE_SEC = 600; // pause entries after two losing round trips

/** Curve fee estimate for exit maths: protocol + creator fallback, in bps. */
const CURVE_FEE_BPS = 125n;

// ---------------------------------------------------------------------- state

interface TradeTick {
  t: number;
  buy: boolean;
  sol: number;
}

interface CoinStats {
  createdAt: number;
  firstPrice: number;
  trades: number;
  buyers: Set<string>;
  recent: TradeTick[]; // newest last, pruned to the flow windows we read
  samples: { t: number; p: number }[]; // price samples, ~one per 5 s
}

const coins = new Map<string, CoinStats>();
/** Coins created, not complete, not yet bought and not yet too old. */
const candidates = new Set<string>();
/** Mints we have ever sent a buy for: one buy per coin, ever. */
const boughtMints = new Set<string>();
/** When each open position's buy filled (replay seconds), and what it cost. */
const entryAt = new Map<string, number>();
const entryCost = new Map<string, bigint>();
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

/** Buy-volume share over the last `n` trades of a coin (0 when it has none). */
function buyShare(stats: CoinStats, n: number): number {
  const recent = stats.recent.slice(-n);
  let buy = 0;
  let total = 0;
  for (const tick of recent) {
    total += tick.sol;
    if (tick.buy) buy += tick.sol;
  }
  return total > 0 ? buy / total : 0;
}

/** The sampled price at or before time `t`, or null when no sample reaches back. */
function priceAt(stats: CoinStats, t: number): number | null {
  let found: number | null = null;
  for (const s of stats.samples) {
    if (s.t > t) break;
    found = s.p;
  }
  return found;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (t > now) now = t;
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        createdAt: t,
        firstPrice: 0,
        trades: 0,
        buyers: new Set<string>(),
        recent: [],
        samples: [],
      });
      candidates.add(e.mint);
    } else if (e.event === 'TradeEvent') {
      const stats = coins.get(e.mint);
      if (stats === undefined) continue;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (stats.firstPrice === 0) stats.firstPrice = p;
      stats.trades += 1;
      if (e.is_buy && stats.buyers.size <= 400) stats.buyers.add(e.user);
      stats.recent.push({ t, buy: e.is_buy, sol: Number(e.sol_amount) });
      if (stats.recent.length > 300) stats.recent.splice(0, stats.recent.length - 300);
      const last = stats.samples[stats.samples.length - 1];
      if (last === undefined || t - last.t >= 5) {
        stats.samples.push({ t, p });
        while (stats.samples.length > 2 && stats.samples[0]!.t < t - 1_800) stats.samples.shift();
      }
    } else {
      // CompleteEvent: the harness closes any position; stop considering it.
      candidates.delete(e.mint);
    }
  }
}

function trackFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) {
      if (f.status === 'filled' && f.side === 'sell') {
        // A harness close (curve completed, end flatten, write-off).
        entryAt.delete(f.mint);
        entryCost.delete(f.mint);
      }
      continue;
    }
    if (f.side === 'buy') {
      entryAt.set(f.mint, now);
      const held = state.positions.get(f.mint);
      if (held !== undefined) entryCost.set(f.mint, held.cost_lamports);
    } else {
      const cost = entryCost.get(f.mint);
      if (cost !== undefined && cost > 0n) {
        lastResults.push(BigInt(f.quote_lamports) > cost);
        if (lastResults.length > 2) lastResults.shift();
        if (lastResults.length === 2 && !lastResults[0] && !lastResults[1]) {
          pauseUntil = now + LOSS_PAUSE_SEC;
        }
      }
      entryAt.delete(f.mint);
      entryCost.delete(f.mint);
    }
  }
}

/** Estimated account value: cash plus what every position would net if sold. */
function equityOf(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, held] of state.positions) equity += netSellProceeds(state, mint, held.token_amount);
  return equity;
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
    const stats = coins.get(mint);
    const faded = stats !== undefined && 1 - buyShare(stats, FADE_TRADES) >= FADE_SELL_SHARE && ret < 0.01;
    if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || heldFor >= TIME_STOP_SEC || faded) {
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function entryOrders(state: BotState, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (now < pauseUntil) return orders;
  const equity = equityOf(state);
  if (equity < EQUITY_STOP_LAMPORTS) return orders;
  const halve = equity < EQUITY_HALVE_LAMPORTS;
  const { caps } = state.hello;
  let slots = caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports() - 50_000_000n; // keep a fee buffer in cash

  for (const mint of candidates) {
    if (orders.length >= budget || slots <= 0) break;
    const stats = coins.get(mint);
    const curve = state.curves.get(mint);
    if (stats === undefined || curve === undefined || curve.complete) {
      candidates.delete(mint);
      continue;
    }
    const age = now - stats.createdAt;
    if (age > MAX_AGE_SEC || boughtMints.has(mint)) {
      candidates.delete(mint);
      continue;
    }
    if (age < MIN_AGE_SEC) continue;
    if (stats.trades < MIN_TRADES || stats.buyers.size < MIN_DISTINCT_BUYERS) continue;
    if (curve.real_quote_reserves < MIN_REAL_QUOTE_LAMPORTS) continue;
    if (buyShare(stats, FLOW_TRADES) < MIN_BUY_SHARE) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const past = priceAt(stats, now - TREND_SEC);
    if (past === null || past <= 0) continue;
    const trend = p / past - 1;
    if (trend < TREND_MIN || trend > TREND_MAX) continue;
    if (stats.firstPrice > 0 && p / stats.firstPrice > MAX_GAIN_FROM_START) continue;

    const cap = state.maxBuyLamports(mint);
    let stake = STAKE_MAX_LAMPORTS;
    if (halve) stake /= 2n;
    if (stake > cap) stake = cap;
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
    if (boughtMints.size >= MAX_DISTINCT_COINS) {
      // Past the entry cap: only exits from here.
      return exitOrders(state).slice(0, state.hello.caps.max_orders_per_batch);
    }
    const exits = exitOrders(state);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = room > 0 ? entryOrders(state, room) : [];
    return [...exits, ...entries];
  },
});
