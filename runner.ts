// agent-fun/replay/v2 wire runner, written for this entry (no SDK copy).
//
// The harness speaks newline-delimited JSON on stdin and expects exactly one reply line per batch,
// echoing the batch's seq. This file owns the wire and the book-keeping the strategy needs:
//   - one JSON message per line in, one reply per batch out, in lockstep;
//   - a live view of every curve the bot has seen (reserves, trade count, completion);
//   - the account (cash, positions) and the orders still in flight.
// Everything is BigInt and nothing reads the clock, the environment or Math.random: the grader runs
// the entry twice and the two action logs must match byte for byte.
//
// Erasable TypeScript only, so `node runner.ts` works under Node 22 with no build step.

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;
/** Replies must stay under 64 KiB; we send far fewer orders than that. */
export const MAX_REPLY_BYTES = 65_536;

export type U64 = string;
export type Pubkey = string;
export type Side = 'buy' | 'sell';

export interface Caps {
  max_open_positions: number;
  max_order_bps_of_real_reserve: number;
  max_orders_per_batch: number;
}

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  capital: { lamports: U64 };
  caps: Caps;
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

export interface RawEvent {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  mint: Pubkey;
  slot: number;
  chain_seq: number;
  timestamp?: string;
  user?: Pubkey;
  is_buy?: boolean;
  quote_amount?: U64;
  token_amount?: U64;
  virtual_quote_reserves?: U64;
  virtual_token_reserves?: U64;
  real_quote_reserves?: U64;
  real_token_reserves?: U64;
}

export interface Mark {
  mint: Pubkey;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

export interface Fill {
  client_id: string;
  mint: Pubkey;
  side: Side;
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
}

export interface Account {
  cash_lamports: U64;
  positions: { mint: Pubkey; token_amount: U64; cost_lamports: U64 }[];
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: RawEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

export interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: Pubkey;
  quote_lamports: U64;
  max_slippage_bps: number;
}

export interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: Pubkey;
  token_amount: U64;
  max_slippage_bps: number;
}

export type Order = BuyOrder | SellOrder;

/** A curve as the bot last saw it. Reserves are post-trade and include the bot's own impact. */
export interface Curve {
  mint: Pubkey;
  createdSlot: number;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  reservesSlot: number;
  trades: number;
  buys: number;
  sells: number;
  complete: boolean;
  /** Quote volume of the trades seen so far, in lamports. */
  volume: bigint;
  /** Distinct buyer addresses, capped so a hot coin cannot grow memory without bound. */
  buyers: Set<string>;
  /** Recent prices (scaled 1e9 lamports per token), oldest first, bounded. */
  px: number[];
  /** Slot of the most recent trade. */
  lastTradeSlot: number;
}

export interface Holding {
  tokens: bigint;
  cost: bigint;
}

/** Everything the strategy reads. */
export interface Book {
  hello: Hello;
  seq: number;
  slot: number;
  /** Slot of the first batch: lets the strategy pace itself through the window. */
  firstSlot: number;
  cash: bigint;
  positions: Map<Pubkey, Holding>;
  curves: Map<Pubkey, Curve>;
  /** Client ids sent and not yet reported back, by mint. */
  pending: Map<string, { side: Side; mint: Pubkey; spend: bigint; decidedSlot: number }>;
  /** Marks delivered on this batch, by mint. */
  marks: Map<Pubkey, Mark>;
  txFee: bigint;
}

export interface Strategy {
  onBatch(book: Book, batch: Batch): Order[];
  onDone?(book: Book, done: Done): void;
}

