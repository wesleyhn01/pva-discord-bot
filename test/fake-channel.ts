import type { BoardChannel } from '../src/board.ts';
import type { Screen } from '../src/screens.ts';

interface Message {
  id: string;
  text: string;
  ping?: string;
}

/** A Discord channel in memory. */
export class FakeChannel implements BoardChannel {
  /** Oldest first. */
  messages: Message[] = [];
  sentCount = 0;
  offline = false;
  onMessage: (id: string) => void = () => {};

  get last(): Message {
    return this.messages.at(-1)!;
  }

  find(pattern: RegExp): Message[] {
    return this.messages.filter((message) => pattern.test(message.text));
  }

  async send(screen: Screen, { ping }: { ping?: string } = {}): Promise<string> {
    if (this.offline) throw new Error('Discord is down');
    const id = `m${++this.sentCount}`;
    this.messages.push({ id, text: JSON.stringify(screen), ping });
    this.onMessage(id);
    return id;
  }

  async edit(id: string, screen: Screen): Promise<boolean> {
    const message = this.messages.find((m) => m.id === id);
    if (message) message.text = JSON.stringify(screen);
    return message !== undefined;
  }

  async remove(id: string): Promise<void> {
    this.messages = this.messages.filter((message) => message.id !== id);
  }
}
