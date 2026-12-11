import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { configurationFixture } from './configuration-fixtures.ts';
import { canonicalFamily } from '../src/modules/evacuees/identity.ts';
import { bootstrap } from '../src/modules/evacuation-planning/service.ts';
import type { SourceData, Proof, Mapping } from '../src/modules/evacuation-planning/schemas.ts';
import type { z } from 'zod';
import { bearer, signIn, PERLITA } from './helpers.ts';
export async function planningFixture(app: FastifyInstance) {
  const first = await configurationFixture(app),
    second = await configurationFixture(app),
    call = first.call,
    citizen = bearer(await signIn(app, PERLITA));
  const hh = await call('GET', '/citizen/household', citizen);
  assert.equal(hh.statusCode, 200, hh.body);
  const familyId = hh.json().family.familyId as string;
  let identity = await canonicalFamily(app.deps.store, familyId);
  for (let i = identity.member_ids.length; i < 3; i++) {
    const q = await call('POST', '/citizen/family-members', citizen, {
      full_name: 'Synthetic planning member ' + i,
      relationship: 'Sibling',
      birthdate: '2001-01-0' + (i + 1),
    });
    assert.equal(q.statusCode, 201, q.body);
  }
  identity = await canonicalFamily(app.deps.store, familyId);
  const own = await call('GET', '/citizen/household/vulnerability', citizen);
  assert.equal(own.statusCode, 200, own.body);
  const none = { status: 'none' as const, help: '' };
  const members = identity.member_ids.map((individual_id, i) => ({
    individual_id,
    medical: none,
    assisted: none,
    mobility:
      i === 1
        ? { status: 'required' as const, help: 'SYNTHETIC ramp comparison' }
        : i === 2
          ? { status: 'unknown' as const, help: '' }
          : none,
    senior: 'unknown' as const,
    pwd: 'unknown' as const,
    infant: 'unknown' as const,
  }));
  const changed = await call('PATCH', '/citizen/household/vulnerability', citizen, { expected_version: own.json().state.version, members });
  assert.equal(changed.statusCode, 200, changed.body);
  identity = await canonicalFamily(app.deps.store, familyId);
  const needs = await app.deps.store.repo(C.vulnerability).findOne({ family_id: familyId });
  assert.ok(needs);
  const extra = {
    ...second.inventory,
    rooms: [...second.inventory.rooms, { ...second.inventory.rooms[0]!, id: randomUUID(), name: 'SYNTHETIC accessible room' }],
  };
  const inv = await call('POST', second.configPath + '/inventory', first.sa, {
    client_uuid: randomUUID(),
    expected_version: 3,
    profile_revision: 1,
    inventory: extra,
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  const actors = [];
  for (const [person, role, privateAccess] of [
    ['viewer', 'planner', true],
    ['mswdo2', 'receiver', true],
    ['treasurer1', 'limited', false],
    ['tawadtreas', 'denied', true],
  ] as const) {
    const actions = privateAccess ? ['View', 'View planning private', 'Compare evacuation plans'] : ['View'];
    const grant = await call('PUT', '/staff/users/' + person + '/grants', first.sa, {
      scope: role === 'denied' ? ['Tawad'] : 'lgu',
      tabs: {
        sakuna: {
          subs: ['evacuation-planning', 'evacuee-monitoring', 'centre-configuration'],
          items: {
            'Evacuation planning': actions,
            'Evacuee monitoring': [
              'View',
              ...(privateAccess ? ['Register evacuees', 'View evacuee needs'] : []),
              ...(role === 'receiver' ? ['Receive evacuation'] : []),
            ],
            'Centre configuration': [
              'View',
              ...(privateAccess ? ['View private configuration evidence', 'View configuration history'] : []),
            ],
          },
        },
      },
    });
    assert.equal(grant.statusCode, 200, grant.body);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: person });
    assert.ok(profile);
    const acl = await call('PUT', '/staff/evacuation-office-access/' + profile.id, first.sa, {
      expected_version: (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: profile.person_id }))?.version ?? 0,
      office_ids: [office.id],
      receiving_centre_ids: role === 'receiver' ? [second.id] : [],
    });
    assert.equal(acl.statusCode, 200, acl.body);
    actors.push({
      person,
      role,
      user: profile.user_id,
      profile_id: profile.id,
      headers: bearer(await signIn(app, person + '@milagros-admin.test')) as Record<string, string>,
    });
  }
  const A = actors[0]!,
    D = actors[1]!,
    limited = actors[2]!,
    denied = actors[3]!;
  const effective = new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
    expires = new Date(app.deps.clock.now().getTime() + 86400000).toISOString();
  const proof = (purpose: z.infer<typeof Proof>['purpose']): z.infer<typeof Proof> => ({
    purpose,
    source: 'NEW SYNTHETIC planning fixture; no real qualification',
    source_revision: 'SYNTHETIC-P-1',
    configured: true,
    qualification: 'synthetic_only',
    effective,
    expires,
    revoked: false,
  });
  const centre = async (f: typeof first, rooms: typeof first.inventory.rooms) => {
    const c = await app.deps.store.repo(C.centreConfigurations).require(f.configurationId);
    return {
      centre_id: f.id,
      configuration_id: f.configurationId,
      profile_revision: 1,
      configuration_version: c.version,
      dependency_revision: c.dependency_revision,
      limit: 12,
      baseline: { present: 0, reserved: 0 },
      rooms: rooms.map((r, i) => ({
        room_id: r.id,
        limit: 6,
        accessible: i === 1,
        medical_support: false,
        assisted_support: false,
        baseline: { present: 0, reserved: 0 },
      })),
    };
  };
  const original: z.infer<typeof SourceData> = {
    fixture_key: 'S05-S06-P-NEW-SYNTHETIC-ONLY',
    unit: 'people',
    label: 'Configured NEW SYNTHETIC arrival comparison',
    family_id: familyId,
    family_barangay_id: identity.barangay_id,
    identity_fingerprint: identity.fingerprint,
    needs_revision: needs.dependency_revision,
    office_id: office.id,
    capacity: proof('synthetic_planning_capacity'),
    baseline_provenance: proof('synthetic_planning_baseline'),
    eligibility: proof('synthetic_planning_eligibility'),
    centres: [await centre(first, first.inventory.rooms), await centre(second, extra.rooms)],
    member_states: identity.member_ids.map((member_id) => ({ member_id, state: 'not_present', placement: null })),
    receiver: { user_id: D.user, person_id: D.person, centre_id: second.id, proof: proof('synthetic_planning_receiver') },
    reservation: null,
  };
  const source = await app.deps.store.run((tx) => bootstrap({ server: app }, tx, original));
  const root = '/staff/evacuation-planning';
  const request = (method: string, path: string, actor = A, body?: unknown) => call(method, root + path, actor.headers, body);
  const mapping = (i = 0, dest = 0): z.infer<typeof Mapping> => ({
    member_id: identity.member_ids[i]!,
    source: null as { centre_id: string; room_id: string } | null,
    destination: { centre_id: second.id, room_id: extra.rooms[dest]!.id },
  });
  async function variant(
    kind:
      | 'source_present'
      | 'reserved'
      | 'in_transit'
      | 'expired_hold'
      | 'zero_room'
      | 'shared_low'
      | 'shared_unknown'
      | 'unknown'
      | 'source_lost'
      | 'receiver_lost'
      | 'receive_zero_room'
      | 'receive_reduced_room'
      | 'receive_reduced_centre'
      | 'reserved_zero_limits',
  ) {
    const value = structuredClone(original);
    value.label = 'NEW SYNTHETIC ' + kind;
    if (kind === 'unknown') {
      value.capacity.configured = false;
      value.centres.forEach((c) => {
        c.limit = null;
        c.baseline = { present: null, reserved: null };
        c.rooms.forEach((r) => {
          r.limit = null;
          r.baseline = { present: null, reserved: null };
        });
      });
    }
    if (kind === 'zero_room') value.centres[1]!.rooms[0]!.limit = 0;
    if (kind === 'shared_low') value.centres[1]!.limit = 0;
    if (kind === 'shared_unknown') value.centres[1]!.limit = null;
    if (kind === 'source_lost') value.capacity.revoked = true;
    if (kind === 'receiver_lost') value.receiver.proof.revoked = true;
    if (
      [
        'source_present',
        'reserved',
        'in_transit',
        'expired_hold',
        'receiver_lost',
        'receive_zero_room',
        'receive_reduced_room',
        'receive_reduced_centre',
        'reserved_zero_limits',
      ].includes(kind)
    ) {
      const transit = [
          'in_transit',
          'expired_hold',
          'receiver_lost',
          'receive_zero_room',
          'receive_reduced_room',
          'receive_reduced_centre',
        ].includes(kind),
        count = kind === 'source_present' ? 2 : 1;
      value.member_states.forEach((m, i) => {
        if (i < count) {
          m.state = transit ? 'in_transit' : 'present';
          m.placement = transit ? null : { centre_id: first.id, room_id: first.inventory.rooms[0]!.id };
        }
      });
      value.centres[0]!.baseline.present = transit ? 0 : count;
      value.centres[0]!.rooms[0]!.baseline.present = transit ? 0 : count;
      if (kind !== 'source_present') {
        value.centres[1]!.baseline.reserved = 1;
        value.centres[1]!.rooms[0]!.baseline.reserved = 1;
        value.reservation = {
          id: randomUUID(),
          member_ids: [identity.member_ids[0]!],
          source: { centre_id: first.id, room_id: first.inventory.rooms[0]!.id },
          destination: { centre_id: second.id, room_id: extra.rooms[0]!.id },
          state: transit ? 'in_transit' : 'reserved',
          expires_at: kind === 'expired_hold' ? new Date(app.deps.clock.now().getTime() - 1).toISOString() : expires,
        };
      }
    }
    if (kind === 'receive_zero_room') value.centres[1]!.rooms[0]!.limit = 0;
    if (kind === 'receive_reduced_room' || kind === 'receive_reduced_centre') {
      value.centres[1]!.baseline.present = 2;
      value.centres[1]!.rooms[0]!.baseline.present = 2;
      if (kind === 'receive_reduced_room') value.centres[1]!.rooms[0]!.limit = 2;
      else value.centres[1]!.limit = 2;
    }
    if (kind === 'reserved_zero_limits') {
      value.centres[1]!.rooms[0]!.limit = 0;
      value.centres[1]!.limit = 0;
    }
    return app.deps.store.run((tx) => bootstrap({ server: app }, tx, value));
  }
  return {
    ...first,
    second,
    extra,
    identity,
    needs,
    office,
    actors,
    A,
    D,
    limited,
    denied,
    source,
    original,
    root,
    request,
    mapping,
    variant,
  };
}
