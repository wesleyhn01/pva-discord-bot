import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { type Client, DiscordAPIError, MessageFlags, PermissionFlagsBits, RESTJSONErrorCodes, type TextChannel } from 'discord.js';
import type { BoardChannel } from './board.ts';
import type { Icons } from './icons.ts';

const asset = (path: string) => fileURLToPath(new URL(`../assets/${path}`, import.meta.url));

const REQUIRED_PERMISSIONS = {
  'View Channel': PermissionFlagsBits.ViewChannel,
  'Send Messages': PermissionFlagsBits.SendMessages,
  'Attach Files': PermissionFlagsBits.AttachFiles,
  'Read Message History': PermissionFlagsBits.ReadMessageHistory,
};

/** `setting` is the name to blame if the channel can't be used. */
export async function findChannel(client: Client<true>, serverId: string, channelId: string, setting: string): Promise<TextChannel> {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased() || channel.isDMBased() || channel.isThread() || channel.guildId !== serverId) {
    throw new Error(`${setting} isn't a text channel in your server that the bot can see.`);
  }
  const permissions = channel.permissionsFor(client.user);
  const missing = Object.entries(REQUIRED_PERMISSIONS).filter(([, flag]) => !permissions?.has(flag)).map(([name]) => name);
  if (missing.length) throw new Error(`The bot needs these permissions in #${channel.name}: ${missing.join(', ')}.`);
  return channel as TextChannel;
}

export function boardChannel(channel: TextChannel): BoardChannel {
  const isGone = (error: unknown) => error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage;
  const files = (banner = false) => (banner ? [{ attachment: asset('banner.png'), name: 'banner.png' }] : []);

  return {
    async send(screen, { ping, nonce, banner } = {}) {
      const message = await channel.send({
        components: screen,
        flags: MessageFlags.IsComponentsV2,
        files: files(banner),
        allowedMentions: { users: ping ? [ping] : [] },
        nonce,
        enforceNonce: nonce !== undefined,
      });
      return message.id;
    },

    async edit(id, screen, { banner } = {}) {
      try {
        await channel.messages.edit(id, {
          components: screen,
          flags: MessageFlags.IsComponentsV2,
          files: files(banner),
          attachments: [],
          allowedMentions: { parse: [] },
        });
        return true;
      } catch (error) {
        if (isGone(error)) return false;
        throw error;
      }
    },

    async remove(id) {
      await channel.messages.delete(id).catch((error) => {
        if (!isGone(error)) console.error('Removing an old message failed:', error);
      });
    },
  };
}

/** Discord keeps the uploaded emoji, so this only uploads the ones it doesn't have yet. */
export async function loadIcons(client: Client<true>, icons: Icons): Promise<void> {
  const { emojis } = client.application;
  const uploaded = await emojis.fetch();
  for (const file of await readdir(asset('emoji'))) {
    const name = file.replace('.png', '');
    const emoji = uploaded.find((e) => e.name === name) ?? await emojis.create({ attachment: asset(`emoji/${file}`), name });
    icons.add(name, emoji.id);
  }
}
