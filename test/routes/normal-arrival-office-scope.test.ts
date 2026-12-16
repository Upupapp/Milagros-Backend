import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { actions } from '../../src/modules/centre-readiness/basis.ts';
import { CONTRACT, Options, Outcome } from '../../src/modules/normal-arrival/schemas.ts';

/**
 * H-1: a centre that holds one office's family must not block another office's evacuation officer from placing their
 * own family, and must not show that officer the other family's names or support needs. All data is synthetic.
 */
describe('Placement counts across evacuation offices (H-1)', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalArrivalFixture>>, clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    f = await normalArrivalFixture(app);
  });
  afterEach(() => app.close());

  /** MDRRMO family present (by the fixture's MDRRMO-office operator); a MSWDO-office officer registers a MSWDO family. */
  async function twoOffices() {
    const mdrrmoFamily = await f.arrive([f.memberIds[0]!]);
    assert.equal(mdrrmoFamily.outcome.original.office_id, f.office.id);
    const mswdo = await app.deps.store.repo(C.offices).findOne({ key: 'mswdo' });
    assert.ok(mswdo);
    assert.notEqual(mswdo.id, f.office.id);
    let r = await f.call('PUT', '/staff/users/mswdo2/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['centre-readiness', 'evacuee-monitoring'],
          items: {
            'Centre readiness': actions,
            'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs'],
          },
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' });
    assert.ok(profile);
    r = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'mswdo2' }))?.version ?? 0,
      office_ids: [mswdo.id],
      receiving_centre_ids: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    const officer = await f.login('mswdo2@milagros-admin.test');
    const who = await verifiedCitizen(app, { first: 'OfficeScope', last: 'Synthetic', mobile: '09175556677', barangay: 'Tawad' }),
      citizen = await f.login(who.email, 'Sample-Pass1');
    const household = await f.call('GET', '/citizen/household', citizen);
    assert.equal(household.statusCode, 200, household.body);
    const familyId = household.json().family.familyId as string;
    r = await f.call('GET', '/staff/families/' + familyId + '/vulnerability', f.sa);
    assert.equal(r.statusCode, 200, r.body);
    const needs = r.json().state;
    r = await f.call('PATCH', '/staff/families/' + familyId + '/vulnerability', f.sa, {
      expected_version: needs.version,
      members: needs.members.map((m: object) => ({
        ...m,
        medical: { status: 'none', help: '' },
        mobility: { status: 'none', help: '' },
        assisted: { status: 'none', help: '' },
      })),
      source: 'SYNTHETIC normal API known needs',
    });
    assert.equal(r.statusCode, 200, r.body);
    const key = () => ({ contract: CONTRACT, client_uuid: randomUUID(), attempt_id: randomUUID() });
    r = await f.call('POST', f.root + '/registry', officer, { ...key(), family_id: familyId, office_id: mswdo.id });
    assert.equal(r.statusCode, 200, r.body);
    const registered = Outcome.parse(r.json()),
      aggregateId = registered.original.aggregate_id,
      memberIds = registered.current.display.members.map((m) => m.member_id);
    const options = (ids = [memberIds[0]!]) =>
      f.call('GET', f.root + '/aggregates/' + aggregateId + '/options?member_ids=' + ids.join(',') + '&limit=20', officer);
    const mdrrmoMembers = f.registered.current.display.members,
      mdrrmoAggregate = f.aggregateId;
    return { mswdo, officer, key, familyId, aggregateId, memberIds, options, mdrrmoMembers, mdrrmoAggregate };
  }
  /** Nothing that identifies the MDRRMO family, or describes its support needs, may appear in a body the officer gets. */
  function assertNoMdrrmoIdentity(body: string, o: Awaited<ReturnType<typeof twoOffices>>) {
    for (const m of o.mdrrmoMembers) {
      assert.equal(body.includes(m.member_id), false, 'member id leaked');
      assert.equal(body.includes(m.name), false, 'member name leaked: ' + m.name);
    }
    for (const v of [f.familyId, o.mdrrmoAggregate, 'identity_key', '"label":"' + o.mdrrmoMembers[0]!.name])
      assert.equal(body.includes(v), false, 'leaked ' + v);
  }

  it('the check-in search says who is already checked in; another office’s family reads registered, with nothing more (16 Dec 2026)', async () => {
    const o = await twoOffices(),
      mswdo = (await app.deps.store.repo(C.offices).findOne({ key: 'mswdo' }))!;
    const find = async (family: string, office: string, headers: Record<string, string>) => {
      const r = await f.call('GET', `/staff/evacuation-family-identities/${family}?office_id=${office}`, headers);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().registration;
    };
    // The Super Admin works in every office: the record, and the one member checked in.
    assert.deepEqual(await find(f.familyId, f.office.id, f.sa), { id: o.mdrrmoAggregate, present_member_ids: [f.memberIds[0]] });
    // The MSWDO officer is told it is registered, not where its record or its people are.
    assert.deepEqual(await find(f.familyId, mswdo.id, o.officer), { id: null, present_member_ids: [] });
    const own = (await app.deps.store.repo(C.evacuationFamilies).require(o.aggregateId)).family_id;
    assert.deepEqual(await find(own, mswdo.id, o.officer), { id: o.aggregateId, present_member_ids: [] });
    const name = (await app.deps.store.repo(C.families).require(f.familyId)).family_name;
    const page = await f.call('GET', `/staff/evacuation-family-identities?office_id=${f.office.id}&q=${encodeURIComponent(name)}`, f.sa);
    assert.equal(page.json().items.find((x: { family_id: string }) => x.family_id === f.familyId).registration.id, o.mdrrmoAggregate);
    // The center's page names the families inside, beside what is approved and not in it.
    const view = await f.call('GET', '/staff/centre-readiness/' + f.id, f.sa);
    const people = f.registered.current.display.members;
    assert.ok(people.length > 1, 'the family needs someone who is not checked in');
    assert.deepEqual(view.json().families_inside, [
      {
        aggregate_id: o.mdrrmoAggregate,
        family_id: f.familyId,
        family_name: name,
        members: people.length,
        not_checked_in: people.filter((m) => m.member_id !== f.memberIds[0]).map((m) => m.name),
      },
    ]);
    assert.equal(view.json().applicability.available, true, view.body);
  });

  it("MSWDO officer gets arrival options and places their own family at a centre that holds a MDRRMO family, without that family's names or needs", async () => {
    const o = await twoOffices(),
      r = await o.options();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, o);
    const value = Options.parse(r.json()),
      centre = value.items.find((c) => c.centre_id === f.id);
    assert.ok(centre, r.body);
    assert.equal(centre.available, true, r.body);
    assert.deepEqual(centre.reasons, []);
    assert.equal(centre.person_limit, f.material.centre_limit);
    assert.equal(centre.counts?.present, 1);
    assert.equal(centre.counts?.present_families, 1);
    assert.equal(centre.counts?.reserved, 0);
    const room = centre.rooms.find((x) => x.room_id === f.inventory.rooms[0]!.id);
    assert.ok(room?.selection, r.body);
    assert.equal(room.present, 1);
    assert.equal(room.present_families, 1);
    assert.equal(room.reserved, 0);
    assert.equal(room.person_limit, f.material.rooms[0]!.limit);
    // Only the officer's own family is named; its selected needs are the only needs in the body.
    assert.deepEqual(value.members.map((m) => m.member_id).sort(), [...o.memberIds].sort());
    assert.deepEqual(
      value.selected_needs.map((n) => n.member_id),
      [o.memberIds[0]],
    );
    // The whole arrival goes through: draft, attestation, arrival, then the counter holds both offices' families.
    let out = await f.call('POST', f.root + '/drafts', o.officer, {
      ...o.key(),
      aggregate_id: o.aggregateId,
      expected_version: room.selection.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: room.selection,
    });
    assert.equal(out.statusCode, 200, out.body);
    assertNoMdrrmoIdentity(out.body, o);
    const d = Outcome.parse(out.json()).original;
    out = await f.call('POST', f.root + '/confirmations', o.officer, {
      ...o.key(),
      aggregate_id: o.aggregateId,
      draft_id: d.draft_id,
      expected_draft_version: d.draft_version,
      selection_hash: d.selection_hash,
      physical_confirmed: true,
      manual_source: 'SYNTHETIC in-person manual attestation',
    });
    assert.equal(out.statusCode, 200, out.body);
    const c = Outcome.parse(out.json()).original;
    out = await f.call('POST', f.root + '/arrivals', o.officer, {
      ...o.key(),
      aggregate_id: o.aggregateId,
      expected_version: c.aggregate_version,
      draft_id: c.draft_id,
      expected_draft_version: c.draft_version,
      confirmation_id: c.confirmation_id,
      selection_hash: c.selection_hash,
    });
    assert.equal(out.statusCode, 200, out.body);
    assertNoMdrrmoIdentity(out.body, o);
    const counter = (await app.deps.store.repo(C.readinessCounters).findOne({ centre_id: f.id }))!;
    assert.equal(counter.counts.present, 2);
    assert.equal(counter.counts.present_families, 2);
    // The counter written by the MSWDO officer is the one the full private basis derives, so readiness stays reconciled.
    const full = await f.read(f.sa);
    assert.ok(full.basis);
    assert.equal(full.basis.population_hash, counter.population_hash);
    assert.deepEqual(full.basis.counts, counter.counts);
    assert.equal(full.applicability.available, true, JSON.stringify(full.applicability));
    // Current view and checkout reads are count-only too.
    const now = await f.call('GET', f.root + '/aggregates/' + o.aggregateId, o.officer);
    assert.equal(now.statusCode, 200, now.body);
    assert.equal(now.json().authority.available, true, now.body);
    assertNoMdrrmoIdentity(now.body, o);
    const exit = await f.call('GET', '/staff/normal-checkout/families/' + o.aggregateId + '?contract=S06-CHECKOUT-1', o.officer);
    assert.equal(exit.statusCode, 200, exit.body);
    assert.equal(exit.json().counters_complete, true, exit.body);
    assert.equal(exit.json().counter_reads[0].status, 'current', exit.body);
    assertNoMdrrmoIdentity(exit.body, o);
    const move = await f.call('GET', '/staff/normal-transfer/families/' + o.aggregateId + '?contract=S06-TRANSFER-1', o.officer);
    assert.equal(move.statusCode, 200, move.body);
    assert.equal(move.json().counters_complete, true, move.body);
    assertNoMdrrmoIdentity(move.body, o);
  });

  it("a barangay-scoped officer is not blocked by another family's barangay either, and still needs the centre's own barangay", async () => {
    const o = await twoOffices(),
      centre = await app.deps.store.repo(C.evacuationCentres).require(f.id),
      own = await app.deps.store.repo(C.families).require(o.familyId),
      other = await app.deps.store.repo(C.families).require(f.familyId);
    const name = async (id: string) => (await app.deps.store.repo(C.barangays).require(id)).name,
      ownBarangay = await name(own.barangay_id),
      otherBarangay = await name(other.barangay_id);
    assert.notEqual(otherBarangay, centre.barangay);
    assert.notEqual(otherBarangay, ownBarangay);
    const grant = async (scope: string[]) => {
      const r = await f.call('PUT', '/staff/users/mswdo2/grants', f.sa, {
        scope,
        tabs: {
          sakuna: {
            subs: ['centre-readiness', 'evacuee-monitoring'],
            items: {
              'Centre readiness': actions,
              'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs'],
            },
          },
        },
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await grant([...new Set([centre.barangay!, ownBarangay])]);
    const r = await o.options();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, o);
    const item = Options.parse(r.json()).items.find((c) => c.centre_id === f.id);
    assert.ok(item?.available, r.body);
    assert.equal(item.counts?.present, 1);
    await grant([ownBarangay]);
    const away = Options.parse((await o.options()).json());
    assert.equal(
      away.items.some((c) => c.centre_id === f.id),
      false,
    );
  });

  it("views that show who is in the centre still refuse without the other office's scope", async () => {
    const o = await twoOffices();
    // S05 readiness private view lists present people with labels and needs: still a refusal, not an omission.
    const r = await f.call('GET', '/staff/centre-readiness/' + f.id, o.officer);
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'READINESS_MEMBER_SCOPE');
    assertNoMdrrmoIdentity(r.body, o);
    // And the MDRRMO family itself stays out of the MSWDO officer's reach.
    const other = await f.call('GET', f.root + '/aggregates/' + o.mdrrmoAggregate, o.officer);
    assert.equal(other.statusCode, 403, other.body);
    const otherOptions = await f.call(
      'GET',
      f.root + '/aggregates/' + o.mdrrmoAggregate + '/options?member_ids=' + f.memberIds[1] + '&limit=20',
      o.officer,
    );
    assert.equal(otherOptions.statusCode, 403, otherOptions.body);
  });

  it("an inconsistent index, projection or incomplete index of the other office's family still refuses; no assumed zero", async () => {
    const o = await twoOffices(),
      blocked = async (code: string) => {
        const r = await o.options();
        assert.equal(r.statusCode, 200, r.body);
        assertNoMdrrmoIdentity(r.body, o);
        const centre = Options.parse(r.json()).items.find((c) => c.centre_id === f.id)!;
        assert.equal(centre.available, false, r.body);
        assert.ok(centre.reasons.includes(code), r.body);
        assert.ok(
          centre.rooms.every((x) => !x.selection && x.present === null && x.person_limit === null),
          r.body,
        );
        assert.equal(centre.counts, null);
      };
    const index = (await app.deps.store.repo(C.evacuationStateIndex).findOne({ aggregate_id: o.mdrrmoAggregate }))!;
    await app.deps.store.repo(C.evacuationStateIndex).update(index.id, { state_hash: '0'.repeat(64) }, index.version);
    await blocked('READINESS_INDEX_INCONSISTENT');
    const changed = await app.deps.store.repo(C.evacuationStateIndex).require(index.id);
    await app.deps.store.repo(C.evacuationStateIndex).update(changed.id, { state_hash: index.state_hash }, changed.version);
    assert.equal((await o.options()).statusCode, 200);
    const projection = (await app.deps.store.repo(C.evacuationMembers).findOne({ member_id: f.memberIds[0]! }))!;
    await app.deps.store.repo(C.evacuationMembers).update(projection.id, { room_id: randomUUID() }, projection.version);
    await blocked('READINESS_PROJECTION_MISMATCH');
    const moved = await app.deps.store.repo(C.evacuationMembers).require(projection.id);
    await app.deps.store.repo(C.evacuationMembers).update(moved.id, { room_id: projection.room_id }, moved.version);
    const now = await app.deps.store.repo(C.evacuationStateIndex).require(index.id);
    await app.deps.store.repo(C.evacuationStateIndex).delete(now.id);
    await blocked('READINESS_INDEX_INCOMPLETE');
  });

  it('a centre in the stay history of another family keeps the 500-row history bound in count-only mode; no silent truncation', async () => {
    const o = await twoOffices(),
      store = app.deps.store,
      elsewhere = (await store.repo(C.evacuationCentres).find({})).find((c) => c.id !== f.id)!;
    assert.ok(elsewhere);
    // A past stay of the MDRRMO family at another centre (synthetic history row; the current state and its index are untouched).
    const past = (await store.repo(C.evacuationHistory).find({ where: { aggregate_id: o.mdrrmoAggregate } })).at(-1)!,
      snapshot = structuredClone(await store.repo(C.evacuationFamilies).require(o.mdrrmoAggregate));
    assert.ok(snapshot.state.stays.some((st) => st.placement));
    snapshot.state.stays = snapshot.state.stays.map((st) =>
      st.placement ? { ...st, placement: { ...st.placement, centre_id: elsewhere.id } } : st,
    );
    await store.repo(C.evacuationHistory).insert({
      aggregate_id: past.aggregate_id,
      action: past.action,
      actor_user_id: past.actor_user_id,
      acting_person_id: past.acting_person_id,
      snapshot,
      detail: past.detail,
    });
    assert.equal((await o.options()).statusCode, 200);
    for (let i = await store.repo(C.centreHistory).count({ centre_id: elsewhere.id }); i < 501; i++)
      await store
        .repo(C.centreHistory)
        .insert({ centre_id: elsewhere.id, action: 'SYNTHETIC bound probe', actor_user_id: randomUUID(), snapshot: elsewhere });
    const r = await o.options();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, o);
    const centre = Options.parse(r.json()).items.find((c) => c.centre_id === f.id)!;
    assert.equal(centre.available, false, r.body);
    assert.ok(centre.reasons.includes('READINESS_LOCAL_LIMIT'), r.body);
    assert.equal(centre.counts, null);
  });

  /** Sets the present MDRRMO member's medical need to unknown (only that member, so the MDRRMO family's other members stay known). */
  async function unknownNeed() {
    const needs = (await app.deps.store.repo(C.vulnerability).findOne({ family_id: f.familyId }))!;
    await app.deps.store.repo(C.vulnerability).update(
      needs.id,
      {
        dependency_revision: needs.dependency_revision + 1,
        members: needs.members.map((m) =>
          m.individual_id === f.memberIds[0] ? { ...m, medical: { status: 'unknown' as const, help: '' } } : m,
        ),
      },
      needs.version,
    );
  }
  const draftWith = (headers: Record<string, string>, key: () => object, aggregateId: string, selection: { aggregate_version: number }) =>
    f.call('POST', f.root + '/drafts', headers, {
      ...key(),
      aggregate_id: aggregateId,
      expected_version: selection.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection,
    });

  it("another office's unknown support need blocks the room but is reported to an out-of-scope officer only as a generic code", async () => {
    const o = await twoOffices(),
      before = Options.parse((await o.options()).json()).items.find((c) => c.centre_id === f.id)!.rooms[0]!.selection!;
    await unknownNeed();
    const r = await o.options();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, o);
    const centre = Options.parse(r.json()).items.find((c) => c.centre_id === f.id)!;
    assert.equal(centre.available, false, r.body);
    assert.deepEqual(centre.reasons, ['ARRIVAL_UNAVAILABLE']);
    assert.ok(centre.rooms.every((x) => !x.selection));
    const draft = await draftWith(o.officer, o.key, o.aggregateId, before);
    assert.equal(draft.statusCode, 409, draft.body);
    assert.equal(draft.json().error.code, 'ARRIVAL_UNAVAILABLE', draft.body);
    assert.deepEqual(draft.json().error.details.reason.reasons, ['ROOM_SUPPORT_REVIEW_REQUIRED'], draft.body);
    for (const code of ['PERSON_NEEDS_UNKNOWN', 'PERSON_SUPPORT_UNAVAILABLE', 'medical'])
      assert.equal(draft.body.includes(code), false, code);
    assertNoMdrrmoIdentity(draft.body, o);
  });

  it('an officer with scope over the family keeps the specific support code', async () => {
    const o = await twoOffices(),
      own = await f.selected([f.memberIds[1]!]),
      before = Options.parse((await o.options()).json()).items.find((c) => c.centre_id === f.id)!.rooms[0]!.selection!;
    await unknownNeed();
    // The MDRRMO-office operator has scope over the MDRRMO family.
    let draft = await draftWith(f.operator, f.key, f.aggregateId, own);
    assert.equal(draft.statusCode, 409, draft.body);
    assert.equal(draft.json().error.code, 'ARRIVAL_UNAVAILABLE', draft.body);
    assert.deepEqual(draft.json().error.details.reason.reasons, ['PERSON_NEEDS_UNKNOWN'], draft.body);
    // So does the MSWDO officer once also assigned to the MDRRMO evacuation office (a synthetic test grant only).
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!,
      acl = (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'mswdo2' }))!;
    const r = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: acl.version,
      office_ids: [o.mswdo.id, f.office.id],
      receiving_centre_ids: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    draft = await draftWith(o.officer, o.key, o.aggregateId, before);
    assert.equal(draft.statusCode, 409, draft.body);
    assert.deepEqual(draft.json().error.details.reason.reasons, ['PERSON_NEEDS_UNKNOWN'], draft.body);
  });
});
