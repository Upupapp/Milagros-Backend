// Demo round: removes QA and test leftovers (Balita posts and comments) from a dataset before a demo, through the
// repository port, with one system audit row per removal. Seeded sample posts are never touched.
// Reads the same settings as the server (environment or .env.local): point it at the dataset on purpose.
//
//   npx tsx scripts/demo-cleanup.ts --dry-run     list what would be removed, change nothing
//   npx tsx scripts/demo-cleanup.ts               remove it (asks for no confirmation: run --dry-run first)
//
// What counts as a test record: src/modules/content/demo-cleanup.ts (TEST_PATTERNS): a title or text that starts with
// "TEST", or mentions "side-by-side", "QA", a synthetic or dummy record, or an end-to-end or test run.
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { findTestRecords, removeTestRecords } from '../src/modules/content/demo-cleanup.ts';

const dry = process.argv.includes('--dry-run');
const app = await buildApp({ config: loadConfig({ BACKGROUND_WORKER: 'off', LOG_LEVEL: 'silent' }), logger: false });
try {
  await app.ready();
  const { store } = app.deps;
  const items = await store.run((tx) => findTestRecords(tx));
  for (const i of items)
    console.log(
      `${dry ? 'would remove' : 'remove'} ${i.kind} ${i.id}  "${i.text}"  (${i.reason}${i.kind === 'post' ? `; with ${i.comments} comment(s)` : ''})`,
    );
  if (!items.length) console.log('Nothing to remove.');
  else if (dry) console.log(`\n${items.length} record(s) would be removed. Run again without --dry-run to remove them.`);
  else
    console.log(`\nRemoved ${await removeTestRecords(store, items)} of ${items.length} record(s); each has an audit row (demo_cleanup.*).`);
} finally {
  await app.close();
}
