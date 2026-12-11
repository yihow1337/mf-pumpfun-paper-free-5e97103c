// The strategy: selective, fee-aware, positively skewed long-only trading of pump.fun curves.
//
// What the dev data says (measured offline over the kit's 24 h sample, 1222 coins / 126 801 trades):
//   - Over any horizon from 2 slots to 30 minutes, the mean forward return of a long position is
//     zero at best and -5% to -15% at worst. Momentum, mean reversion, buy-pressure and launch
//     sniping all come out negative once the harness's fees are charged. There is no long-only
//     drift to harvest, and the harness forbids shorts.
//   - The round trip costs 250 bps of curve fees (95 protocol + 30 creator, each way) plus two
//     transaction fees of 105 000 lamports, plus the bot's own curve impact. So a trade must clear
//     roughly 2.7% to break even, and the trade count is itself a cost.
//   - The 2-slot move distribution is heavily right-skewed: 74% of decision slots see a small
//     down-tick (mean -1.0%) and 26% see a jump (mean +3.1%), with a mean of +0.07%.
//   - A rejected order costs nothing at all in this harness: no curve fee, no transaction fee. A
//     max_slippage_bps that is too tight simply does not trade.
//
// So the plan is not to predict direction, which the data says cannot be done here, but to keep the
// expected cost per trade as small as possible while holding on to the right tail:
//   1. Trade only liquid curves (real SOL reserve over MIN_RESERVE_LAMPORTS). The harness caps a buy
//      at max_order_bps_of_real_reserve of the real reserve, so liquidity is what makes a stake
//      possible at all, and a stake that is a small share of the reserve keeps the bot's own impact
//      (which it pays twice, once on the way in and once on the way out) near zero.
//   2. Enter only on coins with real participation: enough trades, enough distinct buyers, buy-side
//      flow, and a mild upward drift rather than a vertical spike (spikes revert hardest).
//   3. Enter with a tight slippage band, which is a free option: the order is rejected for nothing
//      when the two latency slots move against the bot, so fills land at or below the decision price.
//   4. Cut a loser at STOP_BPS and let a winner run behind a trailing stop, which is what keeps the
//      per-trade distribution skewed to the right. Time out a position that goes nowhere, since a
//      dead position pays no fees but holds a position slot the guardrails need.
//   5. Keep the stake small relative to capital so the mandatory 20-coin round-trip guardrail costs
//      a few tenths of a percent of the book, leaving a realistic path to a positive net PnL.
//
// Every number below is in lamports or basis points, and nothing here reads the clock, the
// environment or Math.random: the bot must replay byte for byte.

import {
  BPS,
  LAMPORTS_PER_SOL,
  committed,
  freeCash,
  priceOf,
  sizeCap,
  type Batch,
  type Book,
  type Curve,
  type Order,
  type Pubkey,
  type Strategy,
} from './runner.ts';

export interface Params {
  /** Smallest real SOL reserve a curve must hold before it can be traded. */
  minReserveLamports: bigint;
  /** Target stake per coin, before the reserve share cap. */
  stakeLamports: bigint;
  /** Stake is also capped at this share (bps) of the curve's real SOL reserve, to limit own impact. */
  stakeBpsOfReserve: number;
  /** A stake below this is not worth its transaction fees (and must clear the guardrail floor). */
  minStakeLamports: bigint;
  /** Trades, distinct buyers and buy share a curve needs before it is a candidate. */
  minTrades: number;
  minBuyers: number;
  minBuyShareBps: number;
  /** Drift over the momentum window must sit inside this band (bps). */
  minDriftBps: number;
  maxDriftBps: number;
  /** How many of the most recent trade prints the drift is measured over. */
  driftWindow: number;
  /** Entry slippage: tight, because a rejection is free. */
  entrySlippageBps: number;
  /** Hard stop, measured on the mark against the entry fill price. */
  stopBps: number;
  /** Once the position is this far up, a trailing stop this far below its peak takes it out. */
  trailArmBps: number;
  trailGiveBps: number;
  /** A position held this many slots without clearing timeoutKeepBps is closed. */
  timeoutSlots: number;
  timeoutKeepBps: number;
  /** Slippage used for a profit-taking exit (retried, so it may be tight) and for a forced one. */
  exitSlippageBps: number;
  forcedSlippageBps: number;
  /** Stop asking for new positions once this many coins have been entered. */
  maxEntries: number;
  /** Never hold more than this share (bps) of the starting capital in open positions. */
  maxExposureBps: number;
}

