// Local synthetic fixtures only; no reset or shared-store access.
import { resolve } from 'node:path';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
import { DEMO_PASSWORD } from '../src/ports/auth.ts';
import { improvementFixture } from '../test/report-fixtures.ts';

const config = loadConfig({ SEED_DEMO_ON_BOOT: 'true', SEED_DEMO_REQUESTS: 'false' });
if (
  config.NODE_ENV === 'production' ||
  config.DATA_ADAPTER !== 'file' ||
  resolve(config.DATA_DIR) !== resolve('data/integration-support') ||
  !resolve('.').endsWith('milagros-backend-s09')
)
  throw new Error('Requires isolated S09 checkout/data; no reset supported');
const app = await buildApp({ config, logger: false });
try {
  await app.ready();
  const existing = await app.deps.store.repo(C.disasterReports).find({ limit: 1 });
  if (existing.length) {
    console.log(JSON.stringify({ report_id: existing[0]!.id, unchanged: true }));
  } else {
    const auth = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: 'sa@milagros-admin.test', password: DEMO_PASSWORD },
    });
    if (auth.statusCode !== 200) throw new Error(auth.body);
    const headers = { authorization: `Bearer ${auth.json().token}` };
    const f = await improvementFixture(app, headers);
    const grant = await app.inject({
      method: 'PUT',
      url: '/api/v1/staff/users/viewer/grants',
      headers,
      payload: {
        scope: 'lgu',
        tabs: {
          sakuna: {
            subs: ['reports-and-executive', 'damage-and-needs'],
            items: {
              'Reports & executive': ['View', 'Generate reports', 'Export reports', 'Edit improvements', 'Close improvements'],
              'Damage & needs': ['View'],
            },
          },
        },
      },
    });
    if (grant.statusCode !== 200) throw new Error(grant.body);
    for (const path of ['report-office-access', 'damage-office-access']) {
      const r = await app.inject({
        method: 'PUT',
        url: `/api/v1/staff/${path}/viewer`,
        headers,
        payload: { expected_version: 0, office_ids: [f.source.office.id] },
      });
      if (r.statusCode !== 200) throw new Error(r.body);
    }
    console.log(
      JSON.stringify(
        {
          report_id: f.report.id,
          manifest_sha256: f.report.manifest_sha256,
          event_id: f.source.event.id,
          office_ids: f.body.office_ids,
          barangay_ids: f.body.barangay_ids,
          params: f.body,
          improvement_id: f.improvement.id,
          improvement_version: f.improvement.version,
          source_assessment_id: f.source.b.assessment.id,
          source_file_id: f.source.file.id,
          source_sha256: f.source.file.sha256,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await app.close();
}
