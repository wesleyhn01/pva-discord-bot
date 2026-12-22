import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { type NewOrder, type Order, Store } from '../src/store.ts';

const MINUTE = 60_000;
const noon = Date.UTC(2025, 5, 15, 12);

let store: Store;
let clicks = 0;

beforeEach(() => {
  store = new Store(':memory:');
});
afterEach(() => store.close());

function create(fields: Partial<NewOrder> = {}, patch: Partial<Order> = {}, now = noon): Order {
  const click = `click-${++clicks}`;
  const order = store.createOrder({
    key: click, click, buyerId: '1', buyerName: 'Sam', serviceId: 'svc', serviceName: 'Website', price: 0.1, ...fields,
  }, now)!;
  store.changeOrder(order.id, ['buying'], { state: 'done', startedAt: now, ...patch });
  return store.order(order.id);
}

test('creates one order per click', () => {
  create({ key: 'a', click: 'same' });
  const again = { key: 'b', click: 'same', buyerId: '1', buyerName: 'Sam', serviceId: 'svc', serviceName: 'Website', price: 0.1 };
  assert.equal(store.createOrder(again), null);
});

test('changes an order only from the expected state', () => {
  const { id } = create({}, { state: 'waiting', seenCodes: ['a'], canRefund: true });
  assert.equal(store.changeOrder(id, ['waiting'], { state: 'refunding' }), true);
  assert.equal(store.changeOrder(id, ['waiting'], { state: 'refunding' }), false);
  const order = store.order(id);
  assert.deepEqual([order.state, order.seenCodes, order.canRefund, order.canReuse], ['refunding', ['a'], true, false]);
});

test('keeps an order outdated if it changed while being shown', () => {
  const { id } = create();
  store.changeOrder(id, ['done'], {}, 'repost');
  const shown = store.order(id);
  store.changeOrder(id, ['done'], {}, 'repost');
  store.markShown(id, shown.version, 'm1');
  assert.deepEqual(store.outdatedOrders().map((o) => [o.messageId, o.repost]), [['m1', true]]);
  store.markShown(id, store.order(id).version, 'm2');
  assert.deepEqual(store.outdatedOrders(), []);
  assert.equal(store.order(id).repost, false);
});

test('adds up usage by calendar month and day in the chosen time zone', () => {
  const july = Date.UTC(2025, 6, 1, 12);
  create({}, { seenCodes: ['a', 'b'], reuseTotal: 0.05 }, july);
  // Still June in New York.
  create({}, {}, Date.UTC(2025, 6, 1, 2));
  create({ buyerId: '2', buyerName: 'Alex', price: 0.5 }, {}, july);
  create({}, { state: 'refunded' }, july);

  const rows = (timeZone: string) =>
    store.usage(timeZone, july).map((u) => [u.name, u.month.toFixed(2), u.today.toFixed(2), u.codes]);
  assert.deepEqual(rows('UTC'), [['Alex', '0.50', '0.50', 0], ['Sam', '0.25', '0.25', 2]]);
  assert.deepEqual(rows('America/New_York'), [['Alex', '0.50', '0.50', 0], ['Sam', '0.15', '0.15', 2]]);
});

test('learns how long codes take after 20 purchases', () => {
  for (let i = 1; i <= 19; i++) create({}, { firstCodeAt: noon + i * 10_000 });
  create({}, { state: 'refunded' });
  assert.deepEqual(store.timing('svc', noon), { typicalMs: null, offerSwapAfterMs: 4 * MINUTE });

  create({}, { firstCodeAt: noon + 200_000 });
  assert.deepEqual(store.timing('svc', noon), { typicalMs: 100_000, offerSwapAfterMs: 190_000 });
});
