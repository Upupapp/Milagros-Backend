import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { damageFixture } from './damage-fixtures.ts';
import type { ContentType } from '../src/modules/damage/schemas.ts';
import { manilaDate } from '../src/lib/time.ts';

export async function reportFixture(app: FastifyInstance, sa: Record<string, string>, sourcePatch: Partial<ContentType> = {}) {
  const source = await damageFixture(app, sa, 'validated', sourcePatch);
  const end = app.deps.clock.now().toISOString();
  const body = {
    client_uuid: randomUUID(),
    event_id: source.event.id,
    kind: 'damage',
    office_ids: [source.office.id],
    barangay_ids: [source.barangay.id],
    from: end,
    through: end,
    cutoff: null,
  };
  const r = await app.inject({ method: 'POST', url: '/api/v1/staff/disaster-reports', headers: sa, payload: body });
  assert.equal(r.statusCode, 201, r.body);
  const role = (await app.deps.store.repo(C.roles).findOne({ office: source.office.name }))!;
  assert.ok(role, 'Synthetic canonical office must have a matching registered role');
  const plan = {
    finding: 'Synthetic exercise finding',
    observed_at: end,
    evidence: 'Synthetic evidence reference; no resident notes',
    owner_role_id: role.id,
    due: manilaDate(app.deps.clock.now()),
    success_measure: 'Record one verifiable exercise outcome',
  };
  return { source, report: r.json(), body, plan };
}
export async function improvementFixture(app: FastifyInstance, sa: Record<string, string>) {
  const f = await reportFixture(app, sa);
  const body = {
    client_uuid: randomUUID(),
    report_id: f.report.id,
    office_id: f.source.office.id,
    barangay_id: f.source.barangay.id,
    plan: f.plan,
  };
  const r = await app.inject({ method: 'POST', url: '/api/v1/staff/report-improvements', headers: sa, payload: body });
  assert.equal(r.statusCode, 201, r.body);
  return { ...f, improvement: r.json(), createBody: body };
}
