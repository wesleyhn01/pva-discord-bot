import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FakePvaDeals } from '../scripts/fake-pvadeals.ts';
import { Checker } from '../src/checker.ts';
import { findCode, Orders } from '../src/orders.ts';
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
let checker: Checker;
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
  checker = new Checker(pva, store, orders);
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

test('finishes interrupted purchases and refunds after a restart', async () => {
  const interrupted = { buyerId: '1', buyerName: 'Sam', serviceId: 'svc-b', serviceName: 'Website B', price: 0.2 };
  const recent = store.createOrder({ ...interrupted, key: 'recent', click: 'recent' })!;
  const old = store.createOrder({ ...interrupted, key: 'old', click: 'old' }, Date.now() - 10 * MINUTE)!;
  const refunding = await buy();
  store.changeOrder(refunding.id, ['waiting'], { state: 'refunding' });
  await pva.refund(refunding.remoteId!);
  // The recent purchase had already reached PVADeals.
  await pva.purchase('svc-b', 'recent');

  await orders.resume();
  await buy();
  assert.equal(store.order(recent.id).state, 'waiting');
  assert.equal(store.order(old.id).state, 'failed');
  assert.equal(fake.orders.length, 3);
  await checker.run();
  assert.equal(store.order(refunding.id).state, 'refunded');
});

test('delivers a code once and keeps it out of the log', async () => {
  const { id, remoteId } = await buy();
  fake.deliverCode(remoteId!, '2200');
  await checker.run();
  const { version } = store.order(id);
  await checker.run(Date.now() + MINUTE);
  const order = store.order(id);
  assert.deepEqual([order.state, order.code, order.repost], ['code', '2200', true]);
  assert.equal(order.version, version);
  assert.doesNotMatch(logs.join(), /2200/);
});

test('delivers a second code to the same number', async () => {
  const { id, remoteId } = await buy();
  fake.deliverCode(remoteId!, '1111');
  await checker.run();
  fake.deliverCode(remoteId!, '2222');
  await checker.run(Date.now() + MINUTE);
  assert.equal(store.order(id).code, '2222');
});

test('forgets the code when a number is finished', async () => {
  const { id, remoteId } = await buy();
  fake.deliverCode(remoteId!, '2200');
  await checker.run();
  assert.throws(() => orders.finish(id, alex), kind('notYours'));
  orders.finish(id, sam);
  const order = store.order(id);
  assert.deepEqual([order.state, order.code, order.sms], ['done', '', '']);
  assert.throws(() => orders.finish(id, sam), kind('gone'));
});

test('reports the refund when a number runs out unused', async () => {
  const { id, remoteId } = await buy();
  fake.expire(remoteId!);
  await checker.run();
  assert.equal(store.order(id).state, 'expired');
  assert.match(logs.at(-1)!, /No code for Airbnb .* \$0\.09 refunded/);
  assert.deepEqual(store.usage('UTC'), []);
});

test('delivers codes while paused', async () => {
  const { id, remoteId } = await buy();
  orders.setPaused(true, jordan);
  fake.deliverCode(remoteId!, '7777');
  await checker.run();
  assert.equal(store.order(id).code, '7777');
});

test('finds 30 codes in 4 rounds without exceeding the request limit', async () => {
  for (let i = 0; i < 30; i++) await buy();
  for (const order of fake.orders) fake.deliverCode(order._id, '1234');
  for (let round = 0; round < 4; round++) await checker.run(Date.now() + round * 5_000);
  assert.equal(store.ordersIn('code').length, 30);
  assert.ok(fake.count('GET /request/') <= 4 * 8);
});

test('stops checking for as long as PVADeals asks', async () => {
  await buy();
  fake.plan({ request: 'GET /request/', status: 429, retryAfter: 30 });
  const now = Date.now();
  await checker.run(now);
  await checker.run(now + 29_000);
  assert.equal(fake.count('GET /request/'), 1);
  await checker.run(now + 31_000);
  assert.equal(fake.count('GET /request/'), 2);
});

test('lets only the buyer or an admin refund a number', async () => {
  const { id } = await buy();
  await assert.rejects(orders.refund(id, alex), kind('notYours'));
  await orders.refund(id, jordan);
  assert.equal(store.order(id).state, 'refunded');
  assert.match(logs.at(-1)!, /\*\*Jordan\*\* refunded .* for Sam/);
});

test('refunds once when pressed twice', async () => {
  const { id } = await buy();
  await Promise.allSettled([orders.refund(id, sam), orders.refund(id, sam)]);
  assert.equal(fake.count('POST /flag'), 1);
  assert.equal(fake.balance.toFixed(2), '42.10');
});

test('shows a code that arrived just before the refund instead', async () => {
  const { id, remoteId } = await buy();
  fake.deliverCode(remoteId!, '4821');
  await assert.rejects(orders.refund(id, sam), kind('arrived'));
  assert.equal(store.order(id).code, '4821');
  assert.equal(fake.count('POST /flag'), 0);
});