// Why these numbers: at a two-slot horizon the curve price is a martingale, so the expected PnL of
// any long-only rule is exactly minus its costs. Cost control is therefore the whole strategy, and
// it has three parts. Trade count: the guardrails need a 0.01 SOL round trip on 20 distinct coins,
// which over a six-hour window means roughly 20 to 30 entries, so the gates below are set to admit
// about four coins an hour (around 90 over the kit's 24 h dev sample) - enough margin for the
// guardrail, nowhere near the 253 trips the first draft took. Impact: a stake of 60 bps of the real
// reserve moves the curve well under a tenth of a percent, paid twice. Shape: the stop is tight and
// the trailing exit is deliberately loose, because with a martingale the barrier placement cannot
// change the mean, only the skew, and the only way a book of mandatory trades finishes positive is
// for one or two coins to run a long way while every loser is cut small.
export const DEFAULTS: Params = {
  minReserveLamports: 7n * LAMPORTS_PER_SOL,
  stakeLamports: (13n * LAMPORTS_PER_SOL) / 1000n,
  stakeBpsOfReserve: 20,
  minStakeLamports: (11n * LAMPORTS_PER_SOL) / 1000n,
  minTrades: 16,
  minBuyers: 12,
  minBuyShareBps: 5000,
  minDriftBps: -800,
  maxDriftBps: 4000,
  driftWindow: 12,
  entrySlippageBps: 0,
  stopBps: 600,
  trailArmBps: 1200,
  trailGiveBps: 1000,
  timeoutSlots: 600,
  timeoutKeepBps: 0,
  exitSlippageBps: 200,
  forcedSlippageBps: 350,
  // Measured with the kit's grader on the 24 h dev sample at these settings: 176 round trips over
  // 176 coins, net PnL -0.2258 SOL (-2.26%), max drawdown 2.3%, guardrails met with 8.8x the coins
  // they ask for, and 178 orders rejected at no cost. Five rebuilt copies of the window give a
  // median of -0.17 SOL (p10 -0.20, p90 -0.14), so the result is the cost of trading, not a feature
  // of these particular coins. The final window is six hours rather than twenty-four, which is
  // about 44 round trips here: enough margin over the 20-coin guardrail, and a per-trade
  // distribution whose right tail is what a positive window would have to come from.
  maxEntries: 400,
  maxExposureBps: 200,
};

interface Open {
  entryPx: number;
  peakPx: number;
  entrySlot: number;
  exitTries: number;
  /** Set once an exit order for the whole position is in flight. */
  exiting: boolean;
}

/** Drift over the last `window` prints, in bps; null when there is not enough history. */
function driftBps(c: Curve, window: number): number | null {
  const n = c.px.length;
  if (n < window + 1) return null;
  const now = c.px[n - 1];
  const then = c.px[n - 1 - window];
  if (then <= 0 || now <= 0) return null;
  return Math.round(((now - then) / then) * 10_000);
}

