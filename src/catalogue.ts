import type { PvaDeals, Service } from './pvadeals.ts';
import type { Store } from './store.ts';

/** The websites on sale and the account balance, as of the last refresh. */
export class Catalogue {
  services: Service[] = [];
  balance: number | null = null;
  readonly #pva: PvaDeals;
  readonly #store: Store;
  readonly #lowBalance: number;
  readonly #warn: (balance: number) => void;

  constructor(pva: PvaDeals, store: Store, lowBalance: number, warn: (balance: number) => void) {
    this.#pva = pva;
    this.#store = store;
    this.#lowBalance = lowBalance;
    this.#warn = warn;
  }

  async refresh(): Promise<void> {
    await Promise.all([this.#refreshServices(), this.refreshBalance()]);
  }

  /** Warns once when the balance gets low, and again only after it has recovered. */
  async refreshBalance(): Promise<void> {
    this.balance = await this.#pva.balance();
    const isLow = this.balance < this.#lowBalance;
    if (isLow === this.#store.lowBalanceWarned) return;
    this.#store.lowBalanceWarned = isLow;
    if (isLow) this.#warn(this.balance);
  }

  find(id: string): Service | null {
    return this.services.find((service) => service.id === id) ?? null;
  }

  /** Names that start with the query come first. */
  search(query: string): Service[] {
    const wanted = query.trim().toLowerCase();
    const position = (service: Service) => service.name.toLowerCase().indexOf(wanted);
    return this.services
      .filter((service) => position(service) >= 0)
      .sort((a, b) => Number(position(a) > 0) - Number(position(b) > 0) || a.name.localeCompare(b.name));
  }

  async #refreshServices(): Promise<void> {
    this.services = await this.#pva.services();
  }
}
