import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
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

  it('rejects real-infrastructure adapters that do not exist yet, or are missing their settings', () => {
    assert.throws(() => parseConfig({ DATA_ADAPTER: 'postgres' }), ConfigError);
    assert.throws(() => parseConfig({ STORAGE: 's3' }), ConfigError);
    assert.throws(() => parseConfig({ NOTIFY: 'fcm' }), ConfigError);
  });

  it('BACKGROUND_WORKER is on unless an extra instance turns it off', () => {
    assert.equal(parseConfig({}).BACKGROUND_WORKER, 'on');
    assert.equal(parseConfig({ BACKGROUND_WORKER: 'off' }).BACKGROUND_WORKER, 'off');
    assert.throws(() => parseConfig({ BACKGROUND_WORKER: 'maybe' }), ConfigError);
  });

  it('TRUST_PROXY: off by default; true, a hop count or proxy addresses', () => {
    assert.equal(parseConfig({}).TRUST_PROXY, false);
    assert.equal(parseConfig({ TRUST_PROXY: 'true' }).TRUST_PROXY, true);
    assert.equal(parseConfig({ TRUST_PROXY: '1' }).TRUST_PROXY, 1);
    assert.deepEqual(parseConfig({ TRUST_PROXY: '10.0.0.0/8, 127.0.0.1' }).TRUST_PROXY, ['10.0.0.0/8', '127.0.0.1']);
    assert.throws(() => parseConfig({ TRUST_PROXY: 'everyone' }), ConfigError);
  });

  it('s3 storage needs a bucket, and keys come in pairs', () => {
    assert.throws(() => parseConfig({ STORAGE: 's3' }), /S3_BUCKET/);
    assert.throws(() => parseConfig({ STORAGE: 's3', S3_BUCKET: 'milagros-uploads', S3_ACCESS_KEY_ID: 'id-only' }), /S3_ACCESS_KEY_ID/);
    assert.throws(() => parseConfig({ STORAGE: 's3', S3_BUCKET: 'Bad_Bucket' }), ConfigError);
    const c = parseConfig({
      STORAGE: 's3',
      S3_BUCKET: 'milagros-uploads',
      S3_ENDPOINT: 'https://storage.googleapis.com',
      S3_FORCE_PATH_STYLE: 'true',
    });
    assert.equal(c.STORAGE, 's3');
    assert.equal(c.S3_REGION, 'us-east-1');
    assert.equal(c.S3_FORCE_PATH_STYLE, true);
  });

  it('postgres needs a URL and fixed keys, because nothing can be kept in DATA_DIR', () => {
    const k = 'k'.repeat(40);
    // ID_SIGNING_KEY must be a real Ed25519 key in every environment (a malformed one could never sign).
    const idKey = Buffer.from(generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()).toString(
      'base64',
    );
    const keys = { WALLET_ENC_KEY: k, FILES_URL_SECRET: k, ID_SIGNING_KEY: idKey, PAYMENTS_WEBHOOK_SECRET: k, AUTH_MOCK_SECRET: k };
    const url = 'postgres://app@db.internal:5432/milagros';
    assert.throws(() => parseConfig({ DATA_ADAPTER: 'postgres', ...keys }), /DATABASE_URL/);
    for (const missing of Object.keys(keys)) {
      const partial: Record<string, string> = { ...keys };
      delete partial[missing];
      assert.throws(() => parseConfig({ DATA_ADAPTER: 'postgres', DATABASE_URL: url, ...partial }), new RegExp(missing), missing);
    }
    assert.throws(() => parseConfig({ DATA_ADAPTER: 'postgres', DATABASE_URL: 'mysql://x', ...keys }), ConfigError);
    const c = parseConfig({ DATA_ADAPTER: 'postgres', DATABASE_URL: url, ...keys });
    assert.equal(c.DATA_ADAPTER, 'postgres');
    assert.equal(c.DATABASE_SCHEMA, 'milagros');
    assert.equal(c.DATABASE_POOL_MAX, 10);
    // Firebase auth has no mock secret to keep.
    const { AUTH_MOCK_SECRET: _m, ...rest } = keys;
    assert.doesNotThrow(() =>
      parseConfig({
        DATA_ADAPTER: 'postgres',
        DATABASE_URL: url,
        ...rest,
        AUTH_PROVIDER: 'firebase',
        FIREBASE_PROJECT_ID: 'milagros-mdrrmo',
        FIREBASE_WEB_API_KEY: 'public-key',
      }),
    );
  });

  it('rejects a bad port', () => {
    assert.throws(() => parseConfig({ PORT: 'abc' }), /PORT/);
  });
});
