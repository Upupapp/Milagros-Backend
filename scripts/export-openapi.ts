// Writes build/openapi.json from the live route schemas (memory adapter, no network). Used by `npm run lint:openapi`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';

const app = await buildApp({ config: parseConfig({ NODE_ENV: 'test', DATA_ADAPTER: 'memory' }), logger: false });
await app.ready();
mkdirSync('build', { recursive: true });
writeFileSync('build/openapi.json', JSON.stringify(app.swagger(), null, 2) + '\n');
await app.close();
console.log('wrote build/openapi.json');
