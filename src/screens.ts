import {
  type APIActionRowComponent, type APIButtonComponentWithCustomId, type APIComponentInContainer, type APIMessageTopLevelComponent,
  type APIModalInteractionResponseCallbackData, type APISectionComponent, type APISeparatorComponent, type APITextDisplayComponent,
  ButtonStyle, ComponentType, SeparatorSpacingSize, TextInputStyle,
} from 'discord.js';
import { duration, escapeMarkdown, money, phoneNumber } from './format.ts';
import type { Icons } from './icons.ts';
import type { Problem } from './problem.ts';
import type { Service } from './pvadeals.ts';
import { ACTIVE_STATES, type Order, type Usage } from './store.ts';

export type Screen = APIMessageTopLevelComponent[];

export interface PanelView {
  paused: boolean;
  balance: number | null;
  activeCount: number;
  favourites: { id: string; name: string; service: Service | null; typicalMs: number | null }[];
}

const COLOURS = {
  teal: 0x0f7a75,
  blue: 0x5b6ee0,
  waiting: 0x5ba7a2,
  green: 0x3ba066,
  amber: 0xe0a72e,
  red: 0xd8494f,
};
type Colour = keyof typeof COLOURS;

const MAX_RESULTS = 8;
const MAX_USAGE_ROWS = 15;

const box = (colour: Colour, ...components: APIComponentInContainer[]): Screen =>
  [{ type: ComponentType.Container, accent_color: COLOURS[colour], components }];

const text = (...lines: string[]): APITextDisplayComponent => ({ type: ComponentType.TextDisplay, content: lines.join('\n') });

const divider = (): APISeparatorComponent => ({ type: ComponentType.Separator, divider: true, spacing: SeparatorSpacingSize.Small });

const button = (
  style: APIButtonComponentWithCustomId['style'], label: string, customId: string, { emoji, disabled }: { emoji?: string; disabled?: boolean } = {},
): APIButtonComponentWithCustomId => ({
  type: ComponentType.Button, style, label, custom_id: customId, disabled, emoji: emoji ? { name: emoji } : undefined,
});

const buttons = (...components: APIButtonComponentWithCustomId[]): APIActionRowComponent<APIButtonComponentWithCustomId> =>
  ({ type: ComponentType.ActionRow, components });

const section = (accessory: APIButtonComponentWithCustomId, ...lines: string[]): APISectionComponent =>
  ({ type: ComponentType.Section, components: [text(...lines)], accessory });

const { Primary, Secondary, Success } = ButtonStyle;

export const minutesLeft = (order: Order, now = Date.now()) => Math.max(0, Math.ceil((order.endsAt - now) / 60_000));

export function panel({ paused, balance, activeCount, favourites }: PanelView, icons: Icons): Screen {
  const balanceText = balance === null ? 'Balance unavailable' : `Balance **${money(balance)}**`;
  if (paused) {
    return box('red',
      text('## ⏸️ Buying is paused', 'An admin paused buying. Active numbers still get their codes.'),
      divider(),
      text(`-# ${balanceText}`));
  }

  const rows = favourites.map(({ id, name, service, typicalMs }) => {
    const lines = [
      `${icons.tile(name)} **${escapeMarkdown(name)}**`,
      `-# ${service ? `${money(service.price)} · ${service.stock} left` : 'Not available right now'}`,
    ];
    if (service && typicalMs) lines.push(`-# ⚡ usually ${duration(typicalMs)}`);
    return section(button(Primary, 'Get number', `pick:${id}`, { disabled: !service?.stock }), ...lines);
  });

  return box('teal',
    {
      type: ComponentType.MediaGallery,
      items: [{ media: { url: 'attachment://banner.png' }, description: 'US numbers. Pick a website, get a code.' }],
    },
    ...(rows.length ? rows : [text('-# No favourites yet. Admins can add them with /favourite add.')]),
    divider(),
    section(button(Secondary, 'Search', 'search', { emoji: '🔍' }), '**Another website?**', '-# All US websites'),
    divider(),
    text(`-# ${balanceText} · ${activeCount} active · No code, no charge`));
}

