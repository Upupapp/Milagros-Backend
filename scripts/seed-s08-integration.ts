// Additive synthetic fixtures for this isolated checkout only. Stop its server first (file adapter lock).
import { PDFDocument } from 'pdf-lib';
import { resolve } from 'node:path';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
import { C } from '../src/data/collections.ts';
import { DEMO_PASSWORD } from '../src/ports/auth.ts';
import { emptyContent } from '../src/modules/damage/schemas.ts';
import { storeUpload } from '../src/modules/files/service.ts';

const config = loadConfig({ SEED_DEMO_ON_BOOT: 'true', SEED_DEMO_REQUESTS: 'false', SEED_DEMO_CENTRES: 'false' });
const expected = resolve('data/integration-support');
if (
  config.NODE_ENV === 'production' ||
  config.DATA_ADAPTER !== 'file' ||
  resolve(config.DATA_DIR) !== expected ||
  !resolve('.').endsWith('milagros-backend-s08')
)
  throw new Error('S08 fixture script requires its isolated checkout and data/integration-support; no reset supported');
const app = await buildApp({ config, logger: false });
try {
  await app.ready();
  const existing = await app.deps.store.repo(C.damageEvents).findOne({ client_uuid: '60000000-0000-4000-8000-000000000008' });
  if (existing) {
    console.log(JSON.stringify({ existing_event_id: existing.id, unchanged: true }));
  } else {
    const auth = await app.inject({
      method: 'POST',
      url: '/api/v1/dev/auth/sign-in',
      payload: { identifier: 'sa@milagros-admin.test', password: DEMO_PASSWORD },
    });
    if (auth.statusCode !== 200) throw new Error(auth.body);
    const headers = { authorization: `Bearer ${auth.json().token}` };
    const request = async (method: 'POST' | 'PUT', path: string, payload: unknown) => {
      const r = await app.inject({ method, url: `/api/v1${path}`, headers, payload: payload as object });
      if (r.statusCode >= 300) throw new Error(`${path}: ${r.body}`);
      return r.json();
    };
    const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
    await request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['damage-and-needs'],
          items: { 'Damage & needs': ['View', 'Edit assessment', 'Submit assessment', 'Validate assessment', 'Consolidate assessments'] },
        },
      },
    });
    const old = await app.deps.store.repo(C.damageAccess).findOne({ person_id: 'viewer' });
    await request('PUT', '/staff/damage-office-access/viewer', { expected_version: old?.version ?? 0, office_ids: [office.id] });
    const event = await request('POST', '/staff/damage-events', {
      client_uuid: '60000000-0000-4000-8000-000000000008',
      name: 'SYNTHETIC S08 integration exercise',
      started_on: '2026-10-15',
      source: 'Isolated synthetic fixtures; no real disaster assertion',
    });
    const user = await app.deps.store
      .repo(C.users)
      .require((await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!.user_id);
    const manifest = [];
    let n = 1;
    for (const [name, stage] of [
      ['Tawad', 'submitted'],
      ['Bacolod', 'draft'],
      ['Matanglad', 'validated'],
    ] as const) {
      const barangay = (await app.deps.store.repo(C.barangays).findOne({ name }))!;
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([400, 200]);
      page.drawText('SYNTHETIC S08 evidence — not resident data'.replace('—', '-'), { x: 20, y: 100, size: 12 });
      const file = await storeUpload(
        app.deps,
        { user, account: null },
        'damage_evidence',
        Buffer.from(await pdf.save()),
        'synthetic-s08.pdf',
      );
      const data = {
        ...emptyContent(),
        observed_at: '2026-10-15T00:00:00.000Z',
        source: 'Synthetic field observation',
        method: 'Synthetic exercise',
        evidence_ids: [file.id],
        needs: [
          {
            description: 'Synthetic water need',
            quantity: '10.00',
            unit: 'litres' as const,
            owner_person_id: 'viewer',
            proposed_resource_ref: 'Unverified synthetic reference',
          },
        ],
      };
      let result = await request('POST', '/staff/damage-assessments', {
        client_uuid: `61000000-0000-4000-8000-${String(n++).padStart(12, '0')}`,
        event_id: event.id,
        barangay_id: barangay.id,
        office_id: office.id,
        data,
      });
      const path = `/staff/damage-assessments/${result.assessment.id}`;
      const command = () => ({
        client_uuid: app.deps.ids.uuid(),
        expected_version: result.assessment.version,
        source: 'Synthetic exercise review',
      });
      if (stage !== 'draft') result = await request('POST', `${path}/submit`, command());
      if (stage === 'validated')
        result = await request('POST', `${path}/validate`, {
          ...command(),
          evidence_attested: true,
          evidence_digest: result.evidence_digest,
        });
      manifest.push({
        id: result.assessment.id,
        barangay: name,
        status: stage,
        version: result.assessment.version,
        file_id: file.id,
        sha256: file.sha256,
      });
    }
    console.log(JSON.stringify({ event_id: event.id, office_id: office.id, owner_person_id: 'viewer', assessments: manifest }, null, 2));
  }
} finally {
  await app.close();
}
