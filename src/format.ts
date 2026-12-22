export const money = (amount: number) => `$${amount.toFixed(2)}`;

/** Drops +1, because most websites ask for the number without it. */
export const phoneNumber = (number: string) => number.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '$1 $2 $3');

export function duration(ms: number): string {
  if (ms < 55_000) return `${Math.max(5, Math.round(ms / 5_000) * 5)} sec`;
  return `${Math.round(ms / 60_000)} min`;
}

/** Stops outside text from being read as formatting or mentions. */
export const escapeMarkdown = (text: string) => text.replace(/[\\*_~`|<>#[\]@]/g, '\\$&').replace(/\s+/g, ' ').trim();
