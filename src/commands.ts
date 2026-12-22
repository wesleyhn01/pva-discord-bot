import { type APIApplicationCommandBasicOption, ApplicationCommandOptionType, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';

const website: APIApplicationCommandBasicOption = {
  type: ApplicationCommandOptionType.String,
  name: 'website',
  description: 'Start typing its name',
  required: true,
  autocomplete: true,
};

export const commands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  {
    name: 'favourite',
    description: 'Choose which websites are on the panel (admins)',
    options: [
      { type: ApplicationCommandOptionType.Subcommand, name: 'add', description: 'Add a website to the panel', options: [website] },
      { type: ApplicationCommandOptionType.Subcommand, name: 'remove', description: 'Remove a website from the panel', options: [website] },
    ],
  },
  { name: 'usage', description: 'See who spent what this month (admins)' },
  { name: 'pause', description: 'Stop all buying (admins)' },
  { name: 'resume', description: 'Allow buying again (admins)' },
  { name: 'panel', description: 'Post the buy panel again (admins)' },
];
