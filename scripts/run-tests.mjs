// Finds test/**/*.test.ts and runs them with node's built-in test runner (via tsx). Works on Node 20 and 24.
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { ADMIN_REPO, MOBILE_REPO, adminPresent, mobilePresent } from './parity-clients.mjs';

function find(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? find(p) : p.endsWith('.test.ts') ? [p] : [];
  });
}
const filter = process.argv.slice(2);
const files = find('test')
  .filter((f) => filter.length === 0 || filter.some((x) => f.includes(x)))
  .sort();
if (files.length === 0) {
  console.error('no test files found');
  process.exit(1);
}
// One test file per core, at least 2 and at most 4 (a 4-core machine runs 4), so a shared host keeps some room.
// Files do not share ports (they listen on port 0), directories (mkdtemp) or the wall clock, so more workers only
// change the speed. TEST_CONCURRENCY overrides it (TEST_CONCURRENCY=1 runs one file at a time).
const concurrency = process.env.TEST_CONCURRENCY ?? String(Math.min(4, Math.max(2, availableParallelism())));
if (!/^[1-9]\d*$/.test(concurrency)) throw new Error('TEST_CONCURRENCY must be a positive integer');
const r = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, '--test-reporter=spec', ...files],
  {
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'test', ENV_FILE: '/nonexistent' },
  },
);

// Client parity (test/parity.ts): the vendored copies are always checked against the recorded snapshot; the live
// clients only when they are here. Say which, after the run, where it cannot be missed.
if (files.some((f) => /parity\.test\.ts$|reference\.test\.ts$/.test(f))) {
  const missing = [
    !adminPresent() && `Admin Portal clone not found at ${ADMIN_REPO} (set MILAGROS_ADMIN_REPO)`,
    !mobilePresent() && `Mobile clone not found at ${MOBILE_REPO} (set MILAGROS_MOBILE_REPO)`,
  ].filter(Boolean);
  if (missing.length) {
    const bar = '!'.repeat(100);
    console.warn(`\n${bar}\n!! PARITY SKIPPED: drift in the client repos was NOT checked.`);
    for (const m of missing) console.warn(`!!   ${m}`);
    console.warn('!! The vendored copies were checked against test/fixtures/client-parity.json only. Or set MILAGROS_CLIENTS_DIR');
    console.warn(`!! to a folder holding Milagros-Admin-Portal and Milagros-Mobile. See test/parity.ts.\n${bar}\n`);
  } else {
    console.warn(`\nPARITY CHECKED against the live clients: ${ADMIN_REPO} and ${MOBILE_REPO}\n`);
  }
}
process.exit(r.status ?? 1);
