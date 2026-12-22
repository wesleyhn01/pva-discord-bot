import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';

const id = '123456789012345678';
const env = {
  DISCORD_TOKEN: 'token',
  PVADEALS_API_KEY: 'secret-key',
  DISCORD_SERVER_ID: id,
  NUMBERS_CHANNEL_ID: id,
  LOG_CHANNEL_ID: id,
  BUYER_ROLE_ID: id,
  ADMIN_ROLE_ID: id,
};

test('fills in defaults for optional settings', () => {
  const config = loadConfig({ ...env, TIME_ZONE: ' ' });
  assert.equal(config.apiUrl, 'https://prod-v3.pvadeals.com');
  assert.equal(config.timeZone, 'UTC');
  assert.equal(config.lowBalance, 10);
  assert.equal(config.dataDir, './data');
});

test('lists every missing setting at once', () => {
  assert.throws(() => loadConfig({}), (error: Error) => {
    for (const name of Object.keys(env)) assert.match(error.message, new RegExp(`${name} is missing`));
    return true;
  });
});

test('names invalid settings without repeating their values', () => {
  const invalid = { ...env, LOG_CHANNEL_ID: 'oops', TIME_ZONE: 'Mars/Base', LOW_BALANCE: '-1', PVADEALS_URL: 'http://example.com' };
  assert.throws(() => loadConfig(invalid), (error: Error) => {
    for (const name of ['LOG_CHANNEL_ID', 'TIME_ZONE', 'LOW_BALANCE', 'PVADEALS_URL']) assert.match(error.message, new RegExp(name));
    assert.doesNotMatch(error.message, /oops|Mars|example\.com|secret-key/);
    return true;
  });
});

test('accepts plain http only for a local service', () => {
  assert.equal(loadConfig({ ...env, PVADEALS_URL: 'http://127.0.0.1:4000/' }).apiUrl, 'http://127.0.0.1:4000');
  assert.throws(() => loadConfig({ ...env, PVADEALS_URL: 'http://localhost.example.com' }));
});
