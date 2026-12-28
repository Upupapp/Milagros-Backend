import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp, bearer, signIn } from '../helpers.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { normalTransferFixture } from '../normal-transfer-fixtures.ts';
import { commandFixture } from '../command-fixtures.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

describe('normal transported incident admission evidence', () => {
  let app: FastifyInstance,
    f: Awaited<ReturnType<typeof normalArrivalFixture>>,
    c: Awaited<ReturnType<typeof commandFixture>>,
    clock: ManualClock,
    original: Awaited<ReturnType<typeof f.arrive>>['outcome']['original'],
    reviewer: Record<string, string>;
  const call = (method: 'GET' | 'POST' | 'PUT', path: string, h: Record<string, string>, body?: unknown) =>
    app.inject({ method, url: '/api/v1' + path, headers: h, ...(body ? { payload: body as object } : {}) });
  const okay = async (method: 'GET' | 'POST' | 'PUT', path: string, h: Record<string, string>, body?: unknown) => {
    const r = await call(method, path, h, body);
    assert.ok(r.statusCode < 300, r.body);
    return r.json();
  };
  async function grantRecorder(command = ['View', 'Respond', 'Close'], scope: 'lgu' | string[] = 'lgu') {
    await okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope,
      tabs: {
        sakuna: {
          subs: ['command-and-response', 'centre-readiness', 'evacuee-monitoring'],
          items: {
            'Command & response': command,
            'Centre readiness': ['View'],
            'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs'],
          },
        },
      },
    });
  }
  async function commandOffice(person: string, ids: string[]) {
    const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: person });
    await okay('PUT', '/staff/command-office-access/' + person, f.sa, { expected_version: old?.version ?? 0, office_ids: ids });
  }
  async function setup() {
    f = await normalArrivalFixture(app);
    c = await commandFixture(app, f.sa, 'responding');
    await grantRecorder();
    await commandOffice('viewer', [c.office.id]);
    await okay('PUT', '/staff/users/editor1/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': ['View', 'Close'] } } },
    });
    await commandOffice('editor1', [c.office.id]);
    reviewer = bearer(await signIn(app, 'editor1@milagros-admin.test'));
    await okay('POST', c.path + '/response', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await okay('GET', c.path, f.sa)).incident.version,
      action: 'evacuees_transported',
      occurred_at: clock.now().toISOString(),
      notes: 'SYNTHETIC transport actual selected person',
      people: 1,
      evidence_ids: [],
    });
    clock.advance(1000);
    original = (await f.arrive()).outcome.original;
  }
  beforeEach(async () => {
    clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    await setup();
  });
  afterEach(() => app.close());
  const context = (h: Record<string, string> = f.operator, query = '') => okay('GET', c.path + '/admission' + query, h);
  async function body() {
    const x = await context();
    return {
      client_uuid: randomUUID(),
      expected_version: x.case_version,
      expected_link_revision: x.link_revision,
      transport_history_id: x.anchors[0].history_id,
      family_id: f.familyId,
      aggregate_id: f.aggregateId,
      member_ids: [f.memberIds[0]!],
      source_contract: 'S06-ARRIVAL-1' as const,
      original_command_uuid: original.client_uuid,
      event_association_source: 'SYNTHETIC explicit incident/eventless association',
      correction_reason: x.link_revision ? 'SYNTHETIC deliberate reconfirmation' : '',
      selection_attested: true as const,
    };
  }
  const confirm = async () => okay('POST', c.path + '/admission', f.operator, await body());
  async function closeBody() {
    const b = await okay('GET', c.path, f.operator),
      x = await context();
    return {
      client_uuid: randomUUID(),
      expected_version: b.incident.version,
      expected_admission_revision: x.link_revision,
      closure: {
        outcome: 'resolved',
        summary: 'SYNTHETIC transport resolved',
        people: 1,
        evidence_ids: [],
        exception: 'SYNTHETIC justified exercise evidence exception',
        handoff_required: false,
        no_handoff_reason: 'Actual normal S06 admission separately verified; no internal-office handoff requested',
        followup_owner_person_id: null,
        followup: '',
      },
    };
  }
  it('S8 (26 Dec 2026): two trips to several places close with the places named, and the MDRRMO reviewer approves them', async () => {
    // A second trip: until now "exactly one trip" left such an incident open for good.
    await okay('POST', c.path + '/response', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await okay('GET', c.path, f.sa)).incident.version,
      action: 'evacuees_transported',
      occurred_at: clock.now().toISOString(),
      notes: 'Second trip, to the health center',
      people: 2,
      evidence_ids: [],
    });
    clock.advance(1000);
    const x = await context();
    assert.equal(x.by_places, true);
    assert.equal(x.state, 'review_needed');
    const places = [
      { place: 'Tawad Elementary School', people: 1 },
      { place: 'Rural Health Unit', people: 2 },
    ];
    const { expected_admission_revision: _none, ...plain } = await closeBody();
    // Neither one center's check-in nor the places: refused, as before.
    const bare = await call('POST', c.path + '/closure', f.operator, plain);
    assert.equal(bare.json().error.code, 'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE');
    for (const wrong of [[], [{ place: '', people: 1 }], [{ place: 'School', people: 0 }]])
      assert.equal(
        (await call('POST', c.path + '/closure', f.operator, { ...plain, closure: { ...plain.closure, arrival_places: wrong } }))
          .statusCode,
        400,
      );
    const proposal = await okay('POST', c.path + '/closure', f.operator, {
      ...plain,
      closure: { ...plain.closure, arrival_places: places },
    });
    assert.deepEqual(proposal.incident.closure.arrival_places, places);
    assert.equal(proposal.incident.closure.admission_revision, undefined);

    const seen = await context(reviewer);
    assert.ok(seen.authority.review.reasons.includes('MDRRMO_ASSIGNMENT_REQUIRED') || seen.authority.review.allowed);
    assert.ok(!seen.authority.review.reasons.includes('CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE'));
    const approve = {
      client_uuid: randomUUID(),
      expected_version: proposal.incident.version,
      decision: 'approve',
      reason: 'Called the school and the health center',
      evidence_attested: true,
      evidence_digest: proposal.evidence_digest,
    };
    const unread = await call('POST', c.path + '/review', reviewer, approve);
    assert.equal(unread.statusCode, 409, unread.body);
    assert.equal(unread.json().error.code, 'ARRIVAL_PLACES_REVIEW_REQUIRED');
    // Whoever proposed it can't approve it.
    const own = await call('POST', c.path + '/review', f.operator, {
      ...approve,
      client_uuid: randomUUID(),
      arrival_places_attested: true,
    });
    assert.equal(own.statusCode, 403, own.body);
    const done = await okay('POST', c.path + '/review', reviewer, { ...approve, client_uuid: randomUUID(), arrival_places_attested: true });
    assert.equal(done.incident.phase, 'closed');
    assert.deepEqual(done.incident.closure.arrival_places, places);
  });
  it('S8: a reviewer outside the MDRRMO can’t approve the places', async () => {
    const { expected_admission_revision: _none, ...plain } = await closeBody();
    const proposal = await okay('POST', c.path + '/closure', f.operator, {
      ...plain,
      closure: { ...plain.closure, arrival_places: [{ place: 'Rural Health Unit', people: 1 }] },
    });
    const other = (await app.deps.store.repo(C.offices).find({})).find((o) => o.key !== 'mdrrmo')!;
    const id = c.path.split('/').pop()!,
      before = await app.deps.store.repo(C.commandCases).require(id);
    await app.deps.store.repo(C.commandCases).update(id, { office_id: other.id }, before.version);
    await commandOffice('editor1', [other.id]);
    const r = await call('POST', c.path + '/review', reviewer, {
      client_uuid: randomUUID(),
      expected_version: before.version + 1,
      decision: 'approve',
      reason: 'Looked at it',
      evidence_attested: true,
      evidence_digest: proposal.evidence_digest,
      arrival_places_attested: true,
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'MDRRMO_ASSIGNMENT_REQUIRED');
  });
  it('previews only own physically completed selected original, confirms without S06 mutations and independently reviews', async () => {
    const before = {
      aggregate: await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
      counters: await app.deps.store.repo(C.readinessCounters).find({}),
      history: await app.deps.store.repo(C.evacuationHistory).find({}),
      original: await app.deps.store.repo(C.normalArrivalCommands).find({}),
    };
    const p = await context(f.operator, '?mode=source_preview&source_contract=S06-ARRIVAL-1&original_command_uuid=' + original.client_uuid);
    assert.equal(p.preview.members.length, 1);
    assert.equal(p.preview.members[0].member_id, f.memberIds[0]);
    assert.equal(JSON.stringify(p).includes('private_needs'), false);
    await confirm();
    assert.equal((await context()).state, 'confirmed');
    const proposal = await okay('POST', c.path + '/closure', f.operator, await closeBody());
    const b = {
      client_uuid: randomUUID(),
      expected_version: proposal.incident.version,
      decision: 'approve',
      reason: 'Independent assigned MDRRMO review',
      evidence_attested: true,
      evidence_digest: proposal.evidence_digest,
      expected_admission_revision: 1,
      admission_review_attested: true,
    };
    assert.equal((await call('POST', c.path + '/review', f.operator, b)).statusCode, 403);
    const closed = await okay('POST', c.path + '/review', reviewer, b);
    assert.equal(closed.incident.phase, 'closed');
    assert.equal((await context(reviewer)).link.mdrrmo_review.link_revision, 1);
    assert.deepEqual(
      {
        aggregate: await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
        counters: await app.deps.store.repo(C.readinessCounters).find({}),
        history: await app.deps.store.repo(C.evacuationHistory).find({}),
        original: await app.deps.store.repo(C.normalArrivalCommands).find({}),
      },
      before,
    );
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, c.citizen);
    assert.equal(own.admission.state, 'confirmed');
    assert.equal(own.admission.movement.counts.present, 1);
    for (const key of ['family_id', 'member_ids', 'centre_label', 'source_hash', 'original_command_uuid', 'event_association_source'])
      assert.equal(JSON.stringify(own.admission).includes(key), false);
  });
  it('keeps unlinked transport guard, strict paired preview and foreign/wrong-kind sources denied', async () => {
    const b = await closeBody();
    delete (b as Partial<typeof b>).expected_admission_revision;
    assert.equal((await call('POST', c.path + '/closure', f.operator, b)).json().error.code, 'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE');
    assert.equal((await call('GET', c.path + '/admission?source_contract=S06-ARRIVAL-1', f.operator)).statusCode, 400);
    assert.equal(
      (
        await call(
          'GET',
          c.path + '/admission?mode=source_preview&source_contract=S06-ARRIVAL-1&original_command_uuid=' + original.client_uuid,
          f.sa,
        )
      ).statusCode,
      404,
    );
    const bad = await body();
    bad.original_command_uuid = f.registryBody.client_uuid;
    assert.equal((await call('POST', c.path + '/admission', f.operator, bad)).statusCode, 409);
  });
  it('rejects manifest/count, physical-time and source integrity mismatches without partial claims', async () => {
    let b = await body();
    b.member_ids = [f.memberIds[1]!];
    assert.equal((await call('POST', c.path + '/admission', f.operator, b)).statusCode, 409);
    assert.equal(await app.deps.store.repo(C.commandAdmissionClaims).count(), 0);
    const h = await app.deps.store.repo(C.commandHistory).require(b.transport_history_id);
    await app.deps.store
      .repo(C.commandHistory)
      .update(h.id, { occurred_at: new Date(clock.now().getTime() + 1000).toISOString() }, h.version);
    b = await body();
    assert.equal((await call('POST', c.path + '/admission', f.operator, b)).statusCode, 409);
  });
  it('never backdates confirmation before a future physical recorded instant', async () => {
    const cmd = await app.deps.store.repo(C.normalArrivalCommands).findOne({ client_uuid: original.client_uuid });
    assert(cmd);
    await app.deps.store
      .repo(C.normalArrivalCommands)
      .update(cmd.id, { original: { ...cmd.original, recorded_at: new Date(clock.now().getTime() + 1000).toISOString() } }, cmd.version);
    const r = await call('POST', c.path + '/admission', f.operator, await body());
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(await app.deps.store.repo(C.commandAdmissionClaims).count(), 0);
  });
  it('returns historical same-UUID outcome after narrative change and rejects altered replay/stale/competing corrections', async () => {
    const b = await body(),
      first = await okay('POST', c.path + '/admission', f.operator, b);
    const r = await okay('POST', c.path + '/response', f.operator, {
      client_uuid: randomUUID(),
      expected_version: first.incident.version,
      action: 'update',
      occurred_at: clock.now().toISOString(),
      notes: 'Later narrative only',
      people: null,
      evidence_ids: [],
    });
    assert.equal((await context()).state, 'confirmed');
    const replay = await okay('POST', c.path + '/admission', f.operator, b);
    assert.deepEqual(replay.incident, first.incident);
    assert.notEqual(r.incident.version, replay.incident.version);
    assert.equal(await app.deps.store.repo(C.commandAdmissions).count(), 1);
    assert.equal((await call('POST', c.path + '/admission', f.operator, { ...b, event_association_source: 'altered' })).statusCode, 409);
    const correction = await body();
    const results = await Promise.all([
      call('POST', c.path + '/admission', f.operator, correction),
      call('POST', c.path + '/admission', f.operator, { ...correction, client_uuid: randomUUID() }),
    ]);
    assert.deepEqual(results.map((x) => x.statusCode).sort(), [200, 409]);
    assert.equal(await app.deps.store.repo(C.commandAdmissions).count(), 2);
  });
  it('uses monotonic link revision when equal timestamps have oppositely ordered row UUIDs', async () => {
    await confirm();
    const first = await app.deps.store.repo(C.commandAdmissions).findOne({ incident_id: c.own.id });
    assert(first);
    const { id: _id, version: _v, created_at: _c, updated_at: _u, ...data } = first;
    const second = await app.deps.store.repo(C.commandAdmissions).insert({
      ...data,
      id: '00000000-0000-4000-8000-000000000001',
      revision: 2,
      supersedes_revision: 1,
      correction_reason: 'SYNTHETIC equal-clock order regression',
    });
    assert.equal(first.created_at, second.created_at);
    assert(first.id > second.id);
    const x = await context();
    assert.equal(x.link_revision, 2);
    assert.equal(x.link.id, second.id);
    assert.equal(x.state, 'confirmed');
  });
  it('blocks late recorder authority revoke and reviewer title without assignment, without requiring reviewer private needs', async () => {
    await confirm();
    await commandOffice('editor1', []);
    assert.equal((await call('GET', c.path + '/admission', reviewer)).statusCode, 403);
    await commandOffice('editor1', [c.office.id]);
    await grantRecorder(['View']);
    assert.equal((await context(reviewer)).state, 'review_needed');
    assert.equal((await call('POST', c.path + '/admission', f.operator, await body())).statusCode, 403);
  });
  it('invalidates changed event association and appends explicit reconfirmation while preserving anchor', async () => {
    await confirm();
    const link = await app.deps.store.repo(C.commandAdmissions).findOne({ incident_id: c.own.id });
    assert(link);
    const e = await app.deps.store.repo(C.damageEvents).insert({
      name: 'SYNTHETIC new event',
      started_on: '2026-10-18',
      client_uuid: randomUUID(),
      request_hash: 'synthetic',
      key: randomUUID(),
      source: 'SYNTHETIC',
    });
    const row = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store.repo(C.commandCases).update(row.id, { event_id: e.id }, row.version);
    let x = await context();
    assert.equal(x.state, 'review_needed');
    assert.equal(x.anchors[0].event, null);
    await confirm();
    x = await context();
    assert.equal(x.state, 'confirmed');
    assert.equal(x.link.revision, 2);
    assert.equal(x.link.event.id, e.id);
    assert.equal(x.link.supersedes_revision, 1);
    assert.deepEqual(await app.deps.store.repo(C.commandAdmissions).require(link.id), link);
  });
  it('does not disclose an original transport event after assignment is narrowed to the current event', async () => {
    const createEvent = (name: string) =>
        app.deps.store.repo(C.damageEvents).insert({
          name,
          started_on: '2026-10-18',
          client_uuid: randomUUID(),
          request_hash: randomUUID(),
          key: randomUUID(),
          source: 'SYNTHETIC source',
        }),
      old = await createEvent('PRIVATE original event'),
      next = await createEvent('SYNTHETIC current event');
    const initial = await context(),
      history = await app.deps.store.repo(C.commandHistory).require(initial.anchors[0].history_id),
      row = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store
      .repo(C.commandHistory)
      .update(
        history.id,
        { snapshot: { ...history.snapshot, event_id: old.id }, event_snapshot: { id: old.id, version: old.version, label: old.name } },
        history.version,
      );
    await app.deps.store.repo(C.commandCases).update(row.id, { event_id: old.id }, row.version);
    const b = await body();
    await okay('POST', c.path + '/admission', f.operator, b);
    const changed = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store.repo(C.commandCases).update(changed.id, { event_id: next.id }, changed.version);
    const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    assert(acl);
    await okay('PUT', '/staff/command-office-access/viewer', f.sa, {
      expected_version: acl.version,
      office_ids: acl.office_ids,
      event_ids: [next.id],
    });
    assert.equal((await call('GET', c.path, f.operator)).statusCode, 200);
    const denied = await call('GET', c.path + '/admission', f.operator);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(denied.body.includes('PRIVATE original event'), false);
    const current = await app.deps.store.repo(C.commandCases).require(c.own.id);
    assert.equal(
      (
        await call('POST', c.path + '/admission', f.operator, {
          ...b,
          client_uuid: randomUUID(),
          expected_version: current.version,
          expected_link_revision: 1,
          correction_reason: 'SYNTHETIC correction',
        })
      ).statusCode,
      403,
    );
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, c.citizen);
    assert.equal(own.admission.state, 'review_needed');
    assert.equal(own.admission.historical, null);
  });
  it('keeps historical admission after normal checkout with current selected-subset departed count', async () => {
    await confirm();
    const key = () => ({ contract: 'S06-CHECKOUT-1', client_uuid: randomUUID(), attempt_id: randomUUID() }),
      root = '/staff/normal-checkout';
    let s = await okay(
      'GET',
      root + '/families/' + f.aggregateId + '/source-options?contract=S06-CHECKOUT-1&member_ids=' + f.memberIds[0],
      f.operator,
    );
    s = (
      await okay('POST', root + '/drafts', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        expected_version: s.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection: s.selection,
        departure: {
          reported_destination: { status: 'not_known_or_not_provided', detail: null },
          follow_up_note: { status: 'not_known_or_not_provided', detail: null },
        },
      })
    ).original;
    s = (
      await okay('POST', root + '/confirmations', f.operator, {
        ...key(),
        aggregate_id: f.aggregateId,
        draft_id: s.draft_id,
        expected_draft_version: s.draft_version,
        selection_hash: s.selection_hash,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC actual checkout',
      })
    ).original;
    await okay('POST', root + '/checkouts', f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      draft_id: s.draft_id,
      expected_draft_version: s.draft_version,
      confirmation_id: s.confirmation_id,
      selection_hash: s.selection_hash,
    });
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, c.citizen);
    assert.equal(own.admission.state, 'confirmed');
    assert.equal(own.admission.historical.selected_count, 1);
    assert.equal(own.admission.movement.counts.departed, 1);
  });
  it('someone else of the family who left and was taken off the household withholds neither the link nor the movement', async () => {
    await f.arrive([f.memberIds[1]!]);
    await f.checkOut([f.memberIds[1]!]);
    await f.removeMember(f.memberIds[1]!);
    await confirm();
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, c.citizen);
    assert.equal(own.admission.state, 'confirmed');
    assert.deepEqual(own.admission.movement.counts, { present: 1, in_transit: 0, departed: 0, unrecorded: 0 });
  });
  it('does not grant linked-family movement to a report owner from another family', async () => {
    await confirm();
    const other = await verifiedCitizen(app, {
      first: 'Synthetic',
      last: 'Observer',
      mobile: '09179990111',
      barangay: (await app.deps.store.repo(C.barangays).require((await app.deps.store.repo(C.families).require(f.familyId)).barangay_id))
        .name,
    });
    const row = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store.repo(C.commandCases).update(row.id, { owner_user_id: other.userId }, row.version);
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, other.h);
    assert.equal(own.admission.state, 'confirmed');
    assert.equal(own.admission.movement.availability, 'unavailable');
    assert.equal(own.admission.movement.counts, null);
    assert.equal(JSON.stringify(own.admission).includes(f.familyId), false);
  });
  it('keeps historical proof but withholds malformed current movement rather than inventing zero', async () => {
    await confirm();
    const agg = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId);
    await app.deps.store
      .repo(C.evacuationFamilies)
      .update(agg.id, { state: { ...agg.state, stays: [{ ...agg.state.stays[0]!, state: 'departed' }] } }, agg.version);
    const own = await okay('GET', '/citizen/command-reports/' + c.own.id, c.citizen);
    assert.equal(own.admission.historical.selected_count, 1);
    assert.equal(own.admission.movement.availability, 'unavailable');
    assert.equal(own.admission.movement.counts, null);
  });
  it('prevents another transported incident from counting the same original passenger twice', async () => {
    await confirm();
    const other = await commandFixture(app, f.sa, 'responding');
    await okay('POST', other.path + '/response', f.sa, {
      client_uuid: randomUUID(),
      expected_version: other.bundle.incident.version,
      action: 'evacuees_transported',
      occurred_at: original.recorded_at,
      notes: 'SYNTHETIC competing trip',
      people: 1,
      evidence_ids: [],
    });
    const x = await okay('GET', other.path + '/admission', f.operator),
      b = {
        ...(await body()),
        client_uuid: randomUUID(),
        expected_version: x.case_version,
        expected_link_revision: 0,
        transport_history_id: x.anchors[0].history_id,
      };
    const r = await call('POST', other.path + '/admission', f.operator, b);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(await app.deps.store.repo(C.commandAdmissions).count(), 1);
    assert.equal(await app.deps.store.repo(C.commandAdmissionClaims).count(), 1);
  });
  it('rejects view-as confirmation and final approval after late receiving authority changes', async () => {
    const b = await body();
    assert.equal((await call('POST', c.path + '/admission', { ...f.sa, 'x-view-as': 'viewer' }, b)).statusCode, 403);
    await confirm();
    const proposed = await okay('POST', c.path + '/closure', f.operator, await closeBody());
    const acl = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' }),
      profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
    assert(acl && profile);
    await okay('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: acl.version,
      office_ids: [],
      receiving_centre_ids: [],
    });
    const r = await call('POST', c.path + '/review', reviewer, {
      client_uuid: randomUUID(),
      expected_version: proposed.incident.version,
      decision: 'approve',
      reason: 'Synthetic late review',
      evidence_attested: true,
      evidence_digest: proposed.evidence_digest,
      expected_admission_revision: 1,
      admission_review_attested: true,
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal((await app.deps.store.repo(C.commandCases).require(c.own.id)).phase, 'closure_review');
    assert.equal(await app.deps.store.repo(C.commandAdmissionReviews).count(), 0);
  });
  it('rechecks MDRRMO assignment on historical approval recovery even when case office remains authorized', async () => {
    // Isolate the two independent office checks; ordinary staff intake also supports a non-MDRRMO origin office.
    const other = (await app.deps.store.repo(C.offices).find({ limit: 100 })).find((o) => o.id !== c.office.id);
    assert(other);
    const row = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store.repo(C.commandCases).update(row.id, { office_id: other.id }, row.version);
    await commandOffice('viewer', [other.id]);
    await commandOffice('editor1', [other.id, c.office.id]);
    await confirm();
    const proposal = await okay('POST', c.path + '/closure', f.operator, await closeBody());
    const b = {
      client_uuid: randomUUID(),
      expected_version: proposal.incident.version,
      decision: 'approve',
      reason: 'Synthetic independent review',
      evidence_attested: true,
      evidence_digest: proposal.evidence_digest,
      expected_admission_revision: 1,
      admission_review_attested: true,
    };
    const closed = await okay('POST', c.path + '/review', reviewer, b);
    assert.equal(closed.incident.phase, 'closed');
    assert.deepEqual((await okay('POST', c.path + '/review', reviewer, b)).incident, closed.incident);
    await commandOffice('editor1', [other.id]);
    assert.equal((await call('GET', c.path, reviewer)).statusCode, 200);
    const denied = await call('POST', c.path + '/review', reviewer, b);
    assert.equal(denied.statusCode, 403, denied.body);
    assert.equal(await app.deps.store.repo(C.commandAdmissionReviews).count(), 1);
  });
  it('lists the recorder’s own completed arrivals since the transport, for the closure page to pick (S3.18)', async () => {
    const list = await okay('GET', c.path + '/admission/sources', f.operator);
    assert.equal(list.contract, 'S03-TRANSPORT-ADMISSION-1');
    assert.equal(list.transport.people, 1);
    assert.equal(list.complete, true);
    assert.equal(list.items.length, 1);
    const item = list.items[0];
    assert.equal(item.contract, 'S06-ARRIVAL-1');
    assert.equal(item.kind, 'arrive');
    assert.equal(item.original_command_uuid, original.client_uuid);
    assert.equal(item.reference, 'ARRIVAL:' + original.client_uuid);
    assert.equal(item.selected_count, 1);
    assert.equal(item.usable, true);
    assert.equal(item.reason, null);
    assert.equal(item.linked_here, false);
    for (const key of ['private_needs', 'member_ids', 'family_id', 'aggregate_id'])
      assert.equal(JSON.stringify(list).includes(key), false, key);
    // Only the actual recorder can link an arrival, so another person's list leaves it out.
    assert.deepEqual((await okay('GET', c.path + '/admission/sources', f.sa)).items, []);
    const viewAs = await call('GET', c.path + '/admission/sources', { ...f.sa, 'x-view-as': 'viewer' });
    assert.equal(viewAs.statusCode, 403, viewAs.body);
    assert.equal(viewAs.json().error.code, 'ADMISSION_ACTUAL_RECORDER_REQUIRED');
    // Respond is needed, as for the confirmation.
    assert.equal((await call('GET', c.path + '/admission/sources', reviewer)).statusCode, 403);
    // Picked from the list, previewed and confirmed: the same checks as before, and the list then says so.
    const preview = await context(
      f.operator,
      '?mode=source_preview&source_contract=S06-ARRIVAL-1&original_command_uuid=' + item.original_command_uuid,
    );
    assert.equal(preview.preview.members.length, 1);
    await confirm();
    const after = await okay('GET', c.path + '/admission/sources', f.operator);
    assert.equal(after.items[0].linked_here, true);
    assert.equal(after.items[0].usable, true);
    // An arrival recorded before the transport is not offered (the confirmation refuses it too).
    const h = await app.deps.store.repo(C.commandHistory).require(list.transport.history_id);
    await app.deps.store
      .repo(C.commandHistory)
      .update(h.id, { occurred_at: new Date(Date.parse(original.recorded_at) + 1).toISOString() }, h.version);
    assert.deepEqual((await okay('GET', c.path + '/admission/sources', f.operator)).items, []);
  });
  it('lists nothing to pick for an incident with no transport', async () => {
    const plain = await commandFixture(app, f.sa, 'responding');
    const list = await okay('GET', plain.path + '/admission/sources', f.operator);
    assert.equal(list.transport, null);
    assert.deepEqual(list.items, []);
    // Nor anything about an MDRRMO review: approving its closure needs none of the admission checks.
    assert.equal((await okay('GET', plain.path + '/admission', reviewer)).authority.review, null);
  });
  it('leaves out an arrival whose family is outside the recorder’s barangays; the confirmation refuses it too', async () => {
    const incident = await app.deps.store.repo(C.commandCases).require(c.own.id),
      agg = await app.deps.store.repo(C.evacuationFamilies).require(f.aggregateId),
      all = await app.deps.store.repo(C.barangays).find({ limit: 100 });
    const outside = all.find((b) => b.id !== agg.barangay_id && b.name !== incident.barangay);
    assert(outside);
    assert.equal((await okay('GET', c.path + '/admission/sources', f.operator)).items.length, 1);
    // The evacuation record now names a barangay the recorder does not cover; the incident's barangay they still do.
    await app.deps.store.repo(C.evacuationFamilies).update(agg.id, { barangay_id: outside.id }, agg.version);
    await grantRecorder(
      undefined,
      all.filter((b) => b.id !== outside.id).map((b) => b.name),
    );
    assert.deepEqual((await okay('GET', c.path + '/admission/sources', f.operator)).items, []);
    const r = await call('POST', c.path + '/admission', f.operator, await body());
    assert.ok([403, 409].includes(r.statusCode), r.body);
    assert.equal(await app.deps.store.repo(C.commandAdmissions).count(), 0);
  });
  it('says before anything is filled in whether this person may approve the closure of a transport, and why not (S3.19)', async () => {
    const mdrrmo = await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' });
    assert(mdrrmo);
    // Nothing to approve yet: no admission confirmed and no closure proposed; then the admission only.
    assert.deepEqual((await context(reviewer)).authority.review.reasons, [
      'CLOSURE_PROPOSAL_REQUIRED',
      'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE',
    ]);
    await confirm();
    assert.deepEqual((await context(reviewer)).authority.review.reasons, ['CLOSURE_PROPOSAL_REQUIRED']);
    await okay('POST', c.path + '/closure', f.operator, await closeBody());
    const own = (await context(f.operator)).authority.review;
    assert.equal(own.allowed, false);
    assert.deepEqual(own.reasons, ['INDEPENDENT_CLOSURE_REVIEW_REQUIRED', 'INDEPENDENT_ADMISSION_REVIEW_REQUIRED']);
    // The page names who can (28 Dec 2026): the reviewer with the MDRRMO's own assignment, never whoever proposed it.
    const next = await okay('GET', '/staff/who-can/closure/' + c.path.split('/').at(-1), f.operator),
      [proposer, approver] = await Promise.all([f.operator, reviewer].map(async (h) => (await okay('GET', '/staff/me', h)).person.name));
    assert.deepEqual([next.waiting, next.mine, next.needs.action], [true, true, 'Close']);
    assert.ok(next.people.some((p: { name: string }) => p.name === approver));
    assert.ok(!next.people.some((p: { name: string }) => p.name === proposer));
    const ready = await context(reviewer);
    assert.deepEqual(ready.authority.review, {
      allowed: true,
      reasons: [],
      mdrrmo_assignment: { held: true, office_id: mdrrmo.id, can_assign: false },
    });
    assert.equal(ready.authority.can_mdrrmo_review, true);
    // A Super Admin takes no office assignment, so another person reviews; they can give the assignment.
    for (const p of (await app.deps.store.repo(C.staffProfiles).find({})).filter((x) => x.super_admin)) {
      const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: p.person_id });
      if (acl) await app.deps.store.repo(C.commandAccess).delete(acl.id, acl.version);
    }
    const sa = (await context(f.sa)).authority.review;
    assert.equal(sa.allowed, false);
    assert.deepEqual(sa.reasons, ['MDRRMO_ASSIGNMENT_SUPER_ADMIN']);
    assert.equal(sa.mdrrmo_assignment.can_assign, true);
    // Close without the MDRRMO office (the incident filed under another office the reviewer still covers).
    const other = (await app.deps.store.repo(C.offices).find({ limit: 100 })).find((o) => o.id !== mdrrmo.id);
    assert(other);
    const row = await app.deps.store.repo(C.commandCases).require(c.own.id);
    await app.deps.store.repo(C.commandCases).update(row.id, { office_id: other.id }, row.version);
    await commandOffice('viewer', [mdrrmo.id, other.id]);
    await commandOffice('editor1', [other.id]);
    const missing = (await context(reviewer)).authority.review;
    assert.equal(missing.allowed, false);
    assert.deepEqual(missing.reasons, ['MDRRMO_ASSIGNMENT_REQUIRED']);
    assert.equal(missing.mdrrmo_assignment.held, false);
    // And the review itself still refuses, whatever the page shows.
    const proposal = await okay('GET', c.path, reviewer);
    const r = await call('POST', c.path + '/review', reviewer, {
      client_uuid: randomUUID(),
      expected_version: proposal.incident.version,
      decision: 'approve',
      reason: 'Synthetic review without the MDRRMO office',
      evidence_attested: true,
      evidence_digest: proposal.evidence_digest,
      expected_admission_revision: 1,
      admission_review_attested: true,
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal(r.json().error.code, 'MDRRMO_ASSIGNMENT_REQUIRED');
  });
  it('retains exact link/claim and safe own outcome across a fresh OS process', async () => {
    await app.close();
    const dir = await mkdtemp(join(tmpdir(), 'milagros-admission-'));
    try {
      app = await buildDemoApp({ DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'data') }, { clock });
      await setup();
      await confirm();
      const link = await app.deps.store.repo(C.commandAdmissions).findOne({ incident_id: c.own.id }),
        claims = await app.deps.store.repo(C.commandAdmissionClaims).find({ where: { incident_id: c.own.id } });
      assert(link);
      await app.close();
      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
    import {buildDemoApp,bearer,signIn,PERLITA} from './test/helpers.ts';import {ManualClock} from './src/ports/clock.ts';import {C} from './src/data/collections.ts';
    const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:process.env.ADMISSION_DATA},{clock:new ManualClock('2026-10-18T00:00:02Z')});try{const citizen=bearer(await signIn(app,PERLITA));const r=await app.inject({url:'/api/v1/citizen/command-reports/'+process.env.ADMISSION_ID,headers:citizen});if(r.statusCode!==200)throw new Error(r.body);console.log(JSON.stringify({own:r.json().admission,links:await app.deps.store.repo(C.commandAdmissions).find({where:{incident_id:process.env.ADMISSION_ID}}),claims:await app.deps.store.repo(C.commandAdmissionClaims).find({where:{incident_id:process.env.ADMISSION_ID}})}));}finally{await app.close();}
   `,
        ],
        { encoding: 'utf8', env: { ...process.env, ADMISSION_DATA: join(dir, 'data'), ADMISSION_ID: c.own.id }, timeout: CHILD_TIMEOUT_MS },
      );
      assert.equal(child.status, 0, child.stderr);
      const out = JSON.parse(child.stdout);
      assert.deepEqual(out.links, [link]);
      assert.deepEqual(out.claims, claims);
      assert.equal(out.own.state, 'confirmed');
      assert.equal(out.own.movement.counts.present, 1);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it('accepts real normal destination receipt evidence while preserving transfer/counter originals', async () => {
  const clock = new ManualClock('2026-10-18T00:00:00Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await normalTransferFixture(app),
      c = await commandFixture(app, f.sa, 'responding');
    const send = async (method: 'GET' | 'POST' | 'PUT', path: string, h = f.operator, payload?: object) => {
      const r = await app.inject({ method, url: '/api/v1' + path, headers: h, ...(payload ? { payload } : {}) });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    await send('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['command-and-response', 'evacuee-monitoring'],
          items: {
            'Command & response': ['View', 'Respond'],
            'Evacuee monitoring': ['View', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs'],
          },
        },
      },
    });
    await send('PUT', '/staff/command-office-access/viewer', f.sa, { expected_version: 0, office_ids: [c.office.id] });
    await send('POST', c.path + '/response', f.sa, {
      client_uuid: randomUUID(),
      expected_version: c.bundle.incident.version,
      action: 'evacuees_transported',
      occurred_at: clock.now().toISOString(),
      notes: 'SYNTHETIC transfer trip',
      people: 1,
      evidence_ids: [],
    });
    const hold = await f.reserve();
    await f.physical('depart', hold.out.original.transfer_id);
    clock.advance(1000);
    const received = await f.physical('receive', hold.out.original.transfer_id),
      x = await send('GET', c.path + '/admission'),
      before = await app.deps.store.repo(C.readinessCounters).find({});
    await send('POST', c.path + '/admission', f.operator, {
      client_uuid: randomUUID(),
      expected_version: x.case_version,
      expected_link_revision: 0,
      transport_history_id: x.anchors[0].history_id,
      family_id: f.familyId,
      aggregate_id: f.aggregateId,
      member_ids: [f.memberIds[0]!],
      source_contract: 'S06-TRANSFER-1',
      original_command_uuid: received.body.client_uuid,
      event_association_source: 'SYNTHETIC explicit transfer association',
      correction_reason: '',
      selection_attested: true,
    });
    assert.equal((await send('GET', c.path + '/admission')).state, 'confirmed');
    assert.deepEqual(await app.deps.store.repo(C.readinessCounters).find({}), before);
  } finally {
    await app.close();
  }
});
