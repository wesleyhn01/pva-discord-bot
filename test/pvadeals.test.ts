import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FakePvaDeals } from '../scripts/fake-pvadeals.ts';
import { PvaDeals, type PvaError, type PvaErrorKind } from '../src/pvadeals.ts';

let fake: FakePvaDeals;
let pva: PvaDeals;
let waits: number[];

beforeEach(async () => {
  fake = new FakePvaDeals();
  waits = [];
  pva = new PvaDeals({ url: await fake.start(), apiKey: 'key', timeoutMs: 500, sleep: async (ms) => waits.push(ms) });
});
afterEach(() => fake.stop());

const kind = (expected: PvaErrorKind) => (error: PvaError) => error.kind === expected;

test('lists only US websites that sell 20-minute numbers', async () => {
  assert.deepEqual((await pva.services()).map((s) => s.id), ['svc-airbnb', 'svc-b', 'svc-c']);
});

test('buys one number even when the answer is lost twice', async () => {
  fake.plan({ request: 'POST /purchase', lost: true }, { request: 'POST /purchase', lost: true });
  const order = await pva.purchase('svc-airbnb', 'key-1');
  assert.equal(order.number, '+13130001001');
  assert.equal(fake.orders.length, 1);
  assert.equal(fake.count('POST /purchase'), 3);
});

test('waits as long as asked before repeating a purchase', async () => {
  fake.plan(
    { request: 'POST /purchase', status: 429, retryAfter: 2 },
    { request: 'POST /purchase', status: 409, retryAfter: 3 },
  );
  await pva.purchase('svc-airbnb', 'key-1');
  assert.deepEqual(waits, [2_000, 3_000]);
  assert.equal(fake.orders.length, 1);
});

test('reports an uncertain purchase when PVADeals does not know how it ended', async () => {
  fake.plan({ request: 'POST /purchase', lost: true }, { request: 'POST /purchase', status: 409 });
  await assert.rejects(pva.purchase('svc-airbnb', 'key-1'), kind('uncertain'));
});

test('reports an uncertain purchase when the key stops working before it is confirmed', async () => {
  fake.plan({ request: 'POST /purchase', status: 500 }, { request: 'POST /purchase', status: 401 });
  await assert.rejects(pva.purchase('svc-airbnb', 'key-1'), kind('uncertain'));
});

test('reports an uncertain purchase when there is never an answer', async () => {
  const offline = new PvaDeals({ url: 'http://127.0.0.1:1', apiKey: 'key', repeatForMs: 0 });
  await assert.rejects(offline.purchase('svc-airbnb', 'key-1'), kind('uncertain'));
});

test('says why a purchase failed', async () => {
  fake.services[0]!.STRstock = 0;
  await assert.rejects(pva.purchase('svc-airbnb', 'a'), kind('stock'));
  fake.balance = 0;
  await assert.rejects(pva.purchase('svc-b', 'b'), kind('funds'));
  await assert.rejects(pva.purchase('nope', 'c'), kind('missing'));
  fake.plan({ request: 'POST /purchase', status: 503, body: { code: 'FEATURE_PAUSED' } });
  await assert.rejects(pva.purchase('svc-b', 'd'), kind('paused'));
  fake.plan({ request: 'POST /purchase', status: 401 });
  await assert.rejects(pva.purchase('svc-b', 'e'), kind('blocked'));
});

test('checks on a refund whose answer is lost instead of repeating it', async () => {
  const order = await pva.purchase('svc-airbnb', 'key-1');
  fake.plan({ request: 'POST /flag', lost: true });
  await pva.refund(order.id);
  assert.equal(fake.count('POST /flag'), 1);
  assert.equal((await pva.order(order.id)).status, 'FLAGGED');
});

test('reports a refused refund', async () => {
  fake.allowRefunds = false;
  const order = await pva.purchase('svc-airbnb', 'key-1');
  await assert.rejects(pva.refund(order.id), kind('refused'));
});

test('treats a page that is not from PVADeals as no answer', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>Welcome</html>'));
  await assert.rejects(pva.balance(), kind('unreachable'));
});
