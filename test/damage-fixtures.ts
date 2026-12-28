import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import type { z } from 'zod';
import { C } from '../src/data/collections.ts';
import { manilaDate } from '../src/lib/time.ts';
import { emptyContent, type Bundle } from '../src/modules/damage/schemas.ts';
import type { ContentType } from '../src/modules/damage/schemas.ts';
import { storeUpload } from '../src/modules/files/service.ts';
import { bearer, signIn } from './helpers.ts';
import { staff } from './request-helpers.ts';

/** MDRRMO Staff 1: records and sends damage reports for every office, never validates (owner ruling, 17 Dec 2026). */
export async function damageSender(app: FastifyInstance): Promise<Record<string, string>> {
  return bearer(await signIn(app, staff('mdrrmo1')));
}

/** The office damageFixture files under: one with a role of its own, as the planning office has none (Kim, 27 Dec 2026). */
export async function damageOffice(app: FastifyInstance) {
  const staffed = new Set((await app.deps.store.repo(C.roles).all({})).map((r) => r.office));
  return (await app.deps.store.repo(C.offices).all({})).find((o) => staffed.has(o.name))!;
}

export async function damageFixture(
  app: FastifyInstance,
  sa: Record<string, string>,
  stage: 'draft' | 'submitted' | 'validated' = 'draft',
  patch: Partial<ContentType> = {},
  place = 'Tawad',
) {
  const call = async (method: 'POST' | 'GET', url: string, payload?: unknown, headers = sa) => {
    const r = await app.inject({ method, url: `/api/v1${url}`, headers, ...(payload ? { payload } : {}) });
    assert.ok(r.statusCode === 200 || r.statusCode === 201, r.body);
    return r.json();
  };
  const event = await call('POST', '/staff/damage-events', {
    client_uuid: randomUUID(),
    name: `Synthetic assessment ${randomUUID()}`,
    started_on: manilaDate(app.deps.clock.now()),
    source: 'Synthetic audit fixture',
  });
  const barangay = (await app.deps.store.repo(C.barangays).findOne({ name: place }))!;
  const office = await damageOffice(app);
  const user =
    (await app.deps.store.repo(C.users).findOne({ email: 'sa@milagros.local' })) ??
    (await app.deps.store
      .repo(C.users)
      .findOne({ id: (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'sa' }))!.user_id }))!;
  const pdf = await PDFDocument.create();
  pdf.addPage([100, 100]);
  const bytes = Buffer.from(await pdf.save());
  const file = await storeUpload(app.deps, { user, account: null }, 'damage_evidence', bytes, 'synthetic.pdf');
  const data = {
    ...emptyContent(),
    observed_at: app.deps.clock.now().toISOString(),
    source: 'Synthetic observation',
    method: 'Synthetic field assessment',
    evidence_ids: [file.id],
    ...patch,
  };
  let b = (await call('POST', '/staff/damage-assessments', {
    client_uuid: randomUUID(),
    event_id: event.id,
    barangay_id: barangay.id,
    office_id: office.id,
    data,
  })) as z.infer<typeof Bundle>;
  const path = `/staff/damage-assessments/${b.assessment.id}`;
  // Live test 24 Dec 2026 (C1.7): the sender can't validate or return their own report, so MDRRMO Staff 1 sends it and
  // the caller (usually the Super Admin) can then decide it.
  if (stage !== 'draft')
    b = (await call(
      'POST',
      `${path}/submit`,
      { client_uuid: randomUUID(), expected_version: b.assessment.version, source: 'Synthetic submit' },
      await damageSender(app),
    )) as typeof b;
  if (stage === 'validated')
    b = (await call('POST', `${path}/validate`, {
      client_uuid: randomUUID(),
      expected_version: b.assessment.version,
      source: 'Synthetic review',
      evidence_attested: true,
      evidence_digest: b.evidence_digest,
    })) as typeof b;
  return { b, path, bytes, file, event, barangay, office };
}
