// Additive synthetic S04 setup only; receipt stays outside the collection directory.
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { bearer, signIn } from '../test/helpers.ts';
import { alertFixture } from '../test/alert-fixtures.ts';
const root = resolve(import.meta.dirname, '..');
if (!root.endsWith('milagros-backend-s04')) throw new Error('Run only in isolated S04 implementation checkout');
const receipt = resolve(root, '../design-memory/section-reports/S04/backend/fixtures.json');
let exists = false;
try {
  await access(receipt);
  exists = true;
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
if (exists) throw new Error('S04 receipt exists; refusing duplicate shared fixture writes');
const app = await buildApp({
  config: parseConfig({
    NODE_ENV: 'development',
    DATA_ADAPTER: 'file',
    DATA_DIR: resolve(root, 'data/integration-support'),
    STORAGE: 'local',
    UPLOADS_DIR: resolve(root, 'uploads/integration-support'),
    SEED_DEMO_ON_BOOT: 'true',
    SEED_DEMO_REQUESTS: 'false',
    SEED_DEMO_CENTRES: 'false',
    LOG_LEVEL: 'silent',
  }),
  logger: false,
});
try {
  await app.ready();
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  // Public first; subsequent membership assignment does not retarget an explicitly public municipality advisory.
  const publicOne = await alertFixture(app, sa, 'Published', true);
  const targeted = await alertFixture(app, sa, 'Published');
  const draft = await targeted.request(
    'POST',
    '/staff/alert-advisories',
    { client_uuid: randomUUID(), content: { ...targeted.content, title: 'Synthetic draft, not published' } },
    sa,
    201,
  );
  const result = {
    synthetic: true,
    created_at: new Date().toISOString(),
    office_id: targeted.office.id,
    barangay_id: targeted.account.barangay_id,
    community_id: targeted.community.id,
    member_user_id: targeted.account.user_id,
    public_advisory_id: publicOne.bundle.advisory.id,
    targeted_advisory_id: targeted.bundle.advisory.id,
    draft_advisory_id: draft.advisory.id,
    provider: 'unavailable',
    policy:
      'All shared seed cases/communities/membership/identity records READONLY. Each frontend owner creates separate synthetic records and coordinates shared membership/source writes before testing.',
  };
  await writeFile(receipt, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} finally {
  await app.close();
}
