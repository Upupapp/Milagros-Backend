import type { RepositoryFactory } from '../../src/ports/repository.ts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { planningFixture } from '../planning-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import type { Source, Mapping } from '../../src/modules/evacuation-planning/schemas.ts';
import type { z } from 'zod';
const clock = new ManualClock('2026-10-17T01:00:00Z');
describe('S05-S06-P pure nonoperational planning', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof planningFixture>>;
  beforeEach(async () => {
    clock.reset();
    app = await buildDemoApp({ EVAC_PLANNING_SYNTHETIC: 'true' }, { clock });
    f = await planningFixture(app);
  });
  afterEach(() => app.close());
  async function domain() {
    const specs = [
      C.planningSources,
      C.centreConfigurations,
      C.centreConfigCommands,
      C.centreConfigHistory,
      C.centreConfigRefs,
      C.evacuationCentres,
      C.centreHistory,
      C.evacuationMembers,
      C.evacuationFamilies,
      C.evacuationDrafts,
      C.evacuationCommands,
      C.evacuationHistory,
      C.reviewCases,
      C.reviewEvents,
      C.reviewCommands,
      C.vulnerability,
      C.auditLog,
    ];
    return Promise.all(specs.map((s) => app.deps.store.repo(s as typeof C.planningSources).find({})));
  }
  async function compare(source = f.source, intent = 'arrival', mappings: z.infer<typeof Mapping>[] = [f.mapping()], actor = f.A) {
    const before = await domain(),
      q = await f.request('POST', '/compare', actor, { source_id: source.id, family_id: f.identity.family_id, intent, mappings });
    assert.equal(q.statusCode, 200, q.body);
    assert.deepEqual(await domain(), before, 'Pure comparison changed persisted state');
    assert.equal(q.json().physical_operations, 'unavailable');
    assert.equal(q.json().persisted, false);
    return q.json();
  }
  const mappingFor = (s: z.infer<typeof Source>, index = 0) => ({
    ...f.mapping(index),
    source: s.member_states[index]!.placement ?? s.reservation?.source ?? null,
    destination: s.reservation?.destination ?? f.mapping(index).destination,
  });
  it('uses canonical selected needs and real room IDs; unselected required/unknown family members do not block', async () => {
    const q = await compare();
    assert.equal(q.pass, true);
    assert.equal(q.selected.length, 1);
    assert.equal(q.selected[0].mobility, 'none');
    assert.equal('identity_key' in q.selected[0], false);
    assert.equal(q.selected_families, 1);
    assert.equal(q.proposed[1].present, 1);
    assert.equal(q.deltas[0].present, 1);
    assert.equal(q.source.fixture_key, 'S05-S06-P-NEW-SYNTHETIC-ONLY');
    assert.equal(q.real_qualification, 'unavailable');
    const input = await f.request('GET', '/sources/' + f.source.id);
    assert.equal(input.statusCode, 200, input.body);
    assert.equal(input.json().identity.needs_revision, f.needs.dependency_revision);
  });
  it('selected required support checks exact destination room; selected unknown is not none', async () => {
    assert.equal((await compare(f.source, 'arrival', [f.mapping(1)])).pass, false);
    assert.equal((await compare(f.source, 'arrival', [f.mapping(1, 1)])).pass, true);
    const q = await compare(f.source, 'arrival', [f.mapping(2, 1)]);
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('selected_needs_unknown'));
    assert.equal(q.proposed, null);
    assert.equal(q.deltas, null);
  });
  it('zero room/shared unknown/shared reduced limits block positive allocation without modifying baseline', async () => {
    for (const kind of ['zero_room', 'shared_unknown', 'shared_low', 'unknown'] as const) {
      const source = await f.variant(kind),
        q = await compare(source);
      assert.equal(q.pass, false, kind);
      assert.equal(q.proposed, null);
      assert.deepEqual(q.source.centres, source.centres);
    }
  });
  it('reserve keeps source present and adds destination hold only; departure keeps hold and clears source preview', async () => {
    const present = await f.variant('source_present'),
      q = await compare(present, 'reserve', [mappingFor(present)]);
    assert.equal(q.pass, true);
    assert.equal(q.proposed[0].present, 2);
    assert.equal(q.proposed[1].reserved, 1);
    const reserved = await f.variant('reserved'),
      d = await compare(reserved, 'depart', [mappingFor(reserved)]);
    assert.equal(d.pass, true);
    assert.equal(d.proposed[0].present, 0);
    assert.equal(d.proposed[1].reserved, 1);
    assert.equal(d.proposed_selected_state, 'in_transit');
    assert.equal(d.proposed_reservation_state, 'in_transit');
  });
  it('receipt needs actual fixed receiver AND Receive action/assignment; planner cannot spoof actor flags', async () => {
    const source = await f.variant('in_transit'),
      m = [mappingFor(source)];
    const denied = await compare(source, 'receive', m);
    assert.equal(denied.pass, false);
    assert.ok(denied.reasons.includes('actual_designated_receiver_and_receive_action_required'));
    const accepted = await compare(source, 'receive', m, f.D);
    assert.equal(accepted.pass, true);
    assert.equal(accepted.proposed[1].present, 1);
    assert.equal(accepted.proposed[1].reserved, 0);
    const q = await f.request('POST', '/compare', f.A, {
      source_id: source.id,
      family_id: f.identity.family_id,
      intent: 'receive',
      mappings: m,
      receiver_user_id: f.D.user,
    });
    assert.equal(q.statusCode, 400);
  });
  it('receipt rechecks CURRENT zero/reduced room AND centre constraints even though reservation exists', async () => {
    for (const constraint of ['zero_room', 'reduced_room', 'reduced_centre']) {
      let source = await f.variant('in_transit');
      const centres = structuredClone(source.centres);
      if (constraint === 'zero_room') centres[1]!.rooms[0]!.limit = 0;
      else {
        centres[1]!.baseline.present = 2;
        centres[1]!.rooms[0]!.baseline.present = 2;
        if (constraint === 'reduced_room') centres[1]!.rooms[0]!.limit = 2;
        else centres[1]!.limit = 2;
      }
      source = await app.deps.store.repo(C.planningSources).update(source.id, { centres }, source.version);
      const q = await compare(source, 'receive', [mappingFor(source)], f.D);
      assert.equal(q.pass, false, constraint);
      assert.equal(q.proposed, null);
      assert.equal(q.deltas, null);
      assert.equal(q.source.reservation.state, 'in_transit');
      assert.equal(q.source.centres[1].baseline.reserved, 1);
    }
  });
  it('negative predeparture cancel/checkout do not require destination room or centre positive capacity', async () => {
    let reserved = await f.variant('reserved');
    const centres = structuredClone(reserved.centres);
    centres[1]!.limit = 0;
    centres[1]!.rooms[0]!.limit = 0;
    reserved = await app.deps.store.repo(C.planningSources).update(reserved.id, { centres }, reserved.version);
    const cancel = await compare(reserved, 'cancel', [mappingFor(reserved)]);
    assert.equal(cancel.pass, true);
    assert.equal(cancel.proposed[0].present, 1);
    assert.equal(cancel.proposed[1].reserved, 0);
    const present = await f.variant('source_present'),
      checkout = await compare(present, 'checkout', [{ ...mappingFor(present), destination: null }]);
    assert.equal(checkout.pass, true);
    assert.equal(checkout.proposed[0].present, 1);
    assert.equal(checkout.proposed_selected_state, 'departed');
  });
  it('expired departed holds stay unresolved; cancel cannot fabricate return and checkout cannot release active hold', async () => {
    const expired = await f.variant('expired_hold');
    for (const intent of ['receive', 'cancel']) {
      const q = await compare(expired, intent, [mappingFor(expired)], f.D);
      assert.equal(q.pass, false);
      assert.ok(q.reasons.includes('expired_hold_unresolved_no_release_or_return'));
      assert.equal(q.deltas, null);
      assert.equal(q.source.reservation.state, 'in_transit');
    }
    const reserved = await f.variant('reserved'),
      q = await compare(reserved, 'checkout', [{ ...mappingFor(reserved), destination: null }]);
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('active_transfer_blocks_checkout'));
  });
  it('selection and source/destination mapping must exactly match reservation, never inferred from counts', async () => {
    const source = await f.variant('reserved');
    const wrong = { ...mappingFor(source), destination: f.mapping(0, 1).destination };
    for (const maps of [[wrong], [mappingFor(source), mappingFor(source, 1)]]) {
      const q = await compare(source, 'depart', maps);
      assert.equal(q.pass, false);
      assert.ok(q.reasons.some((r: string) => r.startsWith('reservation_')));
    }
  });
  it('arrival cannot duplicate present or reserved/in-transit selected members', async () => {
    for (const kind of ['source_present', 'reserved', 'in_transit'] as const) {
      const source = await f.variant(kind),
        q = await compare(source, 'arrival', [mappingFor(source)]);
      assert.equal(q.pass, false);
      assert.ok(q.reasons.includes('arrival_already_present_or_reserved'));
    }
  });
  it('strict 31-member bound, duplicates, foreign member and missing destination mapping fail closed', async () => {
    const base = { source_id: f.source.id, family_id: f.identity.family_id, intent: 'arrival', mappings: [f.mapping()] };
    for (const mappings of [Array.from({ length: 32 }, () => f.mapping()), [f.mapping(), f.mapping()]])
      assert.equal((await f.request('POST', '/compare', f.A, { ...base, mappings })).statusCode, 400);
    assert.equal(
      (await f.request('POST', '/compare', f.A, { ...base, mappings: [{ ...f.mapping(), member_id: randomUUID() }] })).statusCode,
      403,
    );
    assert.equal((await compare(f.source, 'arrival', [{ ...f.mapping(), destination: null }])).pass, false);
  });
  it('needs revision0/unknown and source qualification loss never imply eligibility', async () => {
    const n = await app.deps.store.repo(C.vulnerability).require(f.needs.id);
    await app.deps.store.repo(C.vulnerability).delete(n.id);
    const q = await compare();
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('needs_revision_zero_unknown'));
  });
  it('source identity changes/revert produce different hash and require explicit new comparison', async () => {
    const initial = (await f.request('GET', '/sources/' + f.source.id)).json().identity.source_sha256;
    const row = await app.deps.store.repo(C.planningSources).require(f.source.id);
    await app.deps.store.repo(C.planningSources).update(row.id, { label: 'NEW SYNTHETIC changed' }, row.version);
    const changed = await app.deps.store.repo(C.planningSources).require(row.id);
    await app.deps.store.repo(C.planningSources).update(row.id, { label: row.label }, changed.version);
    const q = await f.request('POST', '/compare', f.A, {
      source_id: f.source.id,
      family_id: f.identity.family_id,
      intent: 'arrival',
      mappings: [f.mapping()],
      expected_source_sha256: initial,
    });
    assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().pass, false);
    assert.ok(q.json().reasons.includes('source_identity_changed'));
  });
  it('limited private needs returns explicit withheld list and denies source/compare; denied scope is filtered before paging', async () => {
    const path = '/sources?office_id=' + f.office.id;
    const limited = await f.request('GET', path, f.limited);
    assert.equal(limited.statusCode, 200, limited.body);
    assert.equal(limited.json().private_fields, 'withheld');
    assert.equal(limited.json().items, null);
    assert.equal((await f.request('GET', '/sources/' + f.source.id, f.limited)).statusCode, 403);
    assert.equal(
      (
        await f.request('POST', '/compare', f.limited, {
          source_id: f.source.id,
          family_id: f.identity.family_id,
          intent: 'arrival',
          mappings: [f.mapping()],
        })
      ).statusCode,
      403,
    );
    const denied = await f.request('GET', path, f.denied);
    assert.equal(denied.statusCode, 200, denied.body);
    assert.deepEqual(denied.json().items, []);
    assert.equal((await f.request('GET', '/sources/' + f.source.id, f.denied)).statusCode, 403);
  });
  it('anonymous/SA/view-as/action loss cannot compare or disclose private inputs', async () => {
    assert.equal((await app.inject({ url: '/api/v1' + f.root + '/context' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/api/v1' + f.root + '/context', headers: f.sa })).statusCode, 403);
    assert.equal(
      (await app.inject({ url: '/api/v1' + f.root + '/context', headers: { ...f.A.headers, 'x-view-as': f.D.person } })).statusCode,
      403,
    );
    const g = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: f.A.profile_id, tab: 'sakuna' });
    assert.ok(g);
    await app.deps.store
      .repo(C.staffGrants)
      .update(g.id, { items: { ...g.items, 'Evacuation planning': ['View', 'View planning private'] } });
    assert.equal(
      (
        await f.request('POST', '/compare', f.A, {
          source_id: f.source.id,
          family_id: f.identity.family_id,
          intent: 'arrival',
          mappings: [f.mapping()],
        })
      ).statusCode,
      403,
    );
  });
  it('mixed selected rooms obey each support rule and one shared person limit', async () => {
    const maps = [f.mapping(0, 0), f.mapping(1, 1)],
      q = await compare(f.source, 'arrival', maps);
    assert.equal(q.pass, true);
    assert.equal(q.selected_persons, 2);
    assert.equal(q.selected_families, 1);
    assert.equal(q.proposed[1].present, 2);
    assert.deepEqual(
      q.proposed[1].rooms.map((r: { present: number }) => r.present),
      [1, 1],
    );
    const centres = structuredClone(f.source.centres);
    centres[1]!.limit = 1;
    const source = await app.deps.store.repo(C.planningSources).update(f.source.id, { centres }, f.source.version);
    assert.ok((await compare(source, 'arrival', maps)).reasons.includes('shared_capacity_exceeded'));
  });
  it('receiver permission, assignment, purpose and validity are independently required', async () => {
    for (const kind of ['permission', 'assignment', 'purpose', 'expired']) {
      let source = await f.variant('in_transit');
      const g = await app.deps.store.repo(C.staffGrants).findOne({ staff_id: f.D.profile_id, tab: 'sakuna' });
      assert.ok(g);
      const acl = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: f.D.person });
      assert.ok(acl);
      if (kind === 'permission')
        await app.deps.store
          .repo(C.staffGrants)
          .update(g.id, { items: { ...g.items, 'Evacuee monitoring': ['View', 'View evacuee needs'] } });
      if (kind === 'assignment') await app.deps.store.repo(C.evacuationAccess).update(acl.id, { receiving_centre_ids: [] });
      if (kind === 'purpose' || kind === 'expired') {
        const receiver = structuredClone(source.receiver);
        if (kind === 'purpose') receiver.proof.purpose = 'synthetic_planning_capacity';
        else receiver.proof.expires = clock.now().toISOString();
        source = await app.deps.store.repo(C.planningSources).update(source.id, { receiver }, source.version);
      }
      const q = await compare(source, 'receive', [mappingFor(source)], f.D);
      assert.equal(q.pass, false, kind);
      assert.ok(q.reasons.includes('receiver_designation_or_assignment_unavailable'));
      await app.deps.store.repo(C.staffGrants).update(g.id, { items: g.items });
      await app.deps.store.repo(C.evacuationAccess).update(acl.id, { receiving_centre_ids: acl.receiving_centre_ids });
    }
  });
  it('historical canonical centre scope precedes selected-needs disclosure', async () => {
    const profile = await app.deps.store.repo(C.staffProfiles).require(f.A.profile_id),
      bar = await app.deps.store.repo(C.barangays).require(f.identity.barangay_id),
      centre = await app.deps.store.repo(C.evacuationCentres).require(f.id);
    await app.deps.store.repo(C.staffProfiles).update(profile.id, { scope: [bar.name, centre.barangay!] });
    const h = (await app.deps.store.repo(C.centreHistory).find({ where: { centre_id: f.id } }))[0]!;
    await app.deps.store.repo(C.centreHistory).update(h.id, { snapshot: { ...h.snapshot, barangay: 'Tawad' } });
    const before = await domain();
    assert.equal((await f.request('GET', '/sources/' + f.source.id)).statusCode, 403);
    assert.equal(
      (
        await f.request('POST', '/compare', f.A, {
          source_id: f.source.id,
          family_id: f.identity.family_id,
          intent: 'arrival',
          mappings: [f.mapping()],
        })
      ).statusCode,
      403,
    );
    assert.deepEqual(await domain(), before);
  });
  it('pure preview never invokes physical authority or consumes a command/confirmation/fence', async () => {
    let calls = 0;
    app.deps.evacuationAuthority = {
      kind: 'unavailable',
      assertScope: async () => {
        calls++;
        throw Error('Unexpected authority call');
      },
      apply: async () => {
        calls++;
        throw Error('Unexpected physical apply');
      },
    };
    assert.equal((await compare()).pass, true);
    await compare();
    assert.equal(calls, 0);
    for (const spec of [C.evacuationMembers, C.evacuationCommands, C.evacuationDrafts, C.reviewCommands])
      assert.equal(await app.deps.store.repo(spec as typeof C.evacuationMembers).count(), 0);
  });
  it('changed canonical needs block stale fixed source rather than silently adopting revision', async () => {
    const old = await app.deps.store.repo(C.vulnerability).require(f.needs.id),
      members = structuredClone(old.members);
    members[0]!.mobility = { status: 'required', help: 'NEW SYNTHETIC need' };
    await app.deps.store.repo(C.vulnerability).update(old.id, { members, dependency_revision: old.dependency_revision + 1 });
    const q = await compare();
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('needs_revision_changed'));
    assert.equal(q.selected[0].mobility, 'required');
  });
  it('claimed presence and reservation require sufficient known baseline counts', async () => {
    let source = await f.variant('reserved');
    const centres = structuredClone(source.centres);
    centres[1]!.baseline.reserved = 0;
    centres[1]!.rooms[0]!.baseline.reserved = 0;
    source = await app.deps.store.repo(C.planningSources).update(source.id, { centres }, source.version);
    assert.ok((await compare(source, 'depart', [mappingFor(source)])).reasons.includes('baseline_reservation_inconsistent'));
    const present = await f.variant('source_present'),
      bad = structuredClone(present.centres);
    bad[0]!.baseline.present = 1;
    bad[0]!.rooms[0]!.baseline.present = 1;
    const invalid = await app.deps.store.repo(C.planningSources).update(present.id, { centres: bad }, present.version);
    assert.ok((await compare(invalid, 'reserve', [mappingFor(invalid)])).reasons.includes('baseline_selected_presence_inconsistent'));
  });
  it('count overflow never produces rounded proposed capacity values', async () => {
    const centres = structuredClone(f.source.centres);
    centres[1]!.limit = Number.MAX_SAFE_INTEGER;
    centres[1]!.baseline.present = Number.MAX_SAFE_INTEGER;
    centres[1]!.rooms[0]!.limit = Number.MAX_SAFE_INTEGER;
    centres[1]!.rooms[0]!.baseline.present = Number.MAX_SAFE_INTEGER;
    const source = await app.deps.store.repo(C.planningSources).update(f.source.id, { centres }, f.source.version);
    const q = await compare(source);
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('count_out_of_range'));
    assert.equal(q.proposed, null);
  });
  it('late token loss during source reread cannot return private comparison or partial effects', async () => {
    const store = app.deps.store,
      run = store.run.bind(store),
      before = await domain(),
      user = await store.repo(C.users).require(f.A.user);
    let reads = 0;
    store.run = (fn) =>
      run(async (tx) =>
        fn({
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.planningSources.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'require')
                      return async (id: string) => {
                        const row = await repo.require(id);
                        if (++reads === 2) await tx.repo(C.users).update(user.id, { token_version: user.token_version + 1 });
                        return row;
                      };
                    const v = Reflect.get(target, key);
                    return typeof v === 'function' ? v.bind(target) : v;
                  },
                })
              : repo;
          },
        } as RepositoryFactory),
      );
    try {
      const q = await f.request('POST', '/compare', f.A, {
        source_id: f.source.id,
        family_id: f.identity.family_id,
        intent: 'arrival',
        mappings: [f.mapping()],
      });
      assert.equal(q.statusCode, 401, q.body);
    } finally {
      store.run = run;
    }
    assert.deepEqual(await domain(), before);
    assert.equal((await store.repo(C.users).require(user.id)).token_version, user.token_version);
  });
  it('fixed source expiry boundary blocks positive comparison without latching or mutating old records', async () => {
    clock.set(f.original.capacity.expires!);
    f.A.headers = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const q = await compare();
    assert.equal(q.pass, false);
    assert.ok(q.reasons.includes('capacity_qualification_unavailable'));
  });
});
it('planning disabled by default and production/nonmock cannot enable fixture capability', async () => {
  const disabled = await buildDemoApp();
  try {
    assert.equal(disabled.config.EVAC_PLANNING_SYNTHETIC, false);
    assert.equal(disabled.deps.evacuationAuthority.kind, 'unavailable');
    assert.equal(await disabled.deps.store.repo(C.planningSources).count(), 0);
    const headers = bearer(await signIn(disabled, 'viewer@milagros-admin.test'));
    assert.equal((await disabled.inject({ url: '/api/v1/staff/evacuation-planning/context', headers })).statusCode, 403);
  } finally {
    await disabled.close();
  }
  await assert.rejects(
    () => buildDemoApp({ NODE_ENV: 'production', AUTH_PROVIDER: 'none', EVAC_PLANNING_SYNTHETIC: 'true' }),
    /Synthetic planning/,
  );
});
