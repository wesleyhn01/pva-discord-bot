import { startBot } from './bot.ts';
import { loadConfig } from './config.ts';

try {
  await startBot(loadConfig(process.env));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
