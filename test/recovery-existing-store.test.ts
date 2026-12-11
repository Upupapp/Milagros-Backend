import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigSchema } from '../src/config/env.ts';
import { buildApp } from '../src/app.ts';
import { recoveryKeyFiles, validateRecoveryConfig, compareRecoveryKeys } from '../src/recovery/existing-store.ts';
import { localSecret } from '../src/lib/local-secret.ts';
import { createIdSigner } from '../src/adapters/idsign/ed25519.ts';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'milagros-recovery-test-'));
  const original = join(root, 'original'),
    copy = join(root, 'copy'),
    uploads = join(root, 'uploads');
  for (const d of [original, copy, uploads]) mkdirSync(d);
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const d of [original, copy]) {
    for (const n of recoveryKeyFiles)
      writeFileSync(join(d, n), n.endsWith('.pem') ? pem : 'fixture-only-secret-value-01234567890123456789');
    const body = JSON.stringify({ format: 1, collection: 'recovery_sentinel', rows: [] });
    writeFileSync(join(d, 'recovery_sentinel.json'), body);
    writeFileSync(
      join(d, '.arrival-integrity'),
      JSON.stringify({ 'recovery_sentinel.json': createHash('sha256').update(body).digest('hex') }),
    );
  }
  const config = ConfigSchema.parse({
    RECOVERY_EXISTING_STORE: true,
    RECOVERY_ORIGINAL_DATA_DIR: original,
    DATA_DIR: copy,
    UPLOADS_DIR: uploads,
    PORT: 3018,
    SYNTHETIC_ARRIVAL: 'true',
    SYNTHETIC_CHECKOUT: 'true',
    SEED_DEMO_ON_BOOT: 'false',
    SEED_DEMO_REQUESTS: 'false',
    LOG_LEVEL: 'silent',
  });
  return { root, original, copy, config };
}
test('recovery startup/close skips every seed, background and dev command without listening', async () => {
  const f = fixture();
  try {
    const before = new Map(readdirSync(f.copy).map((n) => [n, readFileSync(join(f.copy, n))]));
    const app = await buildApp({ config: f.config, logger: false });
    try {
      assert.equal(app.server.listening, false);
      assert.equal(app.deps.background.running, false);
      assert.throws(() => app.deps.background.start(), /disabled/);
      await assert.rejects(app.deps.background.drain(), /disabled/);
      await app.ready();
      assert.equal(app.hasRoute({ method: 'POST', url: '/api/v1/dev/clock' }), false);
      assert.deepEqual(
        readdirSync(f.copy)
          .filter((n) => n !== '.lock')
          .sort(),
        [...before.keys()].sort(),
      );
      for (const [n, b] of before) assert.ok(readFileSync(join(f.copy, n)).equals(b), n);
    } finally {
      await app.close();
    }
    assert.equal(compareRecoveryKeys(f.original, f.copy), true);
    for (const [n, b] of before) assert.ok(readFileSync(join(f.copy, n)).equals(b), n);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
test('recovery preflight fails closed before store opens', () => {
  const cases = ['missing', 'short', 'invalid-pem', 'seal', 'interrupted', 'original', 'override', 'production'] as const;
  for (const c of cases) {
    const f = fixture();
    try {
      if (c === 'missing') rmSync(join(f.copy, '.wallet-key'));
      if (c === 'short') writeFileSync(join(f.copy, '.wallet-key'), 'short');
      if (c === 'invalid-pem') for (const d of [f.original, f.copy]) writeFileSync(join(d, '.id-signing-key.pem'), 'invalid');
      if (c === 'seal') writeFileSync(join(f.copy, 'recovery_sentinel.json'), '{}');
      if (c === 'interrupted') writeFileSync(join(f.copy, '.arrival-persist-incomplete'), 'stop');
      const config = {
        ...f.config,
        ...(c === 'original' ? { DATA_DIR: f.original } : {}),
        ...(c === 'override' ? { AUTH_MOCK_SECRET: 'x'.repeat(32) } : {}),
        ...(c === 'production' ? { NODE_ENV: 'production' as const } : {}),
      };
      assert.throws(() => validateRecoveryConfig(config), Error, c);
      assert.equal(readdirSync(f.copy).includes('.lock'), false, c);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});
test('adapters never regenerate keys removed after preflight', () => {
  const f = fixture();
  try {
    validateRecoveryConfig(f.config);
    rmSync(join(f.copy, '.wallet-key'));
    assert.throws(() => localSecret(f.config, undefined, '.wallet-key'));
    assert.equal(readdirSync(f.copy).includes('.wallet-key'), false);
    rmSync(join(f.copy, '.id-signing-key.pem'));
    assert.throws(() => createIdSigner(f.config));
    assert.equal(readdirSync(f.copy).includes('.id-signing-key.pem'), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
