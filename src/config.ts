export interface Config {
  discordToken: string;
  apiKey: string;
  apiUrl: string;
  serverId: string;
  numbersChannelId: string;
  logChannelId: string;
  buyerRoleId: string;
  adminRoleId: string;
  timeZone: string;
  lowBalance: number;
  dataDir: string;
}

/** Throws a single error listing every problem. It names settings but never repeats their values. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const optional = (name: string, fallback: string) => env[name]?.trim() || fallback;

  const required = (name: string) => {
    const value = optional(name, '');
    if (!value) problems.push(`${name} is missing.`);
    return value;
  };

  const discordId = (name: string) => {
    const value = required(name);
    if (value && !/^\d{15,22}$/.test(value)) problems.push(`${name} should be a Discord ID, which is a long number.`);
    return value;
  };

  const config: Config = {
    discordToken: required('DISCORD_TOKEN'),
    apiKey: required('PVADEALS_API_KEY'),
    apiUrl: optional('PVADEALS_URL', 'https://prod-v3.pvadeals.com').replace(/\/+$/, ''),
    serverId: discordId('DISCORD_SERVER_ID'),
    numbersChannelId: discordId('NUMBERS_CHANNEL_ID'),
    logChannelId: discordId('LOG_CHANNEL_ID'),
    buyerRoleId: discordId('BUYER_ROLE_ID'),
    adminRoleId: discordId('ADMIN_ROLE_ID'),
    timeZone: optional('TIME_ZONE', 'UTC'),
    lowBalance: Number(optional('LOW_BALANCE', '10')),
    dataDir: optional('DATA_DIR', './data'),
  };

  if (!isSecureUrl(config.apiUrl)) problems.push('PVADEALS_URL must use https.');
  if (!isTimeZone(config.timeZone)) problems.push('TIME_ZONE should look like America/New_York.');
  if (!Number.isFinite(config.lowBalance) || config.lowBalance < 0) {
    problems.push('LOW_BALANCE should be a number, such as 10.');
  }

  if (problems.length) throw new Error(`Settings need fixing:\n- ${problems.join('\n- ')}`);
  return config;
}

/** The API key is sent with every request, so plain http is only accepted on this machine. */
function isSecureUrl(url: string): boolean {
  return url.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url);
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}
