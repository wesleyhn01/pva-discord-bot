import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

/**
 * buying → waiting → code → done, with reuse going from code back to waiting.
 * Refunding and reusing only last while PVADeals is being asked.
 * Unknown means PVADeals never confirmed whether the order was bought.
 */
export type OrderState =
  | 'buying' | 'waiting' | 'refunding' | 'code' | 'reusing'
  | 'done' | 'refunded' | 'expired' | 'failed' | 'unknown';

export const ACTIVE_STATES: readonly OrderState[] = ['waiting', 'refunding', 'code', 'reusing'];

export interface Order {
  id: number;
  /** Idempotency key sent to PVADeals. */
  key: string;
  /** The button press that created the order. */
  click: string;
  buyerId: string;
  buyerName: string;
  serviceId: string;
  serviceName: string;
  state: OrderState;
  remoteId: string | null;
  number: string;

  price: number;
  /** Price on the swap button. */
  swapPrice: number;
  /** Paid for all reuses, including the latest. */
  reuseTotal: number;
  lastReuseCost: number;
  reuseCount: number;

  createdAt: number;
  startedAt: number;
  /** When the current countdown began: the purchase, or the latest reuse. */
  windowStart: number;
  endsAt: number;
  firstCodeAt: number | null;

  code: string;
  sms: string;
  /** PVADeals' IDs of the codes already announced. */
  seenCodes: string[];

  canRefund: boolean;
  canReuse: boolean;
  refundRefused: boolean;
  swapOffer: 'none' | 'open' | 'declined';

  messageId: string | null;
  /** Goes up whenever the channel message needs to change. */
  version: number;
  shownVersion: number;
  /** Post a new message instead of editing, so that the buyer is notified. */
  repost: boolean;
}

export type NewOrder = Pick<Order, 'key' | 'click' | 'buyerId' | 'buyerName' | 'serviceId' | 'serviceName' | 'price'>;

export interface Favourite {
  serviceId: string;
  name: string;
}

export interface Usage {
  name: string;
  month: number;
  today: number;
  codes: number;
}

export interface Timing {
  typicalMs: number | null;
  offerSwapAfterMs: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEFAULT_SWAP_OFFER_MS = 4 * MINUTE;
const PURCHASES_TO_LEARN_FROM = 20;

type Row = Record<string, SQLOutputValue>;

export class Store {
  readonly #db: DatabaseSync;

