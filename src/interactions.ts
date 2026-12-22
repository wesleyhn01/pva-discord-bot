import {
  type AutocompleteInteraction, type ButtonInteraction, type ChatInputCommandInteraction, type Interaction, MessageFlags,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { Board } from './board.ts';
import type { Catalogue } from './catalogue.ts';
import type { Config } from './config.ts';
import { escapeMarkdown } from './format.ts';
import type { Icons } from './icons.ts';
import type { Actor, Orders } from './orders.ts';
import { Problem } from './problem.ts';
import * as screens from './screens.ts';
import type { Store } from './store.ts';

const MAX_FAVOURITES = 9;
const MAX_SUGGESTIONS = 25;
/** Purchases faster than this skip the "Buying" screen. */
const SHOW_BUYING_AFTER_MS = 700;

type AccessConfig = Pick<Config, 'serverId' | 'buyerRoleId' | 'adminRoleId' | 'timeZone'>;

const message = (screen: screens.Screen) => ({
  components: screen, flags: MessageFlags.IsComponentsV2 as const, allowedMentions: { parse: [] },
});
const privateMessage = (screen: screens.Screen) => ({
  ...message(screen), flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
});

const isPrivate = (interaction: ButtonInteraction) => interaction.message.flags.has(MessageFlags.Ephemeral);

/** Handles button presses, the search form and commands. The rules about numbers and money are in Orders. */
export class Interactions {
  readonly #config: AccessConfig;
  readonly #orders: Orders;
  readonly #store: Store;
  readonly #catalogue: Catalogue;
  readonly #board: Board;
  readonly #icons: Icons;

  constructor(config: AccessConfig, orders: Orders, store: Store, catalogue: Catalogue, board: Board, icons: Icons) {
    this.#config = config;
    this.#orders = orders;
    this.#store = store;
    this.#catalogue = catalogue;
    this.#board = board;
    this.#icons = icons;
  }

  async handle(interaction: Interaction): Promise<void> {
    if (interaction.guildId !== this.#config.serverId) return;
    const actor = this.#actor(interaction);

    if (interaction.isAutocomplete()) return this.#suggest(interaction, actor);
    if (!interaction.isButton() && !interaction.isModalSubmit() && !interaction.isChatInputCommand()) return;

    if (!actor) {
      await interaction.reply(privateMessage(screens.notice('🔒 You need the bot role', 'Ask an admin for access.', 'red')));
      return;
    }
    try {
      if (interaction.isButton()) await this.#press(interaction, actor);
      else if (interaction.isModalSubmit()) await this.#search(interaction);
      else await this.#command(interaction, actor);
    } catch (error) {
      await this.#explain(interaction, error);
    }
  }

  /** Returns null for people without either role. */
  #actor({ member, user }: Interaction): Actor | null {
    if (!member) return null;
    const { roles } = member;
    const hasRole = (id: string) => (Array.isArray(roles) ? roles.includes(id) : roles.cache.has(id));
    const isAdmin = hasRole(this.#config.adminRoleId);
    if (!isAdmin && !hasRole(this.#config.buyerRoleId)) return null;

    const displayName = 'displayName' in member ? member.displayName : user.username;
    // Names are written to the log, where markup would be rendered.
    const name = displayName.replace(/[\\*_~`|<>@#[\]]/g, '').trim().slice(0, 40) || 'Someone';
    return { id: user.id, name, isAdmin };
  }

  async #press(interaction: ButtonInteraction, actor: Actor): Promise<void> {
    const [action, target = '', shownPrice] = interaction.customId.split(':');
    const orderId = Number(target);

    // The only button that can't be acknowledged first, because a form has to be the first response.
    if (action === 'search') return void await interaction.showModal(screens.searchForm);
    if (action === 'pick' && !isPrivate(interaction)) await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    else await interaction.deferUpdate();

    switch (action) {
      case 'close':
        await interaction.deleteReply();
        return;
      case 'pick': {
        const { service, balance } = await this.#orders.quote(target);
        await interaction.editReply(message(screens.confirmPurchase(service, balance, this.#icons)));
        return;
      }
      case 'buy':
        return this.#buy(interaction, actor, target, Number(shownPrice));
      case 'refund':
        await this.#orders.refund(orderId, actor);
        break;
      case 'swap':
        await this.#orders.swap(orderId, actor);
        break;
      case 'keep':
        this.#orders.keepWaiting(orderId, actor);
        break;
      case 'done': {
        const order = this.#orders.finish(orderId, actor);
        if (!this.#store.paused) await interaction.followUp(privateMessage(screens.buyAnother(order, this.#icons)));
        break;
      }
      case 'reuse': {
        const { order, cost } = await this.#orders.quoteReuse(orderId, actor);
        await interaction.followUp(privateMessage(screens.confirmReuse(order, cost, this.#icons)));
        return;
      }
      case 'confirm-reuse':
        await this.#orders.reuse(orderId, actor, Number(shownPrice));
        await interaction.deleteReply();
        break;
    }
    await this.#board.syncOrders();
  }

  async #buy(interaction: ButtonInteraction, actor: Actor, serviceId: string, shownPrice: number): Promise<void> {
    const click = `${interaction.message.id}:${interaction.customId}`;
    let finished = false;
    const purchase = this.#orders.buy(actor, serviceId, shownPrice, click).finally(() => {
      finished = true;
    });

    try {
      await Promise.race([purchase, new Promise((resolve) => setTimeout(resolve, SHOW_BUYING_AFTER_MS))]);
      if (!finished) await interaction.editReply(message(screens.buying())).catch(() => {});
      await purchase;
    } catch (error) {
      // The first press is still being handled, and will update this message.
      if (error instanceof Problem && error.kind === 'repeat') return;
      if (error instanceof Problem && error.kind === 'price') {
        const { service, balance } = error.details;
        await interaction.editReply(message(screens.confirmPurchase(service!, balance!, this.#icons, true)));
        return;
      }
      throw error;
    }
    await this.#board.syncOrders();
    await interaction.deleteReply();
  }

  async #search(interaction: ModalSubmitInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!this.#catalogue.services.length) {
      await this.#catalogue.refresh().catch(() => {
        throw new Problem('unreachable');
      });
    }
    const query = interaction.fields.getTextInputValue('name');
    await interaction.editReply(message(screens.searchResults(query, this.#catalogue.search(query), this.#icons)));
  }

  async #command(interaction: ChatInputCommandInteraction, actor: Actor): Promise<void> {
    if (!actor.isAdmin) {
      await interaction.reply(privateMessage(screens.notice('🔒 Admins only', 'Ask an admin to do this.', 'red')));
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    await interaction.editReply(message(await this.#runCommand(interaction, actor)));
    await this.#board.refreshPanel();
  }

  async #runCommand({ commandName, options }: ChatInputCommandInteraction, actor: Actor): Promise<screens.Screen> {
    switch (commandName) {
      case 'favourite': {
        const website = options.getString('website', true);
        return options.getSubcommand() === 'add' ? this.#addFavourite(website) : this.#removeFavourite(website);
      }
      case 'usage':
        return screens.usageReport(this.#store.usage(this.#config.timeZone), this.#icons);
      case 'pause':
        this.#orders.setPaused(true, actor);
        return screens.notice('⏸️ Buying is paused', 'Active numbers still get their codes. Use /resume to allow buying again.', 'amber');
      case 'resume':
        this.#orders.setPaused(false, actor);
        return screens.notice('▶️ Buying is on again', 'The panel is back to normal.');
      case 'panel':
        await this.#board.repostPanel();
        return screens.notice('📌 Panel posted', 'It’s at the bottom of the numbers channel.');
      default:
        throw new Error(`Unknown command: ${commandName}`);
    }
  }

  /** `website` is an ID if a suggestion was chosen, and otherwise whatever was typed. */
  #addFavourite(website: string): screens.Screen {
    const service = this.#catalogue.find(website) ?? this.#catalogue.services.find((s) => sameName(s.name, website));
    if (!service) return screens.notice('⭐ Website not found', 'Choose one of the suggestions.', 'amber');

    const favourites = this.#store.favourites();
    if (favourites.some((favourite) => favourite.serviceId === service.id)) {
      return screens.notice('⭐ Already on the panel', 'Nothing was changed.', 'amber');
    }
    if (favourites.length >= MAX_FAVOURITES) {
      return screens.notice('⭐ The panel is full', `It holds ${MAX_FAVOURITES} websites. Remove one first with /favourite remove.`, 'amber');
    }
    this.#store.addFavourite({ serviceId: service.id, name: service.name });
    return screens.notice(`⭐ ${escapeMarkdown(service.name)} added`, 'It’s on the panel now.');
  }

  #removeFavourite(website: string): screens.Screen {
    const favourite = this.#store.favourites().find((f) => f.serviceId === website || sameName(f.name, website));
    if (!favourite) return screens.notice('⭐ Not on the panel', 'Choose one of the suggestions.', 'amber');
    this.#store.removeFavourite(favourite.serviceId);
    return screens.notice(`⭐ ${escapeMarkdown(favourite.name)} removed`, 'People can still find it with Search.');
  }

  async #suggest(interaction: AutocompleteInteraction, actor: Actor | null): Promise<void> {
    if (!actor?.isAdmin) return interaction.respond([]);
    const typed = interaction.options.getFocused();
    const choices = interaction.options.getSubcommand() === 'add'
      ? this.#catalogue.search(typed).map(({ id, name }) => ({ name, value: id }))
      : this.#store.favourites()
        .filter(({ name }) => name.toLowerCase().includes(typed.toLowerCase()))
        .map(({ serviceId, name }) => ({ name, value: serviceId }));
    await interaction.respond(choices.slice(0, MAX_SUGGESTIONS).map(({ name, value }) => ({ name: name.slice(0, 100), value })));
  }

  async #explain(interaction: ButtonInteraction | ModalSubmitInteraction | ChatInputCommandInteraction, error: unknown): Promise<void> {
    let screen: screens.Screen;
    if (error instanceof Problem) {
      screen = screens.problemNotice(error);
    } else {
      console.error('Handling an interaction failed:', error);
      screen = screens.notice('⚠️ Something went wrong', 'Check the channel before you try again.', 'red');
    }

    // Editing the reply to a button on an order would replace the order's own message.
    const onOrder = interaction.isButton() && !isPrivate(interaction) && !interaction.customId.startsWith('pick:');
    if (!interaction.deferred && !interaction.replied) await interaction.reply(privateMessage(screen));
    else if (onOrder) await interaction.followUp(privateMessage(screen));
    else await interaction.editReply(message(screen));
    await this.#board.syncOrders();
  }
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
