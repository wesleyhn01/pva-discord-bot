import type { Service } from './pvadeals.ts';

export type ProblemKind =
  | 'notYours' // someone else's number
  | 'gone' // the number has moved on since the button was shown
  | 'paused' // an admin paused buying
  | 'cooldown' // too many failed purchases
  | 'price' // costs more than the person agreed to
  | 'funds' // balance too low
  | 'stock' // no number available
  | 'service' // website not sold
  | 'refused' // PVADeals doesn't allow it
  | 'unreachable' // PVADeals isn't answering, and nothing was changed
  | 'uncertain' // PVADeals hasn't confirmed the order either way
  | 'notBought' // an unconfirmed order turned out not to exist
  | 'arrived' // a code came in just before the refund
  | 'refundUnconfirmed' // PVADeals didn't confirm the refund
  | 'blocked' // PVADeals rejected the key or account
  | 'repeat'; // this button press was already handled

interface Details {
  buyer?: string;
  service?: Service;
  price?: number;
  balance?: number;
  seconds?: number;
  /** The old number was refunded, but its replacement couldn't be bought. */
  refunded?: boolean;
}

/** Something the person who pressed the button needs to know. */
export class Problem extends Error {
  readonly kind: ProblemKind;
  readonly details: Details;

  constructor(kind: ProblemKind, details: Details = {}) {
    super(kind);
    this.name = 'Problem';
    this.kind = kind;
    this.details = details;
  }
}
