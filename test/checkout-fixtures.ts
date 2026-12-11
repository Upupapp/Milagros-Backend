import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { arrivalFixture } from './arrival-fixtures.ts';
import { C } from '../src/data/collections.ts';
import { bootstrap } from '../src/modules/synthetic-checkouts/service.ts';
import { actions, type FieldsType } from '../src/modules/synthetic-checkouts/schemas.ts';
import { actions as arrivalActions } from '../src/modules/synthetic-arrivals/schemas.ts';
import { bearer, signIn } from './helpers.ts';
export async function checkoutFixture(app: FastifyInstance, email?: string, password?: string) {
  const f = await arrivalFixture(app, email, password);
  for (const [ids, room] of [
    [f.identity.member_ids.slice(0, 1), 0],
    [f.identity.member_ids.slice(1, 2), 1],
  ] as const) {
    const d = await f.confirmed(ids, room),
      q = await f.send({
        kind: 'arrive',
        draft_id: d.id,
        expected_draft_version: d.version,
        expected_aggregate_version: d.aggregate_version,
      });
    assert.equal(q.statusCode, 200, q.body);
  }
  for (const person of f.people) {
    const checkout = person.role === 'read_only' ? ['View', 'View checkout private', 'Recover checkout outcomes'] : actions,
      q = await app.inject({
        method: 'PUT',
        url: '/api/v1/staff/users/' + person.person + '/grants',
        headers: f.sa,
        payload: {
          scope: person.role === 'denied' ? ['Tawad'] : 'lgu',
          tabs: {
            sakuna: {
              subs: ['synthetic-arrival', 'synthetic-checkout', 'evacuee-monitoring', 'centre-configuration'],
              items: {
                'Synthetic checkout': [...checkout],
                'Synthetic arrival': [...arrivalActions],
                'Evacuee monitoring': ['View', 'View evacuee needs'],
                'Centre configuration': ['View', 'View private configuration evidence', 'View configuration history'],
              },
            },
          },
        },
      });
    assert.equal(q.statusCode, 200, q.body);
    person.headers = bearer(await signIn(app, person.person + '@milagros-admin.test'));
  }
  const policy = await app.deps.store.run((tx) =>
    bootstrap({ server: app }, tx, {
      source_id: f.source.id,
      office_id: f.office.id,
      centre_id: f.source.centre_id,
      purpose: 'synthetic_selected_member_checkout',
      qualification: 'synthetic_only',
      provenance: 'NEW independent synthetic checkout policy; no real LGU authority',
      effective: new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
      expires: new Date(app.deps.clock.now().getTime() + 172800000).toISOString(),
      revoked: false,
      grants: f.people.filter((p) => p.role === 'operator').map((p) => ({ actor_user_id: p.user_id, acting_person_id: p.person })),
      trust_revision: 1,
    }),
  );
  const root = '/staff/synthetic-checkouts',
    context = await app.inject({ url: '/api/v1' + root + '/context', headers: f.actor.headers });
  assert.equal(context.statusCode, 200, context.body);
  const cohortId = context.json().cohort_id as string,
    call = (method: string, path: string, body?: unknown, headers: Record<string, string> = f.actor.headers) =>
      app.inject({ method: method as 'GET' | 'POST', url: '/api/v1' + root + path, headers, payload: body as Record<string, unknown> }),
    body = (
      kind: string,
      more: Record<string, unknown> = {},
    ): { cohort_id: string; client_uuid: string; aggregate_id: string; kind: string } & Record<string, unknown> => ({
      cohort_id: cohortId,
      client_uuid: randomUUID(),
      aggregate_id: f.aggregateId,
      kind,
      ...more,
    });
  const view = async () => {
    const q = await call('GET', '/families/' + f.aggregateId + '?cohort_id=' + cohortId);
    assert.equal(q.statusCode, 200, q.body);
    return q.json();
  };
  const fields = async (ids = [f.identity.member_ids[0]!], room = 0): Promise<FieldsType> => {
    const v = await view(),
      s = v.sources.find((s: { source: { id: string } }) => s.source.id === f.source.id);
    return {
      aggregate_version: v.aggregate.version,
      source_id: s.source.id,
      source_version: s.source.version,
      source_sha256: s.source_sha256,
      counter_version: s.counter.version,
      identity_fingerprint: v.identity_fingerprint,
      needs_revision: v.needs_revision,
      needs_sha256: v.needs_sha256,
      mapping_sha256: s.mapping_sha256,
      policy_id: s.policy.id,
      policy_version: s.policy.version,
      policy_trust_revision: s.policy.trust_revision,
      member_ids: ids,
      source_placement: { centre_id: s.source.centre_id, room_id: f.source.rooms[room]!.room_id },
      destination: { status: 'unknown', detail: 'SYNTHETIC explicit resident unknown destination' },
      follow_up: { status: 'refused', detail: 'SYNTHETIC explicit refusal of follow-up detail' },
    };
  };
  const send = (b: ReturnType<typeof body>) => call('POST', '/commands', b),
    draft = async (ids?: string[], room = 0) => {
      const q = await send(body('checkout_draft_create', { fields: await fields(ids, room) }));
      assert.equal(q.statusCode, 200, q.body);
      return q.json().original.result.draft;
    },
    observed = async (ids?: string[], room = 0) => {
      const d = await draft(ids, room),
        q = await send(
          body('checkout_observe', {
            draft_id: d.id,
            expected_draft_version: d.version,
            departure_observed: true,
            manual_source: 'Explicit SYNTHETIC departure observation only',
          }),
        );
      assert.equal(q.statusCode, 200, q.body);
      return q.json().original.result.draft;
    };
  const own = (id: string, headers: Record<string, string> = f.actor.headers) =>
      call('GET', '/commands/' + id + '?cohort_id=' + cohortId, undefined, headers),
    apply = (d: { id: string; version: number; aggregate_version: number }) =>
      body('checkout', { draft_id: d.id, expected_draft_version: d.version, expected_aggregate_version: d.aggregate_version });
  const snapshot = () => Promise.all(Object.values(C).map((spec) => app.deps.store.repo(spec as typeof C.checkoutDrafts).find({})));
  return { ...f, policy, root, cohortId, call, body, view, fields, send, draft, observed, own, apply, snapshot };
}
