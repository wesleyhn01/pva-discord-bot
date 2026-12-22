import { randomUUID } from 'node:crypto';
import { money, phoneNumber } from './format.ts';
import { Problem } from './problem.ts';
import { type PvaDeals, PvaError, type RemoteCode, type RemoteOrder, type Service } from './pvadeals.ts';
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

  async refund(id: number, actor: Actor): Promise<void> {
    await this.#refund(this.#ownOrder(id, actor), actor);
  }

  /** Replaces a number with a new one. Buys only if the refund went through. */
  async swap(id: number, actor: Actor): Promise<void> {
    const order = this.#ownOrder(id, actor);
    const { service, balance } = await this.#lookUp(order.serviceId);
    if (exceeds(service.price, order.swapPrice)) {
      this.#store.changeOrder(id, ['waiting'], { swapPrice: service.price }, 'edit');
      this.#hooks.changed();
      throw new Problem('price', { service, balance });
    }
    const balanceAfterRefund = balance + order.price;
    if (exceeds(service.price, balanceAfterRefund)) {
      throw new Problem('funds', { price: service.price, balance: balanceAfterRefund });
    }

    await this.#refund(order, actor);
    try {
      await this.buy({ id: order.buyerId, name: order.buyerName }, order.serviceId, order.swapPrice, `swap-${id}`);
    } catch (error) {
      if (error instanceof Problem) throw new Problem(error.kind, { ...error.details, refunded: true });
      throw error;
    }
  }

  keepWaiting(id: number, actor: Actor): void {
    this.#ownOrder(id, actor);
    if (!this.#store.changeOrder(id, ['waiting'], { swapOffer: 'declined' }, 'edit')) throw new Problem('gone');
    this.#hooks.changed();
  }

  /** What another code on the same number would cost, which is usually nothing. */
  async quoteReuse(id: number, actor: Actor): Promise<{ order: Order; cost: number }> {
    const order = this.#ownOrder(id, actor);
    if (order.state !== 'code') throw new Problem('gone');
    let cost: number;
    try {
      cost = await this.#pva.reusePrice(order.remoteId!);
    } catch (error) {
      throw this.#explain(error);
    }
    if (cost > 0) this.#checkBuyingAllowed();
    return { order, cost };
  }

  async reuse(id: number, actor: Actor, shownCost: number): Promise<void> {
    const { order, cost } = await this.quoteReuse(id, actor);
    if (exceeds(cost, shownCost)) throw new Problem('price', { price: cost });
    if (!this.#store.changeOrder(id, ['code'], { state: 'reusing', lastReuseCost: cost })) throw new Problem('gone');

    try {
      const remote = await this.#pva.reuse(order.remoteId!, randomUUID());
      this.#startReuse(id, remote.endsAt, remote.amount);
    } catch (error) {
      const kind = error instanceof PvaError ? error.kind : null;
      const settled = kind === 'uncertain' && await this.#settleReuse(order);
      if (!settled) {
        const canReuse = order.canReuse && kind !== 'refused';
        this.#store.changeOrder(id, ['reusing'], { state: 'code', lastReuseCost: order.lastReuseCost, canReuse }, 'edit');
        this.#hooks.changed();
        throw this.#explain(error);
      }
    }
    const { lastReuseCost } = this.#store.order(id);
    this.#hooks.log(`🔁 **${actor.name}** reused ${label(order)} · ${lastReuseCost ? money(lastReuseCost) : 'free'}`);
  }

  finish(id: number, actor: Actor): Order {
    const order = this.#ownOrder(id, actor);
    if (!this.#close(order, 'done')) throw new Problem('gone');
    return order;
  }

  setPaused(paused: boolean, actor: Actor): void {
    this.#store.paused = paused;
    this.#hooks.log(paused ? `⏸️ **${actor.name}** paused buying` : `▶️ **${actor.name}** resumed buying`);
  }

  /** Brings an order up to date with what PVADeals says about it. */
  update(id: number, remote: RemoteOrder): void {
    const order = this.#store.order(id);
    if (order.state !== 'waiting' && order.state !== 'code') return;

    const newCodes = remote.codes.filter((code) => !order.seenCodes.includes(code.id));
    if (newCodes.length) return this.#receive(order, remote, newCodes);

    const now = Date.now();
    const endsAt = remote.endsAt || order.endsAt;
    if (order.state === 'waiting' && order.reuseCount) {
      // PVADeals caches answers for a few seconds, so this one may be from before the reuse.
      if (remote.status === 'COMPLETED' && now < order.windowStart + 15 * SECOND) return;
      if (remote.status === 'TIMEOUT' || (remote.status === 'COMPLETED' && now > endsAt)) return this.#endUnusedReuse(order);
    }

    if (order.state === 'waiting' && remote.status === 'FLAGGED') {
      this.#close(order, 'refunded');
      this.#hooks.log(`↩️ ${label(order)} was refunded · ${money(order.price)}`);
      this.#hooks.balanceChanged();
      return;
    }
    if (order.state === 'waiting' && remote.status === 'TIMEOUT') {
      this.#close(order, 'expired');
      this.#hooks.log(`⌛ No code for ${label(order)}, ${money(order.price)} refunded`);
      this.#hooks.balanceChanged();
      return;
    }

    if (order.state === 'code' && now > endsAt) {
      this.#close(order, 'done');
      return;
    }
    if (now > endsAt + 30 * MINUTE) {
      this.#close(order, order.reuseCount ? 'done' : 'expired');
      this.#hooks.alert(`${label(order)} ended 30 minutes ago, but PVADeals still lists it as active. Check on their website that it was refunded.`);
      return;
    }

    const { canRefund, canReuse } = remote;
    const number = remote.number || order.number;
    if (number !== order.number || endsAt !== order.endsAt || canRefund !== order.canRefund || canReuse !== order.canReuse) {
      this.#store.changeOrder(id, ['waiting', 'code'], { number, endsAt, canRefund, canReuse }, 'edit');
      this.#hooks.changed();
    }
    this.#offerSwap({ ...order, canRefund }, now);
  }

  /** Continues whatever was interrupted when the bot last stopped. */
  async resume(): Promise<void> {
    for (const order of this.#store.ordersIn('buying')) {
      if (Date.now() - order.createdAt < MINUTE) this.#enqueue(order).catch(() => {});
      else this.#store.changeOrder(order.id, ['buying'], { state: 'unknown' });
    }
    // If the refund did go through, the next check notices.
    for (const { id } of this.#store.ordersIn('refunding')) this.#store.changeOrder(id, ['refunding'], { state: 'waiting' });
    for (const order of this.#store.ordersIn('reusing')) {
      if (!await this.#settleReuse(order)) this.#store.changeOrder(order.id, ['reusing'], { state: 'code' }, 'edit');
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

  #receive(order: Order, remote: RemoteOrder, newCodes: RemoteCode[]): void {
    const now = Date.now();
    const latest = newCodes[0]!;
    const arrivedAt = Math.min(latest.createdAt || now, now);
    this.#store.changeOrder(order.id, ['waiting', 'code'], {
      state: 'code',
      code: latest.pin || findCode(latest.message),
      sms: latest.message,
      seenCodes: [...order.seenCodes, ...newCodes.map((code) => code.id)],
      firstCodeAt: order.firstCodeAt ?? Math.max(arrivedAt, order.startedAt),
      endsAt: remote.endsAt || order.endsAt,
      canRefund: false,
      canReuse: remote.canReuse,
    }, 'repost');
    this.#hooks.changed();
  }

  #offerSwap(order: Order, now: number): void {
    if (order.state !== 'waiting' || order.swapOffer !== 'none' || order.reuseCount) return;
    if (now < order.startedAt + this.#store.timing(order.serviceId, now).offerSwapAfterMs) return;
    // Without a refund there is nothing to decide, so the buyer isn't pinged.
    this.#store.changeOrder(
      order.id, ['waiting'], { swapOffer: 'open', refundRefused: !order.canRefund }, order.canRefund ? 'repost' : 'edit',
    );
    this.#hooks.changed();
  }

  async #refund(order: Order, actor: Actor): Promise<void> {
    // A reused number already delivered a code, so it can't be refunded.
    if (order.reuseCount || !this.#store.changeOrder(order.id, ['waiting'], { state: 'refunding' })) throw new Problem('gone');

    let remote: RemoteOrder;
    try {
      // A code may have arrived since the last check.
      remote = await this.#pva.order(order.remoteId!);
      if (!remote.codes.length) await this.#refundRemote(remote);
    } catch (error) {
      const problem = this.#explainRefund(error);
      if (problem.kind === 'refused') {
        this.#store.changeOrder(order.id, ['refunding'], { state: 'waiting', refundRefused: true }, 'edit');
        this.#hooks.changed();
      } else {
        this.#store.changeOrder(order.id, ['refunding'], { state: 'waiting' });
      }
      throw problem;
    }

    if (remote.codes.length) {
      this.#store.changeOrder(order.id, ['refunding'], { state: 'waiting' });
      this.update(order.id, remote);
      throw new Problem('arrived');
    }

    this.#close(order, 'refunded');
    const owner = actor.id === order.buyerId ? '' : ` for ${order.buyerName}`;
    this.#hooks.log(`↩️ **${actor.name}** refunded ${label(order)}${owner} · ${money(order.price)}`);
    this.#hooks.balanceChanged();
  }

  async #refundRemote(remote: RemoteOrder): Promise<void> {
    if (remote.status === 'FLAGGED' || remote.status === 'TIMEOUT') return; // already refunded
    if (remote.status === 'RESERVED' && !remote.canRefund) throw new PvaError('refused', 'Early refund not allowed.');
    await this.#pva.refund(remote.id);
  }

  #explainRefund(error: unknown): Problem {
    const problem = this.#explain(error);
    const known = problem instanceof Problem && (problem.kind === 'refused' || problem.kind === 'blocked');
    return known ? problem : new Problem('refundUnconfirmed');
  }

  #startReuse(id: number, endsAt: number, cost: number): void {
    const now = Date.now();
    const order = this.#store.order(id);
    this.#store.changeOrder(id, ['reusing'], {
      state: 'waiting',
      code: '',
      sms: '',
      windowStart: now,
      endsAt: endsAt || now + 5 * MINUTE,
      reuseCount: order.reuseCount + 1,
      reuseTotal: order.reuseTotal + cost,
      lastReuseCost: cost,
      canRefund: false,
      canReuse: false,
    }, 'edit');
    this.#hooks.changed();
    if (cost) this.#hooks.balanceChanged();
  }

  /** Finds out whether an unconfirmed reuse went through. */
  async #settleReuse({ id, remoteId }: Order): Promise<boolean> {
    const remote = await this.#pva.order(remoteId!).catch(() => null);
    if (remote?.status !== 'RESERVED') return false;
    this.#startReuse(id, remote.endsAt, this.#store.order(id).lastReuseCost);
    return true;
  }

  /** PVADeals returns the fee when a reuse gets no code. */
  #endUnusedReuse(order: Order): void {
    this.#store.changeOrder(order.id, ['waiting'], { reuseTotal: order.reuseTotal - order.lastReuseCost });
    this.#close(order, 'done');
    if (order.lastReuseCost) this.#hooks.balanceChanged();
  }

  /** Ends an order and forgets its code. Returns false if it had already ended. */
  #close(order: Order, state: 'done' | 'refunded' | 'expired'): boolean {
    const closed = this.#store.changeOrder(order.id, ['waiting', 'refunding', 'code'], { state, code: '', sms: '' }, 'edit');
    if (closed) this.#hooks.changed();
    return closed;
  }

  #ownOrder(id: number, actor: Actor): Order {
    const order = this.#store.findOrder(id);
    if (!order) throw new Problem('gone');
    if (order.buyerId !== actor.id && !actor.isAdmin) throw new Problem('notYours', { buyer: order.buyerName });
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

/** PVADeals usually picks out the code itself. This covers the messages where it doesn't. */
export function findCode(message: string): string {
  const spaced = message.match(/(?<![\d.])\d{3}[- ]\d{3}(?!\d)/)?.[0];
  if (spaced) return spaced.replace(/\D/g, '');
  return message.match(/\b(?:[A-Z]{1,3}-)?\d{4,8}\b/)?.[0] ?? '';
}
