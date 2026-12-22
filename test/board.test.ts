import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { FakePvaDeals } from '../scripts/fake-pvadeals.ts';
import { Board } from '../src/board.ts';
import { Catalogue } from '../src/catalogue.ts';
import { Icons } from '../src/icons.ts';
import { PvaDeals } from '../src/pvadeals.ts';
import { Store } from '../src/store.ts';
import { FakeChannel } from './fake-channel.ts';

const QUIET_MS = 20;

let fake: FakePvaDeals;
let store: Store;
let catalogue: Catalogue;
let channel: FakeChannel;
let board: Board;
let warnings: number[];

beforeEach(async () => {
  fake = new FakePvaDeals();
  warnings = [];
  store = new Store(':memory:');
  catalogue = new Catalogue(new PvaDeals({ url: await fake.start(), apiKey: 'key' }), store, 10, (balance) => warnings.push(balance));
  await catalogue.refresh();
  channel = new FakeChannel();
  board = new Board(channel, store, catalogue, new Icons(), QUIET_MS);
  channel.onMessage = (id) => board.messagePosted(id);
  await board.refreshPanel();
});
afterEach(async () => {
  board.stop();
  store.close();
  await fake.stop();
});

function addWaitingOrder(): number {
  const { id } = store.createOrder({
    key: 'key', click: 'click', buyerId: 'sam', buyerName: 'Sam', serviceId: 'svc-airbnb', serviceName: 'Airbnb', price: 0.09,
  })!;
  const endsAt = Date.now() + 20 * 60_000;
  store.changeOrder(id, ['buying'], { state: 'waiting', number: '+13130001234', endsAt }, 'repost');
  return id;
}

test('replaces the waiting message with one that pings the buyer when a code arrives', async () => {
  const id = addWaitingOrder();
  await board.syncOrders();
  assert.match(channel.last.text, /Waiting for your code/);
  assert.equal(channel.last.ping, undefined);

  store.changeOrder(id, ['waiting'], { state: 'code', code: '2200' }, 'repost');
  await board.syncOrders();
  assert.match(channel.last.text, /2200/);
  assert.equal(channel.last.ping, 'sam');
  assert.equal(channel.find(/Waiting for your code/).length, 0);
});

test('updates the minutes left in place', async () => {
  addWaitingOrder();
  board.updateCountdowns();
  await board.syncOrders();
  const { id } = channel.last;
  board.updateCountdowns(Date.now() + 60_000);
  assert.equal(store.outdatedOrders().length, 1);
  await board.syncOrders();
  assert.equal(channel.last.id, id);
});

test('shows an order later if Discord was down', async (t) => {
  t.mock.method(console, 'error', () => {});
  addWaitingOrder();
  channel.offline = true;
  await board.syncOrders();
  assert.equal(channel.find(/Waiting/).length, 0);
  channel.offline = false;
  await board.syncOrders();
  assert.equal(channel.find(/Waiting/).length, 1);
});

test('moves the panel back to the bottom once the channel is quiet', async () => {
  addWaitingOrder();
  await board.syncOrders();
  assert.match(channel.last.text, /Waiting/);
  await sleep(QUIET_MS * 3);
  assert.match(channel.last.text, /No favourites/);
  assert.equal(channel.find(/No favourites/).length, 1);

  await sleep(QUIET_MS * 3);
  const { sentCount } = channel;
  await sleep(QUIET_MS * 3);
  assert.equal(channel.sentCount, sentCount, 'moving the panel does not cause another move');
});

test('posts the panel again if someone deleted it', async () => {
  channel.messages = [];
  store.addFavourite({ serviceId: 'svc-airbnb', name: 'Airbnb' });
  await board.refreshPanel();
  assert.match(channel.last.text, /Airbnb.*\$0\.09 · 142 left/);
});

test('search puts names that start with the query first', () => {
  const service = (name: string) => ({ id: name, name, price: 1, stock: 1 });
  catalogue.services = ['My Web', 'Website B', 'Airbnb', 'Webmail'].map(service);
  assert.deepEqual(catalogue.search(' WEB').map((s) => s.name), ['Webmail', 'Website B', 'My Web']);
});

test('warns about a low balance once until it recovers', async () => {
  for (const balance of [9, 8, 20, 7]) {
    fake.balance = balance;
    await catalogue.refreshBalance();
  }
  assert.deepEqual(warnings, [9, 7]);
});
