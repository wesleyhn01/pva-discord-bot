import { randomUUID } from 'node:crypto';
import { money, phoneNumber } from './format.ts';
import { Problem } from './problem.ts';
import { type PvaDeals, PvaError, type RemoteOrder, type Service } from './pvadeals.ts';
import type { Order, Store } from './store.ts';

export interface Actor {
  id: string;
  name: string;
  isAdmin: boolean;
}

export interface OrderHooks {
  /** What the channel shows is out of date. */
  changed(): void;
  balanceChanged(): void;
  log(text: string): void;
  alert(text: string): void;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MAX_FAILURES_PER_MINUTE = 5;

/** Prices are fractions of a dollar, so ignore rounding noise. */
const exceeds = (a: number, b: number) => a > b + 1e-6;

const label = (order: Order) => `${order.serviceName} · ${phoneNumber(order.number)}`;

export class Orders {
  readonly #pva: PvaDeals;
  readonly #store: Store;
  readonly #hooks: OrderHooks;
  readonly #settleDelayMs: number;
  #lastPurchase: Promise<unknown> = Promise.resolve();
  #failures: number[] = [];

  constructor(pva: PvaDeals, store: Store, hooks: OrderHooks, settleDelayMs = 10 * SECOND) {
    this.#pva = pva;
    this.#store = store;
    this.#hooks = hooks;
    this.#settleDelayMs = settleDelayMs;
  }

  /** The current price and stock, provided the balance covers it. */
  async quote(serviceId: string): Promise<{ service: Service; balance: number }> {
    const quote = await this.#lookUp(serviceId);
    if (exceeds(quote.service.price, quote.balance)) {
      throw new Problem('funds', { price: quote.service.price, balance: quote.balance });
    }
    return quote;
  }