test('keeps the number when a refund is not confirmed', async () => {
  const { id } = await buy();
  fake.plan({ request: 'POST /flag', status: 500 });
  await assert.rejects(orders.refund(id, sam), kind('refundUnconfirmed'));
  assert.equal(store.order(id).state, 'waiting');
});

test('offers a swap once, after 4 minutes', async () => {
  const { id } = await buy();
  await checker.run();
  assert.equal(store.order(id).swapOffer, 'none');

  store.changeOrder(id, ['waiting'], { startedAt: Date.now() - 4.1 * MINUTE });
  await checker.run();
  assert.deepEqual([store.order(id).swapOffer, store.order(id).repost], ['open', true]);

  orders.keepWaiting(id, sam);
  await checker.run();
  assert.equal(store.order(id).swapOffer, 'declined');
});

test('swaps a number once when pressed twice', async () => {
  const { id } = await buy();
  await Promise.allSettled([orders.swap(id, sam), orders.swap(id, sam)]);
  assert.equal(store.order(id).state, 'refunded');
  assert.equal(fake.orders.length, 2);
  assert.equal(fake.balance.toFixed(2), '42.01');
});

test('buys no replacement when the refund is refused', async () => {
  fake.allowRefunds = false;
  const { id } = await buy();
  await assert.rejects(orders.swap(id, sam), kind('refused'));
  assert.deepEqual([store.order(id).state, store.order(id).refundRefused], ['waiting', true]);
  assert.equal(fake.orders.length, 1);
});

test('shows a higher swap price before refunding anything', async () => {
  const { id } = await buy();
  fake.services[0]!.STRprice = 0.3;
  await assert.rejects(orders.swap(id, sam), kind('price'));
  assert.deepEqual([store.order(id).state, store.order(id).swapPrice], ['waiting', 0.3]);
  assert.equal(fake.count('POST /flag'), 0);
});

test('says the old number was refunded when its replacement cannot be bought', async () => {
  const { id } = await buy();
  fake.plan({ request: 'POST /purchase', status: 422, body: { message: 'No numbers are currently available' } });
  await assert.rejects(orders.swap(id, sam), (error: Problem) => error.kind === 'stock' && error.details.refunded === true);
  assert.equal(store.order(id).state, 'refunded');
});

async function buyWithCode() {
  const order = await buy();
  fake.deliverCode(order.remoteId!, '1111');
  await checker.run();
  return { id: order.id, remoteId: order.remoteId! };
}

test('reuses a number for a second code', async () => {
  const { id, remoteId } = await buyWithCode();
  await orders.reuse(id, sam, 0);
  assert.deepEqual([store.order(id).state, store.order(id).code], ['waiting', '']);
  await assert.rejects(orders.refund(id, sam), kind('gone'));

  fake.deliverCode(remoteId, '2222');
  await checker.run();
  const order = store.order(id);
  assert.deepEqual([order.state, order.code, order.seenCodes.length], ['code', '2222', 2]);
});

test('asks again when a reuse is no longer free, and takes the fee back if no code comes', async () => {
  const { id, remoteId } = await buyWithCode();
  fake.reuseCost = 0.05;
  await assert.rejects(orders.reuse(id, sam, 0), kind('price'));
  await orders.reuse(id, sam, 0.05);
  assert.equal(store.order(id).reuseTotal, 0.05);
  assert.match(logs.at(-1)!, /reused .* \$0\.05/);

  store.changeOrder(id, ['waiting'], { windowStart: Date.now() - MINUTE });
  fake.expire(remoteId);
  await checker.run();
  assert.deepEqual([store.order(id).state, store.order(id).reuseTotal], ['done', 0]);
});

test('continues a reuse that PVADeals never confirmed', async () => {
  const { id } = await buyWithCode();
  fake.reuseCost = 0.05;
  fake.plan({ request: 'POST /reuse', lost: true }, { request: 'POST /reuse', status: 409 });
  await orders.reuse(id, sam, 0.05);
  assert.deepEqual([store.order(id).state, store.order(id).reuseTotal], ['waiting', 0.05]);
});

test('keeps the code when a reuse is refused', async () => {
  const { id } = await buyWithCode();
  fake.plan({ request: 'POST /reuse', status: 422 });
  await assert.rejects(orders.reuse(id, sam, 0), kind('refused'));
  assert.deepEqual([store.order(id).state, store.order(id).code, store.order(id).canReuse], ['code', '1111', false]);
});

test('finds codes in messages', () => {
  assert.equal(findCode('G-123456 is your code'), 'G-123456');
  assert.equal(findCode('Your code is 123 456.'), '123456');
  assert.equal(findCode('Use 4821 to sign in'), '4821');
  assert.equal(findCode('Welcome!'), '');
});