  constructor(dataDir: string) {
    if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.#db = new DatabaseSync(dataDir === ':memory:' ? dataDir : join(dataDir, 'bot.sqlite'));
    // secure_delete overwrites removed codes instead of leaving them readable in the file.
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        click TEXT NOT NULL UNIQUE,
        buyerId TEXT NOT NULL,
        buyerName TEXT NOT NULL,
        serviceId TEXT NOT NULL,
        serviceName TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'buying',
        remoteId TEXT UNIQUE,
        number TEXT NOT NULL DEFAULT '',
        price REAL NOT NULL,
        swapPrice REAL NOT NULL,
        reuseTotal REAL NOT NULL DEFAULT 0,
        lastReuseCost REAL NOT NULL DEFAULT 0,
        reuseCount INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        startedAt INTEGER NOT NULL DEFAULT 0,
        windowStart INTEGER NOT NULL DEFAULT 0,
        endsAt INTEGER NOT NULL DEFAULT 0,
        firstCodeAt INTEGER,
        code TEXT NOT NULL DEFAULT '',
        sms TEXT NOT NULL DEFAULT '',
        seenCodes TEXT NOT NULL DEFAULT '[]',
        canRefund INTEGER NOT NULL DEFAULT 0,
        canReuse INTEGER NOT NULL DEFAULT 0,
        refundRefused INTEGER NOT NULL DEFAULT 0,
        swapOffer TEXT NOT NULL DEFAULT 'none',
        messageId TEXT,
        version INTEGER NOT NULL DEFAULT 0,
        shownVersion INTEGER NOT NULL DEFAULT 0,
        repost INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS orders_by_state ON orders (state);
      CREATE INDEX IF NOT EXISTS orders_by_service ON orders (serviceId, createdAt);

      CREATE TABLE IF NOT EXISTS favourites (serviceId TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close(): void {
    this.#db.close();
  }

  /** Returns null if this click has already created an order. */
  createOrder(order: NewOrder, now = Date.now()): Order | null {
    const { changes, lastInsertRowid } = this.#db.prepare(`
      INSERT INTO orders (key, click, buyerId, buyerName, serviceId, serviceName, price, swapPrice, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (click) DO NOTHING
    `).run(
      order.key, order.click, order.buyerId, order.buyerName, order.serviceId, order.serviceName, order.price, order.price, now,
    );
    return changes ? this.order(Number(lastInsertRowid)) : null;
  }

  order(id: number): Order {
    const order = this.findOrder(id);
    if (!order) throw new Error(`Order ${id} does not exist.`);
    return order;
  }

  findOrder(id: number): Order | null {
    const row = this.#db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    return row ? toOrder(row) : null;
  }

  ordersIn(...states: OrderState[]): Order[] {
    const marks = states.map(() => '?').join();
    return this.#db.prepare(`SELECT * FROM orders WHERE state IN (${marks}) ORDER BY id`).all(...states).map(toOrder);
  }

  hasRemoteOrder(remoteId: string): boolean {
    return this.#db.prepare('SELECT 1 FROM orders WHERE remoteId = ?').get(remoteId) !== undefined;
  }

  /**
   * Changes an order only while it is still in one of the `from` states, and returns whether it was.
   * This is what makes a second press of the same button harmless.
   * `show` updates the channel message, either in place or as a new post.
   */
  changeOrder(id: number, from: readonly OrderState[], patch: Partial<Order>, show?: 'edit' | 'repost'): boolean {
    const assignments = Object.keys(patch).map((column) => `${column} = ?`);
    if (show) assignments.push('version = version + 1');
    if (show === 'repost') assignments.push('repost = 1');

    const { changes } = this.#db.prepare(`
      UPDATE orders SET ${assignments.join(', ')}
      WHERE id = ? AND state IN (${from.map(() => '?').join()})
    `).run(...Object.values(patch).map(toColumn), id, ...from);
    return changes > 0;
  }

  outdatedOrders(): Order[] {
    return this.#db.prepare('SELECT * FROM orders WHERE version > shownVersion ORDER BY id').all().map(toOrder);
  }

  /** Records what the channel shows. The order may have changed again while it was being posted. */
  markShown(id: number, version: number, messageId: string): void {
    this.#db.prepare(`
      UPDATE orders SET shownVersion = ?, messageId = ?, repost = CASE WHEN version = ? THEN 0 ELSE repost END
      WHERE id = ?
    `).run(version, messageId, version, id);
  }

  favourites(): Favourite[] {
    return this.#db.prepare('SELECT serviceId, name FROM favourites ORDER BY rowid').all() as unknown as Favourite[];
  }

  addFavourite({ serviceId, name }: Favourite): void {
    this.#db.prepare('INSERT INTO favourites (serviceId, name) VALUES (?, ?) ON CONFLICT DO NOTHING').run(serviceId, name);
  }

  removeFavourite(serviceId: string): void {
    this.#db.prepare('DELETE FROM favourites WHERE serviceId = ?').run(serviceId);
  }

  get paused(): boolean {
    return this.#setting('paused') === 'yes';
  }

  set paused(paused: boolean) {
    this.#set('paused', paused ? 'yes' : 'no');
  }

  get lowBalanceWarned(): boolean {
    return this.#setting('lowBalanceWarned') === 'yes';
  }

  set lowBalanceWarned(warned: boolean) {
    this.#set('lowBalanceWarned', warned ? 'yes' : 'no');
  }

  get panelMessageId(): string | null {
    return this.#setting('panelMessageId');
  }

  set panelMessageId(id: string) {
    this.#set('panelMessageId', id);
  }

  /** This calendar month's spending per person, highest first. */
  usage(timeZone: string, now = Date.now()): Usage[] {
    const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
    const dateOf = (time: number) => {
      const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]));
      return { month: `${parts.year}-${parts.month}`, day: parts.day };
    };

    const today = dateOf(now);
    const people = new Map<string, Usage>();
    const recent = this.#db.prepare(`
      SELECT * FROM orders
      WHERE createdAt > ? AND state NOT IN ('buying', 'refunded', 'expired', 'failed', 'unknown')
      ORDER BY id
    `).all(now - 32 * DAY).map(toOrder);

    for (const order of recent) {
      const date = dateOf(order.createdAt);
      if (date.month !== today.month) continue;

      const person = people.get(order.buyerId) ?? { name: '', month: 0, today: 0, codes: 0 };
      const cost = order.price + order.reuseTotal;
      person.name = order.buyerName;
      person.month += cost;
      if (date.day === today.day) person.today += cost;
      person.codes += order.seenCodes.length;
      people.set(order.buyerId, person);
    }
    return [...people.values()].sort((a, b) => b.month - a.month);
  }

  /**
   * How long a website's codes usually take, learned from the last 90 days. The swap offer comes once 95% of codes
   * would have arrived. Orders cancelled before the offer say nothing about the website, so they don't count.
   */
  timing(serviceId: string, now = Date.now()): Timing {
    const orders = this.#db.prepare(`
      SELECT firstCodeAt - startedAt AS codeMs FROM orders
      WHERE serviceId = ? AND createdAt > ?
        AND (firstCodeAt IS NOT NULL OR state = 'expired' OR (state = 'refunded' AND swapOffer != 'none'))
      ORDER BY codeMs
    `).all(serviceId, now - 90 * DAY) as { codeMs: number | null }[];
    const times = orders.map((order) => order.codeMs).filter((ms) => ms !== null);
    if (orders.length < PURCHASES_TO_LEARN_FROM || !times.length) {
      return { typicalMs: null, offerSwapAfterMs: DEFAULT_SWAP_OFFER_MS };
    }

    const percentile = (share: number) => times[Math.ceil(times.length * share) - 1]!;
    return {
      typicalMs: percentile(0.5),
      offerSwapAfterMs: Math.min(Math.max(percentile(0.95), 2 * MINUTE), 10 * MINUTE),
    };
  }

  #setting(name: string): string | null {
    const row = this.#db.prepare('SELECT value FROM settings WHERE name = ?').get(name);
    return row ? String(row.value) : null;
  }

  #set(name: string, value: string): void {
    this.#db.prepare('INSERT INTO settings (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value')
      .run(name, value);
  }
}

function toOrder(row: Row): Order {
  return {
    ...row,
    seenCodes: JSON.parse(String(row.seenCodes)),
    canRefund: row.canRefund === 1,
    canReuse: row.canReuse === 1,
    refundRefused: row.refundRefused === 1,
    repost: row.repost === 1,
  } as unknown as Order;
}

function toColumn(value: Order[keyof Order]): string | number | null {
  if (typeof value === 'boolean') return Number(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  return value;
}