  /** `click` identifies the button press, so that pressing twice buys once. */
  async buy(buyer: Pick<Actor, 'id' | 'name'>, serviceId: string, shownPrice: number, click: string): Promise<Order> {
    const { service, balance } = await this.quote(serviceId);
    if (exceeds(service.price, shownPrice)) throw new Problem('price', { service, balance });

    const order = this.#store.createOrder({
      key: randomUUID(),
      click,
      buyerId: buyer.id,
      buyerName: buyer.name,
      serviceId,
      serviceName: service.name,
      price: service.price,
    });
    if (!order) throw new Problem('repeat');
    return this.#enqueue(order);
  }

  setPaused(paused: boolean, actor: Actor): void {
    this.#store.paused = paused;
    this.#hooks.log(paused ? `⏸️ **${actor.name}** paused buying` : `▶️ **${actor.name}** resumed buying`);
  }

  /** Continues whatever was interrupted when the bot last stopped. */
  async resume(): Promise<void> {
    for (const order of this.#store.ordersIn('buying')) {
      if (Date.now() - order.createdAt < MINUTE) this.#enqueue(order).catch(() => {});
      else this.#store.changeOrder(order.id, ['buying'], { state: 'unknown' });
    }
    await this.settleUnknown();
  }

  /** Looks again for orders that PVADeals never confirmed. */
  async settleUnknown(): Promise<void> {
    for (const order of this.#store.ordersIn('unknown')) await this.#settle(order);
  }

  /** PVADeals handles one purchase at a time per account. */
  #enqueue(order: Order): Promise<Order> {
    const purchase = this.#lastPurchase.then(() => this.#purchase(order));
    this.#lastPurchase = purchase.catch(() => {});
    return purchase;
  }

  async #purchase(order: Order): Promise<Order> {
    if (this.#store.paused) {
      this.#store.changeOrder(order.id, ['buying'], { state: 'failed' });
      throw new Problem('paused');
    }

    let remote: RemoteOrder;
    try {
      remote = await this.#pva.purchase(order.serviceId, order.key);
    } catch (error) {
      if (error instanceof PvaError && error.kind === 'uncertain') return this.#findPurchase(order);
      this.#store.changeOrder(order.id, ['buying'], { state: 'failed' });
      this.#failures.push(Date.now());
      throw this.#explain(error);
    }
    return this.#adopt(order, remote);
  }

  /** Gives an unconfirmed purchase time to show up in the list of recent orders. */
  async #findPurchase(order: Order): Promise<Order> {
    await new Promise((resolve) => setTimeout(resolve, this.#settleDelayMs));
    this.#store.changeOrder(order.id, ['buying'], { state: 'unknown' });

    const settled = await this.#settle(order);
    if (settled.state === 'failed') throw new Problem('notBought');
    if (settled.state === 'unknown') {
      this.#hooks.alert(`PVADeals didn’t confirm ${order.buyerName}’s ${order.serviceName} order. The bot will keep checking every minute.`);
      throw new Problem('uncertain');
    }
    return settled;
  }

  /** Matches an unknown order to a recent one, or marks it as not bought. If neither is certain, it stays unknown. */
  async #settle(order: Order): Promise<Order> {
    const recent = await this.#pva.recentOrders().catch(() => null);
    const matches = recent?.filter((remote) =>
      remote.serviceId === order.serviceId
      && remote.createdAt >= order.createdAt - 5 * SECOND
      && remote.createdAt <= order.createdAt + 5 * MINUTE
      && !this.#store.hasRemoteOrder(remote.id));

    if (matches?.length === 1) return this.#adopt(order, matches[0]!);
    if (matches?.length === 0) this.#store.changeOrder(order.id, ['unknown'], { state: 'failed' });
    return this.#store.order(order.id);
  }

  /** Links an order to the number PVADeals sold for it. */
  #adopt({ id }: Order, remote: RemoteOrder): Order {
    const now = Date.now();
    const adopted = this.#store.changeOrder(id, ['buying', 'unknown'], {
      state: 'waiting',
      remoteId: remote.id,
      number: remote.number,
      price: remote.amount,
      swapPrice: remote.amount,
      startedAt: now,
      windowStart: now,
      endsAt: remote.endsAt || now + 20 * MINUTE,
      canRefund: remote.canRefund,
      canReuse: remote.canReuse,
    }, 'repost');

    const order = this.#store.order(id);
    if (adopted) {
      this.#hooks.log(`🛒 **${order.buyerName}** bought ${label(order)} · ${money(order.price)}`);
      this.#hooks.changed();
      this.#hooks.balanceChanged();
    }
    return order;
  }

  async #lookUp(serviceId: string): Promise<{ service: Service; balance: number }> {
    this.#checkBuyingAllowed();
    let service: Service;
    let balance: number;
    try {
      [service, balance] = await Promise.all([this.#pva.service(serviceId), this.#pva.balance()]);
    } catch (error) {
      throw this.#explain(error);
    }
    if (service.price <= 0) throw new Problem('service');
    return { service, balance };
  }

  /** PVADeals locks the account after 15 failed purchases, so stop well before that. */
  #checkBuyingAllowed(): void {
    if (this.#store.paused) throw new Problem('paused');
    const now = Date.now();
    this.#failures = this.#failures.filter((time) => time > now - MINUTE);
    const oldest = this.#failures.at(-MAX_FAILURES_PER_MINUTE);
    if (oldest) throw new Problem('cooldown', { seconds: Math.ceil((oldest + MINUTE - now) / SECOND) });
  }

  /** Turns a PVADeals error into something to tell the person. A rejected key also stops all buying. */
  #explain(error: unknown): unknown {
    if (!(error instanceof PvaError)) return error;
    switch (error.kind) {
      case 'stock':
      case 'funds':
      case 'refused':
      case 'uncertain':
        return new Problem(error.kind);
      case 'missing':
        return new Problem('service');
      case 'blocked':
        if (!this.#store.paused) {
          this.#store.paused = true;
          this.#hooks.alert('PVADeals rejected the API key or blocked the account, so buying is paused. Check the account, then use /resume.');
          this.#hooks.changed();
        }
        return new Problem('blocked');
      default:
        return new Problem('unreachable');
    }
  }
}
