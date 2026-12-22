import type { Orders } from './orders.ts';
import { type PvaDeals, PvaError } from './pvadeals.ts';
import type { Order, Store } from './store.ts';

/** PVADeals allows 120 single-order requests a minute. Eight every 5 seconds makes 96. */
const ORDERS_PER_ROUND = 8;
const SECOND_CODE_CHECK_MS = 30_000;

/** Looks for new codes and finished numbers. Meant to run every 5 seconds. */
export class Checker {
  readonly #pva: PvaDeals;
  readonly #store: Store;
  readonly #orders: Orders;
  #running = false;
  #waitUntil = 0;
  #checkedAt = new Map<number, number>();

  constructor(pva: PvaDeals, store: Store, orders: Orders) {
    this.#pva = pva;
    this.#store = store;
    this.#orders = orders;
  }

  async run(now = Date.now()): Promise<void> {
    if (this.#running || now < this.#waitUntil) return;
    this.#running = true;
    try {
      const orders = await this.#pick(now);
      await Promise.all(orders.map((order) => this.#check(order, now)));
    } catch (error) {
      if (!(error instanceof PvaError)) throw error;
      this.#waitUntil = now + (error.kind === 'blocked' ? 60_000 : error.retryAfterMs);
    } finally {
      this.#running = false;
    }
  }

  async #pick(now: number): Promise<Order[]> {
    const active = this.#store.ordersIn('waiting', 'code');
    this.#checkedAt = new Map(active.map(({ id }) => [id, this.#checkedAt.get(id) ?? 0]));
    const checkedAt = (order: Order) => this.#checkedAt.get(order.id)!;

    const due = active
      .filter((order) => order.state === 'waiting' || now > order.endsAt || now - checkedAt(order) >= SECOND_CODE_CHECK_MS)
      .sort((a, b) => checkedAt(a) - checkedAt(b));
    if (due.length <= ORDERS_PER_ROUND) return due;

    // The list has no codes, but one request shows which numbers changed. The rest take turns, in case it lags behind.
    const finished = new Set(
      (await this.#pva.recentOrders())
        .filter((remote) => remote.status !== 'RESERVED' && remote.status !== 'PENDING')
        .map((remote) => remote.id),
    );
    const changed = (order: Order) => order.state === 'waiting' && finished.has(order.remoteId!);
    return due.sort((a, b) => Number(changed(b)) - Number(changed(a))).slice(0, ORDERS_PER_ROUND);
  }

  async #check(order: Order, now: number): Promise<void> {
    this.#checkedAt.set(order.id, now);
    try {
      this.#orders.update(order.id, await this.#pva.order(order.remoteId!));
    } catch (error) {
      if (!(error instanceof PvaError)) console.error(`Checking order ${order.id} failed:`, error);
      else if (error.kind === 'limited' || error.kind === 'blocked') throw error;
    }
  }
}
