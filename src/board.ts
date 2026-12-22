import type { Catalogue } from './catalogue.ts';
import type { Icons } from './icons.ts';
import { minutesLeft, orderMessage, panel, type Screen } from './screens.ts';
import { ACTIVE_STATES, type Order, type Store } from './store.ts';

/** What the board needs from a Discord channel. */
export interface BoardChannel {
  /** Returns the new message's ID. Sending again with the same nonce doesn't post twice. */
  send(screen: Screen, options?: { ping?: string; nonce?: string; banner?: boolean }): Promise<string>;
  /** Returns false if the message no longer exists. */
  edit(id: string, screen: Screen, options?: { banner?: boolean }): Promise<boolean>;
  remove(id: string): Promise<void>;
}

/** Keeps the numbers channel matching the database: a message per order, and the panel at the bottom. */
export class Board {
  readonly syncOrders = oneAtATime(() => this.#syncOrders());
  readonly refreshPanel = oneAtATime(() => this.#refreshPanel());
  readonly #channel: BoardChannel;
  readonly #store: Store;
  readonly #catalogue: Catalogue;
  readonly #icons: Icons;
  readonly #quietMs: number;
  #minutesShown = new Map<number, number>();
  #panelShown = '';
  #movePanel = false;
  #latestMessageId = '';
  #quietTimer: NodeJS.Timeout | undefined;

  constructor(channel: BoardChannel, store: Store, catalogue: Catalogue, icons: Icons, quietMs = 5_000) {
    this.#channel = channel;
    this.#store = store;
    this.#catalogue = catalogue;
    this.#icons = icons;
    this.#quietMs = quietMs;
  }

  /** Call for every new message in the channel. The panel moves back down once the channel goes quiet. */
  messagePosted(id: string): void {
    this.#latestMessageId = id;
    clearTimeout(this.#quietTimer);
    this.#quietTimer = setTimeout(() => {
      // Discord can announce the panel before its ID is saved, so only compare them now.
      if (this.#latestMessageId === this.#store.panelMessageId) return;
      this.repostPanel().catch((error) => console.error('Moving the panel failed:', error));
    }, this.#quietMs);
  }

  async repostPanel(): Promise<void> {
    this.#movePanel = true;
    await this.refreshPanel();
  }

  stop(): void {
    clearTimeout(this.#quietTimer);
  }

  /** Marks orders whose minutes left have changed since the last call. */
  updateCountdowns(now = Date.now()): void {
    const minutes = new Map<number, number>();
    for (const order of this.#store.ordersIn('waiting', 'code')) {
      const left = minutesLeft(order, now);
      const shown = this.#minutesShown.get(order.id) ?? left;
      if (left !== shown) this.#store.changeOrder(order.id, ['waiting', 'code'], {}, 'edit');
      minutes.set(order.id, left);
    }
    this.#minutesShown = minutes;
  }

  async #syncOrders(): Promise<void> {
    for (const order of this.#store.outdatedOrders()) {
      // An order that couldn't be shown stays outdated, so the next sync tries again.
      await this.#show(order).catch((error) => console.error(`Showing order ${order.id} failed:`, error));
    }
  }

  async #show(order: Order): Promise<void> {
    const screen = orderMessage(order, this.#icons);
    const active = ACTIVE_STATES.includes(order.state);

    if (order.messageId && !(order.repost && active) && await this.#channel.edit(order.messageId, screen)) {
      this.#store.markShown(order.id, order.version, order.messageId);
      return;
    }

    const needsBuyer = active && (order.state === 'code' || order.swapOffer === 'open');
    const id = await this.#channel.send(screen, {
      ping: needsBuyer ? order.buyerId : undefined,
      nonce: `order-${order.id}-${order.version}`,
    });
    this.#store.markShown(order.id, order.version, id);
    if (order.messageId) await this.#channel.remove(order.messageId);
  }

  async #refreshPanel(): Promise<void> {
    const { paused } = this.#store;
    const screen = panel({
      paused,
      balance: this.#catalogue.balance,
      activeCount: this.#store.ordersIn(...ACTIVE_STATES).length,
      favourites: this.#store.favourites().map(({ serviceId, name }) => ({
        id: serviceId,
        name,
        service: this.#catalogue.find(serviceId),
        typicalMs: this.#store.timing(serviceId).typicalMs,
      })),
    }, this.#icons);

    const contents = JSON.stringify(screen);
    const oldId = this.#store.panelMessageId;
    const move = this.#movePanel;
    if (oldId && !move) {
      if (contents === this.#panelShown) return;
      if (await this.#channel.edit(oldId, screen, { banner: !paused })) {
        this.#panelShown = contents;
        return;
      }
    }

    // Cleared before sending, so that a request made in the meantime isn't lost.
    this.#movePanel = false;
    try {
      this.#store.panelMessageId = await this.#channel.send(screen, { banner: !paused });
    } catch (error) {
      this.#movePanel = move;
      throw error;
    }
    this.#panelShown = contents;
    if (oldId) await this.#channel.remove(oldId);
  }
}

/** Calls made while the job is running share one more run afterwards. */
function oneAtATime(job: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let runAgain = false;

  const run = async () => {
    try {
      do {
        runAgain = false;
        await job();
      } while (runAgain);
    } finally {
      running = null;
    }
  };

  return () => {
    if (running) runAgain = true;
    else running = run();
    return running!;
  };
}
