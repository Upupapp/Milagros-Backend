import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, parseConfig } from '../../src/config/env.ts';

describe('config', () => {
  it('defaults to local adapters on localhost:3000', () => {
    const c = parseConfig({});
    assert.equal(c.HOST, '127.0.0.1');
    assert.equal(c.PORT, 3000);
    assert.equal(c.DATA_ADAPTER, 'file');
    assert.equal(c.AUTH_PROVIDER, 'mock');
    assert.equal(c.STORAGE, 'local');
    assert.equal(c.NOTIFY, 'mock');
    assert.equal(c.PAYMENTS, 'mock');
    assert.deepEqual(c.CORS_ORIGINS, ['http://localhost:4200']);
  });

  it('coerces PORT and splits CORS_ORIGINS', () => {
    const c = parseConfig({ PORT: '8080', CORS_ORIGINS: 'http://a.test, http://b.test' });
    assert.equal(c.PORT, 8080);
    assert.deepEqual(c.CORS_ORIGINS, ['http://a.test', 'http://b.test']);
  });

  it('rejects real-infrastructure adapters that do not exist yet', () => {
    assert.throws(() => parseConfig({ DATA_ADAPTER: 'postgres' }), ConfigError);
    assert.throws(() => parseConfig({ STORAGE: 's3' }), ConfigError);
    assert.throws(() => parseConfig({ NOTIFY: 'fcm' }), ConfigError);
  });

  it('rejects a bad port', () => {
    assert.throws(() => parseConfig({ PORT: 'abc' }), /PORT/);
  });
});
