import { buildApp } from '../src/app.ts';
import { parseConfig, type ConfigInput } from '../src/config/env.ts';

export function testConfig(overrides: ConfigInput = {}) {
  return parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory', LOG_LEVEL: 'silent', ...overrides });
}

export async function buildTestApp(overrides: ConfigInput = {}) {
  const app = await buildApp({ config: testConfig(overrides), logger: false });
  await app.ready();
  return app;
}