export const searchForm: APIModalInteractionResponseCallbackData = {
  title: 'Find a website',
  custom_id: 'search',
  components: [{
    type: ComponentType.Label,
    label: 'Website name',
    component: {
      type: ComponentType.TextInput, custom_id: 'name', style: TextInputStyle.Short, min_length: 1, max_length: 60, placeholder: 'Such as Airbnb',
    },
  }],
};

export function searchResults(query: string, services: Service[], icons: Icons): Screen {
  if (!services.length) {
    return box('blue', text(`## 🔍 No match for “${escapeMarkdown(query)}”`, 'No US website matches. Check the spelling, then search again.'));
  }
  const rows: APIComponentInContainer[] = services.slice(0, MAX_RESULTS).map((service) => section(
    button(Secondary, 'Choose', `pick:${service.id}`, { disabled: !service.stock }),
    `${icons.tile(service.name)} **${escapeMarkdown(service.name)}**`,
    `-# ${money(service.price)} · ${service.stock} left`,
  ));
  const hidden = services.length - rows.length;
  if (hidden) rows.push(text(`-# ${hidden} more match. Type more of the name to narrow it down.`));
  return box('blue', text('## 🔍 Choose a website'), ...rows);
}

export function confirmPurchase(service: Service, balance: number, icons: Icons, priceChanged = false): Screen {
  const price = money(service.price);
  const intro = [`## Get a number for ${escapeMarkdown(service.name)}?`, `${icons.tile(service.name)} US number, active for 20 minutes`];
  if (priceChanged) intro.push(`⚠️ The price has changed to **${price}**.`);
  return box('blue',
    text(...intro),
    divider(),
    text(`Price: **${price}**`, `Balance after: **${money(balance - service.price)}**`, '-# Refunded automatically if no code arrives.'),
    buttons(button(Success, `Buy for ${price}`, `buy:${service.id}:${service.price}`), button(Secondary, 'Cancel', 'close')));
}

export const buying = (): Screen => box('blue', text('## ⏳ Buying your number', 'This usually takes a few seconds.'));

export function orderMessage(order: Order, icons: Icons, now = Date.now()): Screen {
  if (!ACTIVE_STATES.includes(order.state)) return finishedOrder(order);
  if (order.state === 'code' || order.state === 'reusing') return receivedCode(order, icons, now);
  if (order.refundRefused) return refundRefused(order, icons, now);
  if (order.swapOffer === 'open') return swapOffer(order, icons, now);
  return waitingForCode(order, icons, now);
}

/** A single line, without the code. */
function finishedOrder(order: Order): Screen {
  const details = `${escapeMarkdown(order.buyerName)} · ${escapeMarkdown(order.serviceName)} · ${phoneNumber(order.number)}`;
  switch (order.state) {
    case 'refunded':
      return [text(`-# ↩️ **Refunded** · ${details}`)];
    case 'expired':
      return [text(`-# ⌛ **No code, refunded** · ${details}`)];
    default:
      return [text(`-# ✅ **Done** · ${details} · ${money(order.price + order.reuseTotal)}`)];
  }
}

function waitingForCode(order: Order, icons: Icons, now: number): Screen {
  return box('waiting',
    text('## ⏳ Waiting for your code', `-# ${summary(order, icons)}`),
    divider(),
    text(`**1. Enter this number on ${escapeMarkdown(order.serviceName)}**`, numberHeading(order), '-# United States, +1'),
    text('**2. Wait here**', 'You’ll be pinged when the code arrives.'),
    divider(),
    text(countdown(order, icons, now, 'teal')),
    ...(order.reuseCount ? [] : [buttons(cancelButton(order))]));
}

