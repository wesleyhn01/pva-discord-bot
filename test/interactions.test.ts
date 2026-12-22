import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { type Interaction, MessageFlags } from 'discord.js';
import { FakePvaDeals } from '../scripts/fake-pvadeals.ts';
import { Board } from '../src/board.ts';
import { Catalogue } from '../src/catalogue.ts';
import { Checker } from '../src/checker.ts';
import { Icons } from '../src/icons.ts';
import { Interactions } from '../src/interactions.ts';
import { Orders } from '../src/orders.ts';
import { PvaDeals } from '../src/pvadeals.ts';
import type { Screen } from '../src/screens.ts';
import { Store } from '../src/store.ts';
import { FakeChannel } from './fake-channel.ts';

const roles = { sam: ['buyer'], alex: ['buyer'], jordan: ['admin'], guest: [] };
type Person = keyof typeof roles;

let fake: FakePvaDeals;
let store: Store;
let channel: FakeChannel;
let board: Board;
let checker: Checker;
let interactions: Interactions;
let lastMessageId = 0;

beforeEach(async () => {
  fake = new FakePvaDeals();
  const pva = new PvaDeals({ url: await fake.start(), apiKey: 'key', timeoutMs: 500, sleep: async () => {} });
  store = new Store(':memory:');
  const catalogue = new Catalogue(pva, store, 10, () => {});
  await catalogue.refresh();
  channel = new FakeChannel();
  board = new Board(channel, store, catalogue, new Icons());
  const hooks = { changed: () => void board.syncOrders(), balanceChanged() {}, log() {}, alert() {} };
  const orders = new Orders(pva, store, hooks, 0);
  checker = new Checker(pva, store, orders);
  const config = { serverId: 'server', buyerRoleId: 'buyer', adminRoleId: 'admin', timeZone: 'UTC' };
  interactions = new Interactions(config, orders, store, catalogue, board, new Icons());
  await board.refreshPanel();
});
afterEach(async () => {
  board.stop();
  store.close();
  await fake.stop();
});

/** Sends a stand-in for a Discord interaction, and returns what the person saw. */
async function interact(person: Person, type: 'button' | 'form' | 'command' | 'autocomplete', fields: object) {
  const seen: string[] = [];
  const show = async ({ components }: { components: Screen }) => void seen.push(JSON.stringify(components));
  const interaction = {
    guildId: 'server',
    user: { id: person, username: person },
    member: { roles: roles[person], displayName: person },
    deferred: false,
    replied: false,
    isButton: () => type === 'button',
    isModalSubmit: () => type === 'form',
    isChatInputCommand: () => type === 'command',
    isAutocomplete: () => type === 'autocomplete',
    async deferReply() { this.deferred = true; },
    async deferUpdate() { this.deferred = true; },
    async deleteReply() { seen.push('deleted'); },
    async showModal() { seen.push('form'); },
    async respond(choices: object[]) { seen.push(JSON.stringify(choices)); },
    reply: show,
    editReply: show,
    followUp: show,
    ...fields,
  };
  await interactions.handle(interaction as unknown as Interaction);
  return seen;
}

function press(person: Person, customId: string, { messageId = `private-${++lastMessageId}`, onPrivate = false } = {}) {
  const flags = { has: (flag: number) => onPrivate && flag === MessageFlags.Ephemeral };
  return interact(person, 'button', { customId, message: { id: messageId, flags } });
}

const buy = (person: Person = 'sam', messageId?: string) => press(person, 'buy:svc-airbnb:0.09', { messageId, onPrivate: true });

function command(person: Person, commandName: string, subcommand = '', website = '') {
  return interact(person, 'command', { commandName, options: { getSubcommand: () => subcommand, getString: () => website } });
}

