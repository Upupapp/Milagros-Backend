import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { configurationFixture } from './configuration-fixtures.ts';
import { canonicalFamily } from '../src/modules/evacuees/identity.ts';
import { bootstrap } from '../src/modules/synthetic-arrivals/service.ts';
import { actions } from '../src/modules/synthetic-arrivals/schemas.ts';
import type { CommandType, FieldsType } from '../src/modules/synthetic-arrivals/schemas.ts';
import { bearer, signIn, PERLITA } from './helpers.ts';
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export async function arrivalFixture(app: FastifyInstance, email = PERLITA, password = 'demo') {
  const f = await configurationFixture(app),
    citizen = bearer(await signIn(app, email, password)),
    hh = await f.call('GET', '/citizen/household', citizen);
  assert.equal(hh.statusCode, 200, hh.body);
  const familyId = hh.json().family.familyId as string;
  let identity = await canonicalFamily(app.deps.store, familyId);
  for (let i = identity.member_ids.length; i < 3; i++) {
    const q = await f.call('POST', '/citizen/family-members', citizen, {
      full_name: 'SYNTHETIC arrival member ' + i,
      relationship_to_head: 'Sibling',
      birthdate: '2002-01-0' + (i + 1),
    });
    assert.equal(q.statusCode, 201, q.body);
  }
  identity = await canonicalFamily(app.deps.store, familyId);
  const own = await f.call('GET', '/citizen/household/vulnerability', citizen),
    none = { status: 'none' as const, help: '' },
    n = await f.call('PATCH', '/citizen/household/vulnerability', citizen, {
      expected_version: own.json().state.version,
      members: identity.member_ids.map((individual_id, i) => ({
        individual_id,
        medical: none,
        assisted: none,
        mobility: i === 1 ? { status: 'required', help: 'SYNTHETIC mobility support' } : i === 2 ? { status: 'unknown', help: '' } : none,
        senior: 'unknown',
        pwd: 'unknown',
        infant: 'unknown',
      })),
    });
  assert.equal(n.statusCode, 200, n.body);
  const inventory = {
      ...f.inventory,
      rooms: [...f.inventory.rooms, { ...f.inventory.rooms[0]!, id: randomUUID(), name: 'SYNTHETIC accessible arrival room' }],
    },
    inv = await f.call('POST', f.configPath + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 3,
      profile_revision: 1,
      inventory,
    });
  assert.equal(inv.statusCode, 200, inv.body);
  const config = await app.deps.store.repo(C.centreConfigurations).require(f.configurationId),
    centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
    office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  assert.ok(centre.profile_state);
  const profile = centre.profile_state;
  const proof = (purpose: 'synthetic_arrival_capacity' | 'synthetic_arrival_eligibility' | 'synthetic_arrival_baseline') => ({
    purpose,
    qualification: 'synthetic_only' as const,
    source: 'NEW SYNTHETIC rehearsal only; no real qualification or occupancy',
    revision: 'S06-A-NEW-1',
    effective: new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
    expires: new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
    revoked: false,
  });
  const source = await app.deps.store.run((tx) =>
    bootstrap({ server: app }, tx, {
      fixture_key: 'S06-A-NEW-SYNTHETIC-ONLY',
      unit: 'people',
      office_id: office.id,
      centre_id: centre.id,
      configuration_id: config.id,
      profile_revision: profile.content_revision,
      configuration_version: config.version,
      dependency_revision: config.dependency_revision,
      profile_sha256: sha(profile.profile),
      configuration_sha256: sha(config),
      limit: 12,
      rooms: inventory.rooms.map((r, i) => ({ room_id: r.id, limit: 6, mobility: i === 1, medical: false, assisted: false })),
      capacity: proof('synthetic_arrival_capacity'),
      eligibility: proof('synthetic_arrival_eligibility'),
      baseline: proof('synthetic_arrival_baseline'),
    }),
  );
  const people = [];
  for (const [person, role] of [
    ['viewer', 'operator'],
    ['treasurer1', 'read_only'],
    ['tawadtreas', 'denied'],
  ] as const) {
    const granted = role === 'read_only' ? ['View', 'View arrival private', 'Recover arrival outcomes'] : actions;
    const q = await f.call('PUT', '/staff/users/' + person + '/grants', f.sa, {
      scope: role === 'denied' ? ['Tawad'] : 'lgu',
      tabs: {
        sakuna: {
          subs: ['synthetic-arrival', 'evacuee-monitoring', 'centre-configuration'],
          items: {
            'Synthetic arrival': [...granted],
            'Evacuee monitoring': ['View', 'View evacuee needs'],
            'Centre configuration': ['View', 'View private configuration evidence', 'View configuration history'],
          },
        },
      },
    });
    assert.equal(q.statusCode, 200, q.body);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: person });
    assert.ok(profile);
    const priorAcl = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: person });
    const acl = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: priorAcl?.version ?? 0,
      office_ids: [office.id],
      receiving_centre_ids: [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    people.push({
      person,
      role,
      user_id: profile.user_id,
      profile_id: profile.id,
      headers: bearer(await signIn(app, person + '@milagros-admin.test')),
    });
  }
  const reg = await f.call('POST', '/staff/evacuation-families', f.sa, {
    client_uuid: randomUUID(),
    family_id: familyId,
    office_id: office.id,
  });
  assert.equal(reg.statusCode, 200, reg.body);
  const aggregateId = reg.json().snapshot.id as string,
    actor = people[0]!,
    root = '/staff/synthetic-arrivals',
    context = await f.call('GET', root + '/context', actor.headers);
  assert.equal(context.statusCode, 200, context.body);
  const cohortId = context.json().cohort_id as string;
  const call = (method: string, path: string, body?: unknown, headers = actor.headers) => f.call(method, root + path, headers, body);
  const view = async () => {
    const q = await call('GET', '/families/' + aggregateId + '?cohort_id=' + cohortId);
    assert.equal(q.statusCode, 200, q.body);
    return q.json();
  };
  const fields = async (ids = [identity.member_ids[0]!], room = 0): Promise<FieldsType> => {
    const v = await view(),
      selected = v.sources.find((s: { source: { id: string } }) => s.source.id === source.id);
    assert(selected);
    return {
      aggregate_version: v.aggregate.version,
      source_id: source.id,
      source_version: selected.source.version,
      source_sha256: selected.source_sha256,
      counter_version: selected.counter.version,
      identity_fingerprint: v.identity_fingerprint,
      needs_revision: v.needs_revision,
      member_ids: ids,
      placement: { centre_id: source.centre_id, room_id: source.rooms[room]!.room_id },
    };
  };
  const send = (b: Omit<CommandType, 'cohort_id' | 'client_uuid' | 'aggregate_id'> | Record<string, unknown>) =>
    call('POST', '/commands', { cohort_id: cohortId, client_uuid: randomUUID(), aggregate_id: aggregateId, ...b });
  async function draft(ids?: string[], room = 0) {
    const q = await send({ kind: 'draft_create', fields: await fields(ids, room) });
    assert.equal(q.statusCode, 200, q.body);
    return q.json().original.result.draft;
  }
  async function confirmed(ids?: string[], room = 0) {
    const d = await draft(ids, room),
      q = await send({
        kind: 'confirm',
        draft_id: d.id,
        expected_draft_version: d.version,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC actual local observer attestation; not real arrival',
      });
    assert.equal(q.statusCode, 200, q.body);
    return q.json().original.result.draft;
  }
  return {
    ...f,
    source,
    identity,
    office,
    aggregateId,
    cohortId,
    people,
    actor,
    citizen,
    root,
    call,
    view,
    fields,
    send,
    draft,
    confirmed,
  };
}
