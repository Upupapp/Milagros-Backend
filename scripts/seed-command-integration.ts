// Additive synthetic S03 fixtures only. Never opens accepted sections' data directories.
import { resolve } from 'node:path';
import { mkdir, writeFile, access } from 'node:fs/promises';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { bearer, signIn } from '../test/helpers.ts';
import { commandFixture } from '../test/command-fixtures.ts';

const root = resolve(import.meta.dirname, '..');
const data = resolve(root, 'data/integration-support');
const uploads = resolve(root, 'uploads/integration-support');
const receipt = resolve(root, '../design-memory/section-reports/S03/backend/fixtures.json');
if (!root.endsWith('milagros-backend-s03')) throw new Error('Run only from the isolated S03 implementation checkout');
let exists = false;
try {
  await access(receipt);
  exists = true;
} catch {
  /* First additive seed only. */
}
if (exists) throw new Error('S03 fixtures already exist; refusing duplicate mutation');
const config = parseConfig({
  NODE_ENV: 'development',
  DATA_ADAPTER: 'file',
  DATA_DIR: data,
  STORAGE: 'local',
  UPLOADS_DIR: uploads,
  LOG_LEVEL: 'silent',
  SEED_DEMO_ON_BOOT: 'true',
  SEED_DEMO_REQUESTS: 'false',
  SEED_DEMO_CENTRES: 'false',
});
const app = await buildApp({ config, logger: false });
try {
  await app.ready();
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const received = await commandFixture(app, sa);
  const validated = await commandFixture(app, sa, 'validated');
  const dispatched = await commandFixture(app, sa, 'dispatched');
  const closed = await commandFixture(app, sa, 'closed');
  const result = {
    synthetic: true,
    created_at: new Date().toISOString(),
    office_id: received.office.id,
    barangay_id: received.own.barangay_id,
    received_id: received.own.id,
    validated_id: validated.own.id,
    dispatched_id: dispatched.own.id,
    closed_id: closed.own.id,
    resource_id: dispatched.resource.id,
    lead_person_id: dispatched.resource.lead_person_id,
    policy: 'Shared seed records are read-only; owners create separate synthetic records and coordinate any shared resource write.',
  };
  await mkdir(resolve(root, '../design-memory/section-reports/S03/backend'), { recursive: true });
  await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await app.close();
}