test('goes from the panel to a code to buying another', async () => {
  const [confirm] = await press('sam', 'pick:svc-airbnb');
  assert.match(confirm!, /buy:svc-airbnb:0\.09/);
  assert.equal(fake.orders.length, 0, 'choosing a website does not buy anything');

  assert.deepEqual(await buy(), ['deleted']);
  assert.match(channel.last.text, /Waiting for your code/);

  fake.deliverCode(fake.orders[0]!._id, '2200');
  await checker.run();
  await board.syncOrders();
  assert.match(channel.last.text, /2200/);

  const [another] = await press('sam', 'done:1');
  assert.match(another!, /Buy another.*pick:svc-airbnb/);
  assert.equal(channel.find(/2200/).length, 0);
});

test('buys once and shows no error when Buy is pressed twice', async () => {
  const seen = await Promise.all([buy('sam', 'same'), buy('sam', 'same')]);
  assert.equal(fake.orders.length, 1);
  assert.deepEqual(seen.flat(), ['deleted']);
});

test('asks again when the price has changed', async () => {
  fake.services[0]!.STRprice = 0.25;
  const [confirm] = await buy();
  assert.match(confirm!, /price has changed.*buy:svc-airbnb:0\.25/);
  assert.equal(fake.orders.length, 0);
});

test('ignores other servers and turns away people without a role', async () => {
  assert.deepEqual(await interact('sam', 'button', { guildId: 'other' }), []);
  assert.match((await press('guest', 'pick:svc-airbnb'))[0]!, /need the bot role/);
});

test('protects a number from everyone but its buyer and admins', async () => {
  await buy('sam');
  for (const customId of ['refund:1', 'swap:1', 'keep:1', 'done:1', 'reuse:1', 'confirm-reuse:1:0']) {
    assert.match((await press('alex', customId))[0]!, /This is sam’s number/, customId);
  }
  assert.equal(store.order(1).state, 'waiting');
  await press('jordan', 'refund:1');
  assert.equal(store.order(1).state, 'refunded');
});

test('reuses a number after confirming the price', async () => {
  await buy();
  fake.deliverCode(fake.orders[0]!._id, '2200');
  await checker.run();
  assert.match((await press('sam', 'reuse:1'))[0]!, /Reuse for free.*confirm-reuse:1:0/);
  assert.equal(store.order(1).state, 'code');
  assert.deepEqual(await press('sam', 'confirm-reuse:1:0', { onPrivate: true }), ['deleted']);
  assert.equal(store.order(1).state, 'waiting');
});

test('finds websites by part of their name', async () => {
  assert.deepEqual(await press('sam', 'search'), ['form']);
  const [results] = await interact('sam', 'form', { fields: { getTextInputValue: () => 'WEB' } });
  assert.match(results!, /pick:svc-b.*pick:svc-c/);
});

test('lets admins choose the favourites', async () => {
  assert.match((await command('sam', 'favourite', 'add', 'svc-airbnb'))[0]!, /Admins only/);
  await command('jordan', 'favourite', 'add', 'svc-airbnb');
  await command('jordan', 'favourite', 'add', 'website b');
  assert.match(channel.last.text, /Airbnb.*Website B/);
  assert.match((await command('jordan', 'favourite', 'add', 'svc-airbnb'))[0]!, /Already/);
  await command('jordan', 'favourite', 'remove', 'svc-airbnb');
  assert.doesNotMatch(channel.last.text, /Airbnb/);
});

test('suggests websites to admins only', async () => {
  const options = { getFocused: () => 'web', getSubcommand: () => 'add' };
  assert.match((await interact('jordan', 'autocomplete', { options }))[0]!, /svc-b.*svc-c/);
  assert.deepEqual(await interact('sam', 'autocomplete', { options }), ['[]']);
});

test('pauses, resumes and reports usage', async () => {
  await command('jordan', 'pause');
  assert.match(channel.last.text, /Buying is paused/);
  assert.match((await press('sam', 'pick:svc-airbnb'))[0]!, /paused/);
  await command('jordan', 'resume');
  await buy();
  assert.match((await command('jordan', 'usage'))[0]!, /sam · \$0\.09/);
});
