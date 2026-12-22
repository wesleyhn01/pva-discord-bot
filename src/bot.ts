import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { Board } from './board.ts';
import { Catalogue } from './catalogue.ts';
import { Checker } from './checker.ts';
import { commands } from './commands.ts';
import type { Config } from './config.ts';
import { boardChannel, findChannel, loadIcons } from './discord.ts';
import { money } from './format.ts';
import { Icons } from './icons.ts';
import { Interactions } from './interactions.ts';
import { Orders } from './orders.ts';
import { PvaDeals, PvaError } from './pvadeals.ts';
import { notice } from './screens.ts';
import { Store } from './store.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const logFailure = (what: string) => (error: unknown) =>
  console.error(`${what} failed:`, error instanceof PvaError ? error.message : error);

/** Resolves once the bot is up. Rejects, with everything closed, if it can't start. */
export async function startBot(config: Config): Promise<void> {
  const pva = new PvaDeals({ url: config.apiUrl, apiKey: config.apiKey });
  await checkApiKey(pva);

  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });
  client.on(Events.Error, logFailure('The Discord connection'));
  try {
    const ready = new Promise<Client<true>>((resolve) => client.once(Events.ClientReady, resolve));
    await client.login(config.discordToken);
    await run(config, pva, await ready);
  } catch (error) {
    await client.destroy();
    throw error;
  }
}

/** A short outage shouldn't keep the bot from starting, but a wrong key should. */
async function checkApiKey(pva: PvaDeals): Promise<void> {
  try {
    await pva.balance();
  } catch (error) {
    if (error instanceof PvaError && error.kind === 'blocked') throw new Error(`PVADeals rejected the API key: ${error.message}`);
    logFailure('Reading the balance')(error);
  }
}

async function run(config: Config, pva: PvaDeals, client: Client<true>): Promise<void> {
  const numbersChannel = await findChannel(client, config.serverId, config.numbersChannelId, 'NUMBERS_CHANNEL_ID');
  const logChannel = await findChannel(client, config.serverId, config.logChannelId, 'LOG_CHANNEL_ID');
  const { guild } = numbersChannel;
  for (const [setting, id] of [['BUYER_ROLE_ID', config.buyerRoleId], ['ADMIN_ROLE_ID', config.adminRoleId]] as const) {
    if (!await guild.roles.fetch(id).catch(() => null)) throw new Error(`${setting} isn't a role in your server.`);
  }

  const log = (content: string) => {
    logChannel.send({ content, allowedMentions: { parse: [] } }).catch(logFailure('Writing to the log'));
  };
  const alertAdmins = (title: string, body: string) => {
    logChannel.send({
      components: notice(title, `<@&${config.adminRoleId}> ${body}`, 'red'),
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { roles: [config.adminRoleId] },
    }).catch(logFailure('Alerting admins'));
  };

  const store = new Store(config.dataDir);
  const icons = new Icons();
  await loadIcons(client, icons).catch(logFailure('Uploading the icons'));

  const catalogue = new Catalogue(pva, store, config.lowBalance, (balance) =>
    alertAdmins(`💳 Balance is low: ${money(balance)}`, 'top up on the PVADeals website.'));
  await catalogue.refresh().catch(logFailure('Loading the websites'));

  const board = new Board(boardChannel(numbersChannel), store, catalogue, icons);
  const refreshPanel = () => board.refreshPanel().catch(logFailure('Refreshing the panel'));

  let balanceTimer: NodeJS.Timeout | undefined;
  const orders = new Orders(pva, store, {
    changed() {
      void board.syncOrders();
      void refreshPanel();
    },
    balanceChanged() {
      // A swap changes the balance twice in a row, so wait for it to settle.
      clearTimeout(balanceTimer);
      balanceTimer = setTimeout(() => {
        catalogue.refreshBalance().then(refreshPanel, logFailure('Reading the balance'));
      }, SECOND);
    },
    log,
    alert: (text) => alertAdmins('⚠️ Needs a look', text),
  });
  const checker = new Checker(pva, store, orders);
  const interactions = new Interactions(config, orders, store, catalogue, board, icons);

  client.on(Events.MessageCreate, (message) => {
    if (message.channelId === config.numbersChannelId) board.messagePosted(message.id);
  });
  await orders.resume();
  await board.syncOrders();
  if (numbersChannel.lastMessageId === store.panelMessageId) await board.refreshPanel();
  else await board.repostPanel();

  await guild.commands.set(commands);
  client.on(Events.InteractionCreate, (interaction) => {
    interactions.handle(interaction).catch(logFailure('Answering an interaction'));
  });

  const every = (ms: number, what: string, job: () => Promise<unknown>) => setInterval(() => job().catch(logFailure(what)), ms);
  every(5 * SECOND, 'Checking for codes', async () => {
    await checker.run();
    board.updateCountdowns();
    await board.syncOrders();
  });
  every(MINUTE, 'Settling unconfirmed orders', () => orders.settleUnknown());
  every(5 * MINUTE, 'Refreshing the websites', async () => {
    await catalogue.refresh();
    await board.refreshPanel();
  });

  const stop = async () => {
    await client.destroy();
    store.close();
    process.exit();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(`Ready as ${client.user.tag}, with ${catalogue.services.length} US websites.`);
}