function swapOffer(order: Order, icons: Icons, now: number): Screen {
  return box('amber',
    text('## ⚠️ No code yet', `-# ${summary(order, icons)}`),
    divider(),
    text(numberHeading(order), 'Swap it for a new number? This one is refunded first.', countdown(order, icons, now, 'amber')),
    buttons(
      button(Primary, `Swap for ${money(order.swapPrice)}`, `swap:${order.id}`, { emoji: '🔄' }),
      button(Secondary, 'Keep waiting', `keep:${order.id}`),
      cancelButton(order),
    ));
}

function refundRefused(order: Order, icons: Icons, now: number): Screen {
  return box('amber',
    text('## ⚠️ Can’t refund this one yet', `-# ${summary(order, icons)}`),
    divider(),
    text(
      numberHeading(order),
      `It’s still active, so a code can still arrive. If none does, the ${money(order.price)} comes back by itself.`,
      countdown(order, icons, now, 'amber'),
    ));
}

function receivedCode(order: Order, icons: Icons, now: number): Screen {
  const site = escapeMarkdown(order.serviceName);
  const heading = order.code
    ? [`# \`${order.code.replaceAll('`', '')}\``, `### ✅ Your ${site} code`]
    : [`## ✅ Message from ${site}`];
  const actions = [button(Success, 'Done', `done:${order.id}`)];
  if (order.canReuse) actions.push(button(Secondary, 'Get another code', `reuse:${order.id}`, { emoji: '🔁' }));
  return box('green',
    text(...heading, `-# “${escapeMarkdown(order.sms.slice(0, 600))}”`),
    divider(),
    text(`-# ${summary(order, icons)}`, `-# ${phoneNumber(order.number)}`, countdown(order, icons, now, 'teal')),
    buttons(...actions));
}

function summary(order: Order, icons: Icons): string {
  const reuseCost = order.lastReuseCost ? money(order.lastReuseCost) : 'free';
  const paid = order.reuseCount ? `reused, ${reuseCost}` : money(order.price);
  return `<@${order.buyerId}> · ${icons.tile(order.serviceName)} ${escapeMarkdown(order.serviceName)} · ${paid}`;
}

const numberHeading = (order: Order) => `## \`${phoneNumber(order.number) || 'Being prepared'}\``;

const cancelButton = (order: Order) => button(Secondary, 'Cancel and refund', `refund:${order.id}`);

function countdown(order: Order, icons: Icons, now: number, colour: 'teal' | 'amber'): string {
  const minutes = minutesLeft(order, now);
  const share = (order.endsAt - now) / Math.max(order.endsAt - order.windowStart, 1);
  const bar = icons.bar(share, colour);
  if (!minutes) return `${bar} **Finishing**`;
  // Discord shows the end time in each reader's own time zone.
  const endTime = `<t:${Math.floor(order.endsAt / 1000)}:t>`;
  return `${bar} **${minutes === 1 ? 'Under 1' : minutes} min left** · ends ${endTime}`;
}

export function confirmReuse(order: Order, cost: number, icons: Icons): Screen {
  return box('blue',
    text('## 🔁 Get another code?', `Uses the same number for ${icons.tile(order.serviceName)} ${escapeMarkdown(order.serviceName)}.`),
    divider(),
    text(`Number: **${phoneNumber(order.number)}**`, `Price right now: **${cost ? money(cost) : 'Free'}**`),
    buttons(
      button(Success, cost ? `Reuse for ${money(cost)}` : 'Reuse for free', `confirm-reuse:${order.id}:${cost}`),
      button(Secondary, 'Cancel', 'close'),
    ));
}

export function buyAnother(order: Order, icons: Icons): Screen {
  return box('green',
    text('## ✅ All done', `Need another ${icons.tile(order.serviceName)} ${escapeMarkdown(order.serviceName)} number?`),
    buttons(button(Primary, 'Buy another', `pick:${order.serviceId}`), button(Secondary, 'No thanks', 'close')));
}

export function usageReport(usage: Usage[], icons: Icons): Screen {
  const heading = '## 📊 Spending this month';
  if (!usage.length) return box('blue', text(heading, 'Nobody has bought anything yet this month.'));

  const codes = (count: number) => `${count} code${count === 1 ? '' : 's'}`;
  const sum = (key: 'month' | 'codes') => usage.reduce((total, person) => total + person[key], 0);
  const highest = usage[0]!.month || 1;

  const lines = usage.slice(0, MAX_USAGE_ROWS).flatMap(({ name, month, today, codes: count }, index) => {
    const bar = index < 5 ? `${icons.bar(month / highest)} ` : '';
    return [`**${escapeMarkdown(name)} · ${money(month)}**`, `-# ${bar}${codes(count)} · ${money(today)} today`];
  });
  const hidden = usage.length - MAX_USAGE_ROWS;
  if (hidden > 0) lines.push(`-# And ${hidden} more.`);
  return box('blue', text(heading, `-# **${money(sum('month'))}** total · ${codes(sum('codes'))}`), divider(), text(...lines));
}

export const notice = (title: string, body: string, colour: Colour = 'green'): Screen => box(colour, text(`## ${title}`, body));

export function problemNotice({ kind, details }: Problem): Screen {
  const { price, balance, refunded } = details;
  const charge = refunded ? 'Your old number was refunded, and nothing new was bought.' : 'You weren’t charged.';
  switch (kind) {
    case 'notYours': {
      const buyer = escapeMarkdown(details.buyer ?? 'someone else');
      return notice(`🔒 This is ${buyer}’s number`, `Only ${buyer} or an admin can change it.`, 'red');
    }
    case 'paused':
      return notice('⏸️ Buying is paused', charge, 'red');
    case 'cooldown':
      return notice('⏳ Too many failed purchases', `${charge} Try again in ${details.seconds} seconds.`, 'amber');
    case 'price': {
      const newPrice = money(details.service?.price ?? price ?? 0);
      return notice('💲 The price went up', `It’s now ${newPrice}. ${refunded ? charge : 'Nothing was changed. Press the button again if that’s OK.'}`, 'amber');
    }
    case 'funds': {
      const shortfall = price === undefined || balance === undefined ? '' : `This costs ${money(price)} and the balance is ${money(balance)}. `;
      return notice('💳 Balance too low', `${shortfall}${charge} Ask an admin to top up.`, 'red');
    }
    case 'stock':
      return notice('📭 Out of stock', `${charge} Try again in a few minutes.`, 'amber');
    case 'service':
      return notice('📭 Not available', `PVADeals isn’t selling US numbers for this website right now. ${charge}`, 'amber');
    case 'unreachable':
      return notice('📡 PVADeals isn’t available', `${charge} Try again in a minute.`, 'amber');
    case 'uncertain':
      return notice('⏳ Still checking your order', 'Don’t buy again yet. PVADeals hasn’t confirmed it. If it went through, it will appear in the channel.', 'amber');
    case 'notBought':
      return notice('↩️ Your order didn’t go through', `${charge} You can try again now.`, 'amber');
    case 'refused':
      return notice('⚠️ PVADeals said no', 'It doesn’t allow this for the number right now. Nothing was changed.', 'amber');
    case 'refundUnconfirmed':
      return notice('📡 Couldn’t confirm the refund', 'No new number was bought. Try again in a minute.', 'amber');
    case 'arrived':
      return notice('✅ A code just arrived', 'So the number wasn’t refunded. Your code is in the channel.');
    case 'blocked':
      return notice('🔒 PVADeals isn’t accepting the bot', `${charge} Admins have been told.`, 'red');
    case 'gone':
    case 'repeat':
      return notice('⌛ This has already changed', 'Check the latest message in the channel.', 'amber');
  }
}
