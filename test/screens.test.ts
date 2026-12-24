import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Icons } from '../src/icons.ts';
import { Problem, type ProblemKind } from '../src/problem.ts';
import * as screens from '../src/screens.ts';
import type { Order } from '../src/store.ts';

const snowflake = '1234567890123456789';
const now = Date.now();
const longName = 'A very long website name / with _odd_ *characters* and more';
const service = { id: '697139f7fe5460ddc2f27214', name: longName, price: 0.09, stock: 142 };

const icons = new Icons();
for (const character of 'abcdefghijklmnopqrstuvwxyz0123456789') icons.add(`tile_${character}`, snowflake);
for (const name of ['bar_teal', 'bar_amber', 'bar_off']) icons.add(name, snowflake);

const order = (fields: Partial<Order> = {}): Order => ({
  id: 1, key: 'key', click: 'click', buyerId: snowflake, buyerName: 'Sam', serviceId: service.id, serviceName: 'Airbnb',
  state: 'waiting', remoteId: 'remote', number: '+13130001234', price: 0.09, swapPrice: 0.09, reuseTotal: 0, lastReuseCost: 0,
  reuseCount: 0, createdAt: now, startedAt: now, windowStart: now, endsAt: now + 20 * 60_000, firstCodeAt: null, code: '', sms: '',
  seenCodes: [], canRefund: true, canReuse: true, refundRefused: false, swapOffer: 'none', messageId: null, version: 1,
  shownVersion: 0, repost: true, ...fields,
});

const flatten = (components: any[]): any[] =>
  components.flatMap((c) => [c, ...flatten(c.components ?? []), ...(c.accessory ? [c.accessory] : [])]);
const words = (screen: screens.Screen) => flatten(screen).map((c) => c.content ?? c.label ?? '').join('\n');
const show = (fields: Partial<Order>) => words(screens.orderMessage(order(fields), icons, now));

const problems: Record<ProblemKind, true> = {
  notYours: true, gone: true, paused: true, cooldown: true, price: true, funds: true, stock: true, service: true, refused: true,
  unreachable: true, uncertain: true, notBought: true, arrived: true, refundUnconfirmed: true, blocked: true, repeat: true,
};

test('every screen fits Discord’s limits', () => {
  const favourites = Array.from({ length: 9 }, (_, i) => ({ id: `${service.id}${i}`, name: longName, service, typicalMs: 40_000 }));
  const services = Array.from({ length: 30 }, (_, i) => ({ ...service, id: `${service.id}${i}` }));
  const usage = Array.from({ length: 40 }, () => ({ name: longName, month: 5, today: 1, codes: 9 }));
  const all: Record<string, screens.Screen> = {
    panel: screens.panel({ paused: false, balance: 42.1, activeCount: 3, favourites }, icons),
    pausedPanel: screens.panel({ paused: true, balance: null, activeCount: 0, favourites }, icons),
    searchResults: screens.searchResults('a', services, icons),
    noResults: screens.searchResults('*'.repeat(60), [], icons),
    confirmPurchase: screens.confirmPurchase(service, 42.1, icons, true),
    buying: screens.buying(),
    waiting: screens.orderMessage(order(), icons),
    code: screens.orderMessage(order({ state: 'code', code: '2200', sms: '*'.repeat(5_000) }), icons),
    swapOffer: screens.orderMessage(order({ swapOffer: 'open' }), icons),
    refundRefused: screens.orderMessage(order({ refundRefused: true }), icons),
    done: screens.orderMessage(order({ state: 'done' }), icons),
    confirmReuse: screens.confirmReuse(order(), 0.05, icons),
    buyAnother: screens.buyAnother(order(), icons),
    usageReport: screens.usageReport(usage, icons),
  };
  for (const kind of Object.keys(problems) as ProblemKind[]) all[kind] = screens.problemNotice(new Problem(kind, { service }));

  for (const [name, screen] of Object.entries(all)) {
    const components = flatten(screen);
    const ids = components.flatMap((c) => c.custom_id ?? []);
    assert.ok(components.length <= 40, `${name} has ${components.length} components`);
    assert.ok(words(screen).length <= 4_000, `${name} has ${words(screen).length} characters`);
    assert.equal(new Set(ids).size, ids.length, `${name} repeats a button ID`);
    assert.ok(ids.every((id) => id.length <= 100), `${name} has a button ID that is too long`);
  }
});

test('the waiting message says what to do with the number', () => {
  const shown = show({});
  assert.match(shown, /Enter this number on Airbnb/);
  assert.match(shown, /`313 000 1234`/);
  assert.match(shown, /20 min left/);
});

test('every active message shows a bar with the time left', () => {
  const plain = new Icons();
  const active: Partial<Order>[] = [{}, { swapOffer: 'open' }, { refundRefused: true }, { state: 'code', code: '2200' }];
  const at = (fields: Partial<Order>, minutes: number) => words(screens.orderMessage(order(fields), plain, now + minutes * 60_000));
  for (const fields of active) {
    assert.match(at(fields, 0), /▰{10} \*\*20 min left\*\* · ends <t:\d+:t>/);
    assert.match(at(fields, 10), /▰{5}▱{5} \*\*10 min left/);
    assert.match(at(fields, 19.5), /▱{10} \*\*Under 1 min left/);
    assert.match(at(fields, 21), /▱{10} \*\*Finishing/);
  }
});

test('the code comes first', () => {
  assert.match(show({ state: 'code', code: '2200', sms: 'x' }).trimStart(), /^# `2200`/);
});

test('a finished number is one line without the code', () => {
  const screen = screens.orderMessage(order({ state: 'done', code: '2200', sms: 'code 2200', reuseTotal: 0.05 }), icons);
  assert.equal(screen.length, 1);
  assert.match(words(screen), /\$0\.14/);
  assert.doesNotMatch(words(screen), /2200/);
});

test('only offers what is possible', () => {
  assert.match(show({ swapOffer: 'open' }), /Swap for/);
  assert.doesNotMatch(show({ swapOffer: 'open', refundRefused: true }), /Swap for/);
  assert.doesNotMatch(show({ state: 'code', canReuse: false }), /Get another code/);
  assert.doesNotMatch(show({ reuseCount: 1 }), /Cancel and refund/);
});

test('messages cannot add formatting or mentions', () => {
  assert.doesNotMatch(show({ state: 'code', sms: '@everyone **x**' }), /(?<!\\)@everyone|(?<!\\)\*\*x/);
});

test('a failed swap says that the refund went through', () => {
  assert.match(words(screens.problemNotice(new Problem('stock', { refunded: true }))), /old number was refunded/);
});