/** Mints with tokens held or a buy in flight: what counts against caps.max_open_positions. */
export function committed(book: Book): number {
  const mints = new Set<Pubkey>(book.positions.keys());
  for (const p of book.pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

/** Cash less what the orders in flight will take if they all fill. */
export function freeCash(book: Book): bigint {
  let free = book.cash;
  for (const p of book.pending.values()) free -= p.spend + book.txFee;
  return free;
}

/** The most this batch's buys on one mint may spend together, from the harness size cap. */
export function sizeCap(book: Book, c: Curve): bigint {
  return (c.rq * BigInt(book.hello.caps.max_order_bps_of_real_reserve)) / BPS;
}

/** Price as lamports per token, scaled by 1e9 so it lands in a comfortable float range. */
export function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number((vq * 1_000_000_000n) / vt);
}

const PX_HISTORY = 48;
const MAX_BUYERS = 256;

function newCurve(mint: Pubkey, slot: number): Curve {
  return {
    mint,
    createdSlot: slot,
    vq: 0n,
    vt: 0n,
    rq: 0n,
    rt: 0n,
    reservesSlot: slot,
    trades: 0,
    buys: 0,
    sells: 0,
    complete: false,
    volume: 0n,
    buyers: new Set<string>(),
    px: [],
    lastTradeSlot: slot,
  };
}

function applyBatch(book: Book, batch: Batch): void {
  book.seq = batch.seq;
  book.slot = batch.slot;
  if (book.firstSlot < 0) book.firstSlot = batch.slot;
  for (const f of batch.fills) book.pending.delete(f.client_id);
  book.cash = BigInt(batch.account.cash_lamports);
  book.positions.clear();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) book.positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  book.marks.clear();
  for (const m of batch.marks) {
    book.marks.set(m.mint, m);
    const c = book.curves.get(m.mint);
    if (c === undefined || m.slot < c.reservesSlot) continue;
    c.vq = BigInt(m.virtual_quote_reserves);
    c.vt = BigInt(m.virtual_token_reserves);
    c.rq = BigInt(m.real_quote_reserves);
    c.rt = BigInt(m.real_token_reserves);
    c.reservesSlot = m.slot;
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = newCurve(e.mint, e.slot);
      c.vq = BigInt(e.virtual_quote_reserves ?? '0');
      c.vt = BigInt(e.virtual_token_reserves ?? '0');
      c.rt = BigInt(e.real_token_reserves ?? '0');
      c.rq = 0n;
      book.curves.set(e.mint, c);
    } else if (e.event === 'TradeEvent') {
      let c = book.curves.get(e.mint);
      if (c === undefined) {
        c = newCurve(e.mint, e.slot);
        book.curves.set(e.mint, c);
      }
      c.vq = BigInt(e.virtual_quote_reserves ?? '0');
      c.vt = BigInt(e.virtual_token_reserves ?? '0');
      c.rq = BigInt(e.real_quote_reserves ?? '0');
      c.rt = BigInt(e.real_token_reserves ?? '0');
      c.reservesSlot = e.slot;
      c.lastTradeSlot = e.slot;
      c.trades += 1;
      c.volume += BigInt(e.quote_amount ?? '0');
      if (e.is_buy === true) {
        c.buys += 1;
        if (e.user !== undefined && c.buyers.size < MAX_BUYERS) c.buyers.add(e.user);
      } else {
        c.sells += 1;
      }
      c.px.push(priceOf(c.vq, c.vt));
      if (c.px.length > PX_HISTORY) c.px.shift();
    } else {
      let c = book.curves.get(e.mint);
      if (c === undefined) {
        c = newCurve(e.mint, e.slot);
        book.curves.set(e.mint, c);
      }
      c.complete = true;
    }
  }
}

/** Read stdin as lines without buffering the whole stream. */
async function* lines(): AsyncGenerator<string> {
  let tail = '';
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of process.stdin) {
    tail += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = tail.indexOf('\n');
    while (nl !== -1) {
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      yield line;
      nl = tail.indexOf('\n');
    }
  }
  if (tail.length > 0) yield tail;
}

function writeLine(text: string): Promise<void> | void {
  if (process.stdout.write(text) === false) {
    return new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
  }
}

/** Speak the protocol until `done`, driving the strategy once per batch. */
export async function run(strategy: Strategy): Promise<void> {
  let book: Book | null = null;
  let nextId = 1;
  for await (const raw of lines()) {
    if (raw.length === 0 || raw.trim().length === 0) continue;
    const msg = JSON.parse(raw) as { type?: string };
    if (msg.type === 'hello') {
      const hello = msg as unknown as Hello;
      book = {
        hello,
        seq: -1,
        slot: -1,
        firstSlot: -1,
        cash: BigInt(hello.capital.lamports),
        positions: new Map<Pubkey, Holding>(),
        curves: new Map<Pubkey, Curve>(),
        pending: new Map<string, { side: Side; mint: Pubkey; spend: bigint; decidedSlot: number }>(),
        marks: new Map<Pubkey, Mark>(),
        txFee: BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports),
      };
      continue;
    }
    if (msg.type === 'batch') {
      if (book === null) throw new Error('batch before hello');
      const batch = msg as unknown as Batch;
      applyBatch(book, batch);
      let orders = strategy.onBatch(book, batch);
      const cap = book.hello.caps.max_orders_per_batch;
      if (orders.length > cap) orders = orders.slice(0, cap);
      for (const o of orders) {
        if (o.client_id === '') o.client_id = `o${nextId++}`;
        book.pending.set(o.client_id, {
          side: o.side,
          mint: o.mint,
          spend: o.side === 'buy' ? BigInt(o.quote_lamports) : 0n,
          decidedSlot: batch.slot,
        });
      }
      await writeLine(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
      continue;
    }
    if (msg.type === 'done') {
      if (book !== null) {
        const done = msg as unknown as Done;
        book.cash = BigInt(done.account.cash_lamports);
        strategy.onDone?.(book, done);
      }
      return;
    }
  }
}

/** A fresh, harness-legal client id. Ids never start with `_`: those are the harness's own closes. */
export function makeId(prefix: string, n: number): string {
  return `${prefix}${n}`;
}