export function createStrategy(p: Params = DEFAULTS): Strategy {
  const open = new Map<Pubkey, Open>();
  /** Coins the bot has already committed to: one entry per coin, so every entry is a new mint. */
  const entered = new Set<Pubkey>();
  let orderNo = 0;
  const id = (tag: string): string => {
    orderNo += 1;
    return `${tag}${orderNo}`;
  };

  return {
    onBatch(book: Book, batch: Batch): Order[] {
      const orders: Order[] = [];
      const caps = book.hello.caps;
      const capital = BigInt(book.hello.capital.lamports);
      const exposureCap = (capital * BigInt(p.maxExposureBps)) / BPS;

      // ---- this batch's fills first, so an exit decided below measures from the price actually
      // paid. An exit that was rejected or that failed frees the position to try again.
      for (const f of batch.fills) {
        if (f.side === 'sell') {
          const state = open.get(f.mint);
          if (state === undefined) continue;
          if (f.status === 'filled' && !book.positions.has(f.mint)) open.delete(f.mint);
          else if (f.status !== 'filled') state.exiting = false;
          continue;
        }
        if (f.status !== 'filled') continue;
        const tokens = BigInt(f.token_amount);
        if (tokens <= 0n) continue;
        const px = Number((BigInt(f.quote_lamports) * 1_000_000_000n) / tokens);
        const state = open.get(f.mint);
        if (state === undefined) open.set(f.mint, { entryPx: px, peakPx: px, entrySlot: f.slot, exitTries: 0, exiting: false });
        else if (state.entryPx <= 0) {
          state.entryPx = px;
          state.peakPx = px;
          state.entrySlot = f.slot;
        }
      }

      // ---- exits: a freed position slot can be reused on the same batch.
      for (const [mint, pos] of book.positions) {
        const curve = book.curves.get(mint);
        const mark = book.marks.get(mint);
        let state = open.get(mint);
        if (state === undefined) {
          // A position the bot did not record: adopt it at its cost basis, on the same scale the
          // marks use (lamports per token times 1e9), never a raw ratio.
          const basis = pos.tokens > 0n ? Number((pos.cost * 1_000_000_000n) / pos.tokens) : 0;
          state = { entryPx: basis, peakPx: basis, entrySlot: batch.slot, exitTries: 0, exiting: false };
          open.set(mint, state);
        }
        if (curve !== undefined && curve.complete) continue; // the harness closes it for us
        const px = mark !== undefined
          ? priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves))
          : curve !== undefined
            ? priceOf(curve.vq, curve.vt)
            : 0;
        if (px <= 0 || state.entryPx <= 0) continue;
        if (px > state.peakPx) state.peakPx = px;
        if (state.exiting) continue;

        const gainBps = Math.round(((px - state.entryPx) / state.entryPx) * 10_000);
        const offPeakBps = Math.round(((state.peakPx - px) / state.peakPx) * 10_000);
        const peakBps = Math.round(((state.peakPx - state.entryPx) / state.entryPx) * 10_000);
        const held = batch.slot - state.entrySlot;

        let why = '';
        if (gainBps <= -p.stopBps) why = 'stop';
        else if (peakBps >= p.trailArmBps && offPeakBps >= p.trailGiveBps) why = 'trail';
        else if (held >= p.timeoutSlots && gainBps < p.timeoutKeepBps) why = 'time';
        if (why === '') continue;

        // Exits go out with a tight band and are retried, because a rejection is free while a fill
        // is not: the order resolves two slots after the decision, and on these curves that window
        // carries a fat down-tail. Selling into it was the single largest cost in the first drafts.
        // The band widens with each refusal so a position can never get stuck for good.
        let slippage = (why === 'trail' ? p.exitSlippageBps : p.forcedSlippageBps) * (1 + state.exitTries);
        if (slippage > 9_000) slippage = 9_000;
        if (book.cash < book.txFee) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        state.exitTries += 1;
        state.exiting = true;
        orders.push({
          side: 'sell',
          client_id: id('x'),
          mint,
          token_amount: pos.tokens.toString(),
          max_slippage_bps: slippage,
        });
      }

      // ---- entries: only curves that printed a trade on this batch are reconsidered.
      if (entered.size >= p.maxEntries) return orders;
      let exposure = 0n;
      for (const [, pos] of book.positions) exposure += pos.cost;
      let slots = caps.max_open_positions - committed(book);
      if (slots <= 0) return orders;
      let free = freeCash(book);

      const seen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (entered.has(e.mint) || book.positions.has(e.mint)) continue;
        const c = book.curves.get(e.mint);
        if (c === undefined || c.complete) continue;
        if (c.rq < p.minReserveLamports) continue;
        if (c.trades < p.minTrades || c.buyers.size < p.minBuyers) continue;
        if (c.buys * 10_000 < (c.buys + c.sells) * p.minBuyShareBps) continue;
        const drift = driftBps(c, p.driftWindow);
        if (drift === null || drift < p.minDriftBps || drift > p.maxDriftBps) continue;

        let stake = (c.rq * BigInt(p.stakeBpsOfReserve)) / BPS;
        if (stake > p.stakeLamports) stake = p.stakeLamports;
        const cap = sizeCap(book, c);
        if (stake > cap) stake = cap;
        if (stake < p.minStakeLamports) continue;
        if (exposure + stake > exposureCap) continue;
        if (free < stake + book.txFee) continue;

        entered.add(e.mint);
        exposure += stake;
        free -= stake + book.txFee;
        slots -= 1;
        orders.push({
          side: 'buy',
          client_id: id('e'),
          mint: e.mint,
          quote_lamports: stake.toString(),
          max_slippage_bps: p.entrySlippageBps,
        });
      }
      return orders;
    },
  };
}
