/**
 * Phase 2b API security: no blanket proxy trust and only exact https origins in production, request logs without
 * credentials or personal data, and 500s without internals. Synthetic values only.
 */
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { buildApp, baseLoggerOptions } from '../../src/app.ts';
import { ConfigError, parseConfig, type ConfigInput } from '../../src/config/env.ts';
import { redactUrl } from '../../src/lib/log-redaction.ts';
import { buildTestApp } from '../helpers.ts';

const PROD_KEYS: ConfigInput = {
  NODE_ENV: 'production', AUTH_PROVIDER: 'none', DATA_ADAPTER: 'memory', STORAGE: 'memory',
  FILES_URL_SECRET: 'synthetic-files-Q7mZ2xV9pL4kT8wR1nB6cY3', WALLET_ENC_KEY: 'synthetic-wallet-H5jD0sF2gK9qW4eR7tY1uI8',
  PAYMENTS_WEBHOOK_SECRET: 'synthetic-webhook-N3bV6cX9zA2sD5fG8hJ0kL',
};

function messages(raw: ConfigInput): string {
  try {
    parseConfig(raw);
    return '';
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.message;
  }
}

describe('TRUST_PROXY and CORS_ORIGINS validation', () => {
  it('production refuses TRUST_PROXY=true (any client could pick its IP); a hop count or CIDRs are fine', () => {
    assert.match(messages({ ...PROD_KEYS, TRUST_PROXY: 'true' }), /TRUST_PROXY: TRUST_PROXY=true trusts every hop/);
    assert.doesNotMatch(messages({ ...PROD_KEYS, TRUST_PROXY: '1' }), /TRUST_PROXY/);
    assert.doesNotMatch(messages({ ...PROD_KEYS, TRUST_PROXY: '10.0.0.0/8,192.0.2.7' }), /TRUST_PROXY/);
    assert.equal(parseConfig({ NODE_ENV: 'development', TRUST_PROXY: 'true' }).TRUST_PROXY, true, 'unchanged outside production');
  });

  it('production refuses catch-all CIDRs, alone or inside a list (they trust everyone, like true) (QA D6)', () => {
    for (const v of ['0.0.0.0/0', '::/0', '10.0.0.0/8, 0.0.0.0/0', '192.0.2.7,::/0', '::ffff:0:0/96', '::ffff:0.0.0.0/96', '0.0.0.0/00']) {
      assert.match(messages({ ...PROD_KEYS, TRUST_PROXY: v }), /TRUST_PROXY: .* trusts every address/, v);
    }
    for (const v of ['1', '3', '10.0.0.0/8', '0.0.0.0/8', '::1/128', 'fd00::/8', '10.0.0.0/8,127.0.0.1', '::ffff:10.0.0.0/104']) {
      assert.doesNotMatch(messages({ ...PROD_KEYS, TRUST_PROXY: v }), /TRUST_PROXY/, v);
    }
    assert.deepEqual(parseConfig({ NODE_ENV: 'development', TRUST_PROXY: '0.0.0.0/0' }).TRUST_PROXY, ['0.0.0.0/0'], 'unchanged outside production');
  });

  it('every CORS_ORIGINS entry must be an exact origin; * is refused everywhere', () => {
    assert.match(messages({ CORS_ORIGINS: '*' }), /wildcard/);
    assert.match(messages({ CORS_ORIGINS: 'http://localhost:4200,*' }), /wildcard/);
    assert.match(messages({ CORS_ORIGINS: 'https://*.example.test' }), /wildcard/, 'no wildcard in the host either (QA D7)');
    assert.match(messages({ CORS_ORIGINS: 'https://portal.example.test,https://*' }), /wildcard/);
    assert.match(messages({ CORS_ORIGINS: 'https://portal.example.test/' }), /exactly an origin \(https:\/\/portal\.example\.test\)/);
    assert.match(messages({ CORS_ORIGINS: 'https://portal.example.test/admin' }), /no path/);
    assert.match(messages({ CORS_ORIGINS: 'portal.example.test' }), /not a URL|http:\/\/ or https:\/\//);
    assert.match(messages({ CORS_ORIGINS: 'ftp://portal.example.test' }), /http:\/\/ or https:\/\//);
    assert.deepEqual(parseConfig({ CORS_ORIGINS: 'http://localhost:4200, http://127.0.0.1:8817' }).CORS_ORIGINS, ['http://localhost:4200', 'http://127.0.0.1:8817']);
    assert.deepEqual(parseConfig({ CORS_ORIGINS: '' }).CORS_ORIGINS, [], 'no browser origin at all is allowed (mobile only)');
  });

  it('production needs https origins', () => {
    assert.match(messages({ ...PROD_KEYS, CORS_ORIGINS: 'http://portal.example.test' }), /NODE_ENV=production needs https origins/);
    assert.doesNotMatch(messages({ ...PROD_KEYS, CORS_ORIGINS: 'https://portal.example.test' }), /CORS_ORIGINS/);
  });

  it('a production app answers CORS for its listed origin only', async () => {
    const app = await buildTestApp({ NODE_ENV: 'production', AUTH_PROVIDER: 'none', CORS_ORIGINS: 'https://portal.example.test' });
    try {
      const pre = (origin: string) => app.inject({ method: 'OPTIONS', url: '/api/v1/auth/me', headers: { origin, 'access-control-request-method': 'GET' } });
      assert.equal((await pre('https://portal.example.test')).headers['access-control-allow-origin'], 'https://portal.example.test');
      assert.equal((await pre('https://evil.example.test')).headers['access-control-allow-origin'], undefined);
      const me = await app.inject({ method: 'GET', url: '/api/v1/health/live' });
      assert.equal(me.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
    } finally { await app.close(); }
  });
});

describe('request logs keep credentials and personal data out', () => {
  it('redacts every query value except listed filters', () => {
    assert.equal(redactUrl('/api/v1/files/abc/raw?exp=1790000000&sig=c2lnbmF0dXJl'), '/api/v1/files/abc/raw?exp=1790000000&sig=[redacted]');
    assert.equal(redactUrl('/api/v1/staff/search?q=Synthetic%20Resident&limit=5'), '/api/v1/staff/search?q=[redacted]&limit=5');
    assert.equal(redactUrl('/api/v1/x?identifier=someone%40example.test&status=Approved&new_param=1'), '/api/v1/x?identifier=[redacted]&status=Approved&new_param=[redacted]');
    assert.equal(redactUrl('/api/v1/x?%E0%A4%A=1'), '/api/v1/x?[redacted]', 'a malformed key is dropped');
    assert.equal(redactUrl('/api/v1/health/live'), '/api/v1/health/live');
  });

  it('the app logs neither the Authorization header, a signed link signature nor a search term', async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const config = parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory', STORAGE: 'memory', LOG_LEVEL: 'info', AUTH_MOCK_SECRET: 'test-secret-test-secret-test-secret-0123', FILES_URL_SECRET: 'test-secret-test-secret-test-secret-0123' });
    const app = await buildApp({ config, logger: { ...baseLoggerOptions(config), stream } });
    try {
      await app.ready();
      const token = 'SyntheticBearerToken0123456789';
      await app.inject({ method: 'GET', url: '/api/v1/files/0b5c3c4e-1d2a-4c1e-9f00-123456789abc/raw?exp=1&sig=SyntheticSignatureValue', headers: { authorization: `Bearer ${token}` } });
      await app.inject({ method: 'GET', url: '/api/v1/staff/search?q=SyntheticResidentName', headers: { authorization: `Bearer ${token}`, cookie: 'session=SyntheticCookie' } });
      const all = lines.join('');
      assert.ok(all.includes('incoming request'), 'request logs were captured');
      assert.ok(all.includes('sig=[redacted]'));
      for (const secret of [token, 'SyntheticSignatureValue', 'SyntheticResidentName', 'SyntheticCookie']) assert.ok(!all.includes(secret), `${secret} reached the log`);
    } finally { await app.close(); }
  });
});

describe('error responses in production', () => {
  it('a crash is 500 INTERNAL with no message, stack or path from the error', async () => {
    const app = await buildTestApp({ NODE_ENV: 'production', AUTH_PROVIDER: 'none', CORS_ORIGINS: 'https://portal.example.test' }, {}, (a) => {
      a.get('/api/v1/__crash', async () => { throw new Error('synthetic failure in /srv/app/secret-module.ts'); });
    });
    try {
      const r = await app.inject({ method: 'GET', url: '/api/v1/__crash' });
      assert.equal(r.statusCode, 500);
      assert.deepEqual(r.json(), { error: { code: 'INTERNAL', message: 'Internal server error' } });
      assert.ok(!r.body.includes('secret-module') && !r.body.includes(' at '));
    } finally { await app.close(); }
  });
});
