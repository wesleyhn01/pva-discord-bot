/** The bot's own emoji. Plain characters stand in for any that haven't been uploaded. */
export class Icons {
  readonly #emoji = new Map<string, string>();

  add(name: string, id: string): void {
    this.#emoji.set(name, `<:${name}:${id}>`);
  }

  /** A tile with the first letter or digit of a website's name. */
  tile(websiteName: string): string {
    const character = websiteName.match(/[a-z0-9]/i)?.[0].toLowerCase();
    return this.#emoji.get(`tile_${character}`) ?? '▪️';
  }

  bar(share: number, colour: 'teal' | 'amber' = 'teal'): string {
    const filled = Math.round(Math.min(Math.max(share, 0), 1) * 10);
    const on = this.#emoji.get(`bar_${colour}`) ?? '▰';
    const off = this.#emoji.get('bar_off') ?? '▱';
    return on.repeat(filled) + off.repeat(10 - filled);
  }
}
