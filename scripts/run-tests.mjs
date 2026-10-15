// Finds test/**/*.test.ts and runs them with node's built-in test runner (via tsx). Works on Node 20 and 24.
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function find(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? find(p) : p.endsWith('.test.ts') ? [p] : [];
  });
}
const filter = process.argv.slice(2);
const files = find('test').filter((f) => filter.length === 0 || filter.some((x) => f.includes(x))).sort();
if (files.length === 0) {
  console.error('no test files found');
  process.exit(1);
}
// Bound parallel workers on shared developer hosts; callers can intentionally override.
const concurrency = process.env.TEST_CONCURRENCY ?? '2';
if (!/^[1-9]\d*$/.test(concurrency)) throw new Error('TEST_CONCURRENCY must be a positive integer');
const r = spawnSync(process.execPath, ['--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, '--test-reporter=spec', ...files], {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'test', ENV_FILE: '/nonexistent' },
});
process.exit(r.status ?? 1);
