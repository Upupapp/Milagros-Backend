import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { parseConfig, type ConfigInput } from '../src/config/env.ts';
import type { DepOverrides } from '../src/container.ts';

export const TEST_SECRET = 'test-secret-test-secret-test-secret-0123';

export function testConfig(overrides: ConfigInput = {}) {
  return parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory', LOG_LEVEL: 'silent', AUTH_MOCK_SECRET: TEST_SECRET, STORAGE: 'memory', FILES_URL_SECRET: TEST_SECRET, SEED_DEMO_REQUESTS: 'false', ...overrides });
}

export async function buildTestApp(overrides: ConfigInput = {}, deps: DepOverrides = {}, extend?: (app: FastifyInstance) => void | Promise<void>) {
  const app = await buildApp({ config: testConfig(overrides), logger: false, deps });
  if (extend) await extend(app);
  await app.ready();
  return app;
}

/** App with the demo citizens and staff loaded. */
export function buildDemoApp(overrides: ConfigInput = {}, deps: DepOverrides = {}, extend?: (app: FastifyInstance) => void | Promise<void>) {
  return buildTestApp({ SEED_DEMO_ON_BOOT: 'true', ...overrides }, deps, extend);
}

export async function signIn(app: FastifyInstance, identifier: string, password = 'demo'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier, password } });
  if (res.statusCode !== 200) throw new Error(`sign-in ${identifier} → ${res.statusCode} ${res.body}`);
  return res.json().token as string;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export const PERLITA = 'perlita.quiambao@example.com'; // verified demo citizen
export const NICANOR = 'nicanor.sarmiento@example.com'; // pending (unverified) demo citizen

/** Builds a multipart/form-data body for app.inject (fields first, then one file part). */
export function multipart(fields: Record<string, string>, file?: { data: Buffer; filename?: string; contentType?: string; field?: string }) {
  const boundary = '----milagros' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? 'file'}"; filename="${file.filename ?? 'upload.bin'}"\r\nContent-Type: ${file.contentType ?? 'application/octet-stream'}\r\n\r\n`));
    chunks.push(file.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
