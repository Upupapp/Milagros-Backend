import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import type { ReportFieldsType } from '../src/modules/command/schemas.ts';
import { bearer, PERLITA, signIn } from './helpers.ts';

export const commandData = (): ReportFieldsType => ({
  type: 'rescue',
  title: 'Synthetic response exercise',
  reported_urgency: 'high',
  description: 'Synthetic incident exercise; no real emergency or resident data',
  people: null,
  households: 0,
  location: {
    mode: 'manual',
    description: 'Synthetic reported area; not GPS confirmed',
    lat: null,
    lng: null,
    accuracy_m: null,
    observed_at: null,
  },
  relation: { kind: 'none', reported_id: '', source: '' },
  evidence_ids: [],
});
export const resourceData = (office_id: string, barangay_id: string, lead_person_id = 'sa') => ({
  name: 'Synthetic team ' + randomUUID(),
  kind: 'team' as const,
  office_id,
  barangay_ids: [barangay_id],
  lead_person_id,
  member_person_ids: [lead_person_id],
  quantity: 1,
  capabilities: [{ capability: 'general' as const, quantity: 10, unit: 'units' as const }],
  notes: 'Synthetic roster/capability only',
});
export async function commandReviewer(app: FastifyInstance, sa: Record<string, string>, officeId: string) {
  const send = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'PUT', url: '/api/v1' + url, headers: sa, payload });
    assert.equal(r.statusCode, 200, r.body);
  };
  await send('/staff/users/viewer/grants', {
    scope: 'lgu',
    tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': ['View', 'Close', 'Respond'] } } },
  });
  const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
  await send('/staff/command-office-access/viewer', { expected_version: old?.version ?? 0, office_ids: [officeId] });
  return bearer(await signIn(app, 'viewer@milagros-admin.test'));
}
export async function commandFixture(
  app: FastifyInstance,
  sa: Record<string, string>,
  phase: 'received' | 'validated' | 'dispatched' | 'responding' | 'closure_review' | 'closed' = 'received',
  patch: Partial<ReportFieldsType> = {},
) {
  const citizen = bearer(await signIn(app, PERLITA));
  const request = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, payload?: unknown, headers = sa) => {
    const r = await app.inject({ method, url: '/api/v1' + path, headers, ...(payload ? { payload: payload as object } : {}) });
    assert.ok(r.statusCode < 300, r.body);
    return r.json();
  };
  const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
  const body = { client_uuid: randomUUID(), event_id: null, data: { ...commandData(), ...patch } };
  const own = await request('POST', '/citizen/command-reports', body, citizen);
  const path = `/staff/command-incidents/${own.id}`;
  let bundle = await request('GET', path);
  const command = () => ({ client_uuid: randomUUID(), expected_version: bundle.incident.version });
  const triage = {
    decision: 'validate',
    severity: 'high',
    source: 'Synthetic field review',
    notes: 'Synthetic reviewed needs/location/source',
    location_reviewed: true,
    source_checked: true,
    needs_reviewed: true,
    duplicates_checked: true,
    duplicate_of: null,
    requirements: [{ capability: 'general', quantity: 1, unit: 'units' }],
  };
  if (phase !== 'received') bundle = await request('POST', `${path}/verify`, { ...command(), triage });
  let resource = null;
  if (['dispatched', 'responding', 'closure_review', 'closed'].includes(phase)) {
    // Distinct registered synthetic crew avoids double-booking unrelated fixtures in shared audit suites.
    const lead = 'synthetic-crew-' + randomUUID();
    await app.deps.store.run(async (tx) => {
      const user = await tx.repo(C.users).insert({
        auth_uid: lead,
        kind: 'staff',
        email: null,
        mobile: null,
        display_name: 'Synthetic responder',
        person_id: lead,
        disabled_at: null,
        token_version: 0,
        demo: true,
      });
      await tx.repo(C.staffProfiles).insert({
        user_id: user.id,
        person_id: lead,
        display_name: 'Synthetic responder',
        role_title: 'Synthetic response crew',
        role_key: null,
        super_admin: false,
        scope: 'lgu',
      });
      await tx.repo(C.commandAccess).insert({ person_id: lead, office_ids: [office.id] });
    });
    resource = await request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(office.id, bundle.incident.barangay_id, lead),
    });
    resource = await request('POST', `/staff/command-resources/${resource.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: resource.version,
      readiness: {
        state: 'available',
        source: 'Synthetic inspection',
        checked_at: app.deps.clock.now().toISOString(),
        expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    bundle = await request('POST', `${path}/dispatch`, {
      ...command(),
      resources: [{ resource_id: resource.id, expected_version: resource.version, quantity: 1 }],
      lead_person_id: lead,
      instructions: 'Synthetic response exercise',
      suitability_attested: true,
      proposed_destination: 'Proposed only; no centre admission/capacity claim',
    });
  }
  if (['responding', 'closure_review', 'closed'].includes(phase))
    bundle = await request('POST', `${path}/response`, {
      ...command(),
      action: 'assistance_started',
      occurred_at: app.deps.clock.now().toISOString(),
      notes: 'Private synthetic response note',
      people: 0,
      evidence_ids: [],
      public_message: 'Synthetic response update recorded',
    });
  if (['closure_review', 'closed'].includes(phase))
    bundle = await request('POST', `${path}/closure`, {
      ...command(),
      closure: {
        outcome: 'resolved',
        summary: 'Private synthetic resolution',
        people: 0,
        evidence_ids: [],
        exception: 'Synthetic justified evidence exception, no real incident',
        handoff_required: false,
        no_handoff_reason: 'No evacuation or receiving handoff in this exercise',
        followup_owner_person_id: null,
        followup: '',
      },
    });
  let reviewer: Record<string, string> | null = null;
  if (phase === 'closed') {
    reviewer = await commandReviewer(app, sa, office.id);
    bundle = await request(
      'POST',
      `${path}/review`,
      {
        ...command(),
        decision: 'approve',
        reason: 'Independent synthetic review',
        evidence_attested: true,
        evidence_digest: bundle.evidence_digest,
      },
      reviewer,
    );
  }
  return { citizen, office, own, body, path, bundle, resource, reviewer, triage, request };
}
