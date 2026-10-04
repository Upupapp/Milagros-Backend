// npm run seed  → load reference + demo data into DATA_DIR (idempotent).
// npm run reset → wipe every collection in DATA_DIR, then seed. Stop `npm run dev` first (the data dir is locked).
import { createAuthProvider } from '../src/adapters/auth/index.ts';
import { createDataStore } from '../src/adapters/data/index.ts';
import { loadConfig } from '../src/config/env.ts';
import { systemClock } from '../src/ports/clock.ts';
import { randomIdGen } from '../src/ports/idgen.ts';
import { seedAll } from '../src/seed/index.ts';

const reset = process.argv.includes('--reset');
const config = loadConfig();
if (config.NODE_ENV === 'production') {
  console.error('refusing to seed/reset with NODE_ENV=production');
  process.exit(1);
}
const store = createDataStore(config, systemClock, randomIdGen);
try {
  if (reset) {
    await store.clear();
    console.log(`cleared ${config.DATA_ADAPTER} store${config.DATA_ADAPTER === 'file' ? ` at ${config.DATA_DIR}` : ''}`);
  }
  const result = await seedAll(store, createAuthProvider(config, store, systemClock, randomIdGen));
  console.log(JSON.stringify(result, null, 2));
} finally {
  await store.close();
}
