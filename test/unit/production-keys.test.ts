/**
 * Phase 2b: with NODE_ENV=production every signing and encryption key must come from the environment (no generated
 * fallback), with length/format checks, and no error or log line may contain a key's value. Dev and test keep
 * generating keys as before. All values here are synthetic.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';
import { ConfigError, parseConfig, PRODUCTION_KEYS, type ConfigInput } from '../../src/config/env.ts';
import { localSecret } from '../../src/lib/local-secret.ts';
import { createIdSigner } from '../../src/adapters/idsign/ed25519.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

const pem = (k: { export: (o: { type: 'pkcs8'; format: 'pem' }) => string | Buffer }) =>
  Buffer.from(k.export({ type: 'pkcs8', format: 'pem' }).toString()).toString('base64');
const ED25519 = pem(generateKeyPairSync('ed25519').privateKey);
const KEYS = {
  FILES_URL_SECRET: 'synthetic-files-Q7mZ2xV9pL4kT8wR1nB6cY3',
  WALLET_ENC_KEY: 'synthetic-wallet-H5jD0sF2gK9qW4eR7tY1uI8',
  PAYMENTS_WEBHOOK_SECRET: 'synthetic-webhook-N3bV6cX9zA2sD5fG8hJ0kL',
  ID_SIGNING_KEY: ED25519,
};
const PROD: ConfigInput = {
  NODE_ENV: 'production',
  AUTH_PROVIDER: 'none',
  DATA_ADAPTER: 'memory',
  STORAGE: 'memory',
  CORS_ORIGINS: 'https://portal.example.test',
};

function issues(raw: ConfigInput): Map<string, string> {
  try {
    parseConfig(raw);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    const out = new Map<string, string>();
    for (const i of err.issues) out.set(i.path.join('.'), [out.get(i.path.join('.')), i.message].filter(Boolean).join('; '));
    return out;
  }
  return new Map();
}

/** The value must appear in neither the message nor the serialised issues (what a log line would carry). */
function assertNoValue(raw: ConfigInput, value: string) {
  try {
    parseConfig(raw);
    assert.fail('expected a ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.ok(!err.message.includes(value), 'message carries the value');
    assert.ok(!JSON.stringify(err.issues).includes(value), 'issues carry the value');
    assert.ok(!JSON.stringify(err).includes(value), 'serialised error carries the value');
  }
}

describe('production keys: no silent dev fallback', () => {
  it('refuses to start without each key, naming every missing one', () => {
    const found = issues(PROD);
    for (const key of PRODUCTION_KEYS) assert.match(found.get(key) ?? '', new RegExp(`NODE_ENV=production needs ${key} set`), key);
  });

  it('starts with every key set (and AUTH_MOCK_SECRET is not required: mock auth is refused anyway)', () => {
    const c = parseConfig({ ...PROD, ...KEYS });
    assert.equal(c.NODE_ENV, 'production');
    assert.equal(c.AUTH_MOCK_SECRET, undefined);
  });

  it('checks length and format, and names the setting without its value', () => {
    const cases: Array<[keyof typeof KEYS, string, RegExp]> = [
      ['WALLET_ENC_KEY', 'tooShort-9xQ', />=32 characters/],
      ['FILES_URL_SECRET', 'synthetic files secret with spaces 0123456789', /must not contain spaces/],
      ['PAYMENTS_WEBHOOK_SECRET', '<random-secret-goes-here-0123456789xyz>', /placeholder/],
      ['WALLET_ENC_KEY', 'abababababababababababababababababab', /not random enough/],
      ['ID_SIGNING_KEY', Buffer.from('not a key at all, just synthetic text').toString('base64'), /Ed25519 private key/],
      ['ID_SIGNING_KEY', pem(generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey), /Ed25519 private key/],
    ];
    for (const [key, value, why] of cases) {
      const raw = { ...PROD, ...KEYS, [key]: value };
      assert.match(issues(raw).get(key) ?? '', why, `${key}: ${why}`);
      assertNoValue(raw, value);
    }
  });

  it('refuses repeated or sequential keys below about 128 bits, and accepts the documented generators (QA D7)', () => {
    const weak: Array<[string, string]> = [
      ['a word pattern repeated', 'test-secret-test-secret-test-secret-0123'],
      ['a block repeated', 'Kq9-Zx4!Kq9-Zx4!Kq9-Zx4!Kq9-Zx4!Kq9-Zx4!'],
      ['the alphabet in order', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEF'],
      ['a long run', 'Rk2mQ9vL0000000000000000000000000000000000'],
      ['few random characters around a run', 'key-0000000000000000000000000000-Q7mZx'],
      // QA3 M3: two copies of a phrase, a partial copy, keyboard walks.
      ['a phrase twice', 'MilagrosMasbate2026!MilagrosMasbate2026!'],
      ['a phrase and most of it again', 'Synthetic#Wallet-Key-2026/Synthetic#Wallet-Key'],
      ['keyboard rows', 'qwertyuiopasdfghjklzxcvbnm1234567890QWER'],
      ['keyboard rows backwards with a few characters', 'poiuytrewq;lkjhgfdsa/mnbvcxz0987654321Xy'],
    ];
    for (const [label, value] of weak) {
      const raw = { ...PROD, ...KEYS, WALLET_ENC_KEY: value };
      assert.match(issues(raw).get('WALLET_ENC_KEY') ?? '', /not random enough/, label);
      assertNoValue(raw, value);
    }
    // `openssl rand -base64 32`, `openssl rand -hex 32` and the docs' 48-byte base64url, many times over.
    for (let i = 0; i < 200; i++) {
      for (const value of [randomBytes(32).toString('base64'), randomBytes(32).toString('hex'), randomBytes(48).toString('base64url')]) {
        assert.equal(issues({ ...PROD, ...KEYS, WALLET_ENC_KEY: value }).get('WALLET_ENC_KEY'), undefined);
      }
    }
  });

  it('refuses one value reused for two keys', () => {
    const raw = { ...PROD, ...KEYS, PAYMENTS_WEBHOOK_SECRET: KEYS.FILES_URL_SECRET };
    assert.match(issues(raw).get('PAYMENTS_WEBHOOK_SECRET') ?? '', /must differ from FILES_URL_SECRET/);
    assertNoValue(raw, KEYS.FILES_URL_SECRET);
  });

  it('a malformed ID_SIGNING_KEY is refused in every environment (it could never sign)', () => {
    assert.match(
      issues({ NODE_ENV: 'development', ID_SIGNING_KEY: Buffer.from('synthetic junk, not a PEM key').toString('base64') }).get(
        'ID_SIGNING_KEY',
      ) ?? '',
      /Ed25519/,
    );
  });

  it('adapters refuse to generate a key with NODE_ENV=production even when the config was built by hand', () => {
    const dev = parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory' });
    const prod = { ...dev, NODE_ENV: 'production' as const };
    assert.throws(() => localSecret(prod, undefined, '.wallet-key'), /NODE_ENV=production needs WALLET_ENC_KEY set/);
    assert.throws(() => localSecret(prod, undefined, '.files-secret'), /FILES_URL_SECRET/);
    assert.throws(() => createIdSigner(prod), /NODE_ENV=production needs ID_SIGNING_KEY set/);
    assert.equal(localSecret(prod, KEYS.WALLET_ENC_KEY, '.wallet-key'), KEYS.WALLET_ENC_KEY);
  });

  it('dev and test behaviour is unchanged: unset keys are generated', () => {
    const dev = parseConfig({ NODE_ENV: 'development', DATA_ADAPTER: 'memory' });
    assert.equal(localSecret(dev, undefined, '.wallet-key').length, 43);
    assert.ok(createIdSigner(dev).kid.startsWith('dev-'));
    const test = parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory', WALLET_ENC_KEY: 'short-but-allowed-outside-prod-000' });
    assert.equal(test.WALLET_ENC_KEY, 'short-but-allowed-outside-prod-000');
  });

  it('the server process exits 1 naming the settings, and never prints a value', () => {
    const weak = 'abababababababababababababababababab';
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
      env: {
        PATH: process.env['PATH'] ?? '',
        SystemRoot: process.env['SystemRoot'] ?? '',
        ENV_FILE: '/nonexistent',
        ...PROD,
        PORT: '0',
        WALLET_ENC_KEY: weak,
      } as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /Refusing to start: invalid configuration/);
    assert.match(res.stderr, /WALLET_ENC_KEY: WALLET_ENC_KEY is not random enough/);
    assert.match(res.stderr, /FILES_URL_SECRET: NODE_ENV=production needs FILES_URL_SECRET set/);
    assert.ok(!res.stderr.includes(weak) && !res.stdout.includes(weak), 'the value was printed');
  });
});
