import { startBot } from '../src/bot.ts';
import { loadConfig } from '../src/config.ts';
import { FakePvaDeals } from './fake-pvadeals.ts';

// Airbnb sends a code after 15 seconds, Website B never does, and Website C also refuses early refunds.
const fake = new FakePvaDeals();
fake.onPurchase = (order) => {
  if (order.serviceId === 'svc-airbnb') {
    const pin = String(Math.floor(1000 + Math.random() * 9000));
    setTimeout(() => {
      if (order.status === 'RESERVED') fake.deliverCode(order._id, pin);
    }, 15_000);
    return;
  }
  if (order.serviceId === 'svc-c') order.allowFlag = false;
  setTimeout(() => fake.expire(order._id), 20 * 60_000);
};

try {
  const url = await fake.start();
  await startBot(loadConfig({ ...process.env, PVADEALS_API_KEY: 'trial', PVADEALS_URL: url, DATA_DIR: './data/trial' }));
  console.log('This is a trial. No real numbers are bought.');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await fake.stop();
}
