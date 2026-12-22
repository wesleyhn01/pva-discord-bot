import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FakePvaDeals } from '../scripts/fake-pvadeals.ts';
import { Orders } from '../src/orders.ts';
import type { Problem, ProblemKind } from '../src/problem.ts';
import { PvaDeals } from '../src/pvadeals.ts';
import { Store } from '../src/store.ts';

const MINUTE = 60_000;
const sam = { id: '1', name: 'Sam', isAdmin: false };
const alex = { id: '2', name: 'Alex', isAdmin: false };
const jordan = { id: '3', name: 'Jordan', isAdmin: true };

let fake: FakePvaDeals;
let pva: PvaDeals;
let store: Store;
let orders: Orders;
let logs: string[];
let alerts: string[];
let clicks = 0;

beforeEach(async () => {
  fake = new FakePvaDeals();
  logs = [];
  alerts = [];
  pva = new PvaDeals({ url: await fake.start(), apiKey: 'key', timeoutMs: 500, sleep: async () => {} });
  store = new Store(':memory:');
  const hooks = {
    changed() {},
    balanceChanged() {},
    log: (text: string) => void logs.push(text),
    alert: (text: string) => void alerts.push(text),
  };
  orders = new Orders(pva, store, hooks, 0);
});
afterEach(async () => {
  store.close();
  await fake.stop();
});

const buy = (buyer = sam, click = `click-${++clicks}`) => orders.buy(buyer, 'svc-airbnb', 0.09, click);
const kind = (expected: ProblemKind) => (error: Problem) => error.kind === expected;

test('buys a number and logs it', async () => {
  const order = await buy();
  assert.deepEqual([order.state, order.number, order.price], ['waiting', '+13130001001', 0.09]);
  assert.deepEqual(logs, ['🛒 **Sam** bought Airbnb · 313 000 1001 · $0.09']);
});

test('buys once when Buy is pressed twice', async () => {
  const [first, second] = await Promise.allSettled([buy(sam, 'same'), buy(sam, 'same')]);
  assert.deepEqual([first.status, second.status].sort(), ['fulfilled', 'rejected']);
  assert.equal(fake.orders.length, 1);
});

test('sends one purchase at a time', async (t) => {
  let running = 0;
  let most = 0;
  const purchase = pva.purchase.bind(pva);
  t.mock.method(pva, 'purchase', async (serviceId: string, key: string) => {
    most = Math.max(most, ++running);
    return purchase(serviceId, key).finally(() => running--);
  });
  await Promise.all([buy(sam), buy(alex), buy(jordan)]);
  assert.equal(most, 1);
  assert.equal(fake.orders.length, 3);
});

test('does not buy when the price has gone up or the balance is too low', async () => {
  fake.services[0]!.STRprice = 0.25;
  await assert.rejects(buy(), kind('price'));
  fake.balance = 0.1;
  await assert.rejects(buy(), kind('funds'));
  assert.equal(fake.count('POST /purchase'), 0);
});

test('finds a purchase that PVADeals never confirmed', async () => {
  fake.plan({ request: 'POST /purchase', lost: true }, { request: 'POST /purchase', status: 409 });
  assert.equal((await buy()).state, 'waiting');
  assert.equal(fake.orders.length, 1);
});

test('says so when an unconfirmed purchase was never made', async () => {
  fake.plan({ request: 'POST /purchase', status: 409 });
  await assert.rejects(buy(), kind('notBought'));
  assert.equal(fake.orders.length, 0);
});

test('keeps looking for an unconfirmed purchase it could not check', async () => {
  fake.plan(
    { request: 'POST /purchase', lost: true },
    { request: 'POST /purchase', status: 409 },
    { request: 'GET /requests', status: 500 },
  );
  await assert.rejects(buy(), kind('uncertain'));
  assert.equal(alerts.length, 1);
  await orders.settleUnknown();
  assert.equal(store.ordersIn('waiting').length, 1);
  assert.equal(fake.orders.length, 1);
});

test('pauses for a while after five failed purchases', async () => {
  fake.services[0]!.STRstock = 0;
  for (let i = 0; i < 5; i++) await assert.rejects(buy(), kind('stock'));
  await assert.rejects(buy(), kind('cooldown'));
  assert.equal(fake.count('POST /purchase'), 5);
});

test('stops buying and alerts admins once when the key is rejected', async () => {
  fake.plan({ request: 'POST /purchase', status: 401 });
  await assert.rejects(buy(), kind('blocked'));
  await assert.rejects(buy(), kind('paused'));
  assert.equal(alerts.length, 1);
});

test('does not buy while paused', async () => {
  orders.setPaused(true, jordan);
  await assert.rejects(buy(), kind('paused'));
  orders.setPaused(false, jordan);
  await buy();
  assert.equal(fake.orders.length, 1);
});

test('finishes interrupted purchases after a restart', async () => {
  const interrupted = { buyerId: '1', buyerName: 'Sam', serviceId: 'svc-b', serviceName: 'Website B', price: 0.2 };
  const recent = store.createOrder({ ...interrupted, key: 'recent', click: 'recent' })!;
  const old = store.createOrder({ ...interrupted, key: 'old', click: 'old' }, Date.now() - 10 * MINUTE)!;
  // The recent purchase had already reached PVADeals.
  await pva.purchase('svc-b', 'recent');

  await orders.resume();
  await buy();
  assert.equal(store.order(recent.id).state, 'waiting');
  assert.equal(store.order(old.id).state, 'failed');
  assert.equal(fake.orders.length, 2);
});
