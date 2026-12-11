import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildDemoApp } from '../helpers.ts';
import { normalTransferFixture } from '../normal-transfer-fixtures.ts';
import { verifiedCitizen } from '../request-helpers.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { actions } from '../../src/modules/centre-readiness/basis.ts';
import { Options as ArrivalOptions, Outcome as ArrivalOutcome } from '../../src/modules/normal-arrival/schemas.ts';
import { Inbox, Options, Outcome } from '../../src/modules/normal-transfer/schemas.ts';
import { selectionHash } from '../../src/modules/normal-transfer/authority.ts';

/**
 * H-1 follow-up: a receiving officer's inbox at a centre with another office's incoming transfer lists only their own
 * office's transfers and counts the others without identifying them. Direct actions on the other office's transfer
 * still refuse. All data is synthetic.
 */
describe('Receiving inbox across evacuation offices (H-1)', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof normalTransferFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    f = await normalTransferFixture(app);
  });
  afterEach(() => app.close());

  /** The MDRRMO family (fixture) reserves a transfer to the destination; a MSWDO officer receives at that destination. */
  async function setup() {
    const reserved = await f.reserve(),
      transferId = reserved.body.transfer_id;
    const mswdo = await app.deps.store.repo(C.offices).findOne({ key: 'mswdo' });
    assert.ok(mswdo);
    let r = await f.call('PUT', '/staff/users/mswdo2/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['centre-readiness', 'evacuee-monitoring'],
          items: {
            'Centre readiness': actions,
            'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs'],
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
      receiving_centre_ids: [f.destination.id],
    });
    assert.equal(r.statusCode, 200, r.body);
    const officer = await f.login('mswdo2@milagros-admin.test');
    const inbox = (state?: string) =>
      f.call(
        'GET',
        f.root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + f.destination.id + (state ? '&state=' + state : ''),
        officer,
      );
    return { transferId, mswdo, officer, inbox };
  }
  function assertNoMdrrmoIdentity(body: string, transferId: string) {
    for (const m of f.registered.current.display.members) {
      assert.equal(body.includes(m.member_id), false, 'member id leaked');
      assert.equal(body.includes(m.name), false, 'name leaked: ' + m.name);
    }
    for (const v of [f.familyId, f.aggregateId, transferId]) assert.equal(body.includes(v), false, 'leaked ' + v);
  }
  /** A MSWDO family registered, arrived at the source centre and reserved to the destination, all by the MSWDO officer. */
  async function ownIncoming(s: Awaited<ReturnType<typeof setup>>) {
    const who = await verifiedCitizen(app, { first: 'InboxScope', last: 'Synthetic', mobile: '09178889900', barangay: 'Tawad' }),
      citizen = await f.login(who.email, 'Sample-Pass1');
    const household = await f.call('GET', '/citizen/household', citizen);
    assert.equal(household.statusCode, 200, household.body);
    const familyId = household.json().family.familyId as string;
    let r = await f.call('GET', '/staff/families/' + familyId + '/vulnerability', f.sa);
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
    const arrival = '/staff/normal-arrival',
      key = () => ({ contract: 'S06-ARRIVAL-1', client_uuid: randomUUID(), attempt_id: randomUUID() });
    r = await f.call('POST', arrival + '/registry', s.officer, { ...key(), family_id: familyId, office_id: s.mswdo.id });
    assert.equal(r.statusCode, 200, r.body);
    const registered = ArrivalOutcome.parse(r.json()),
      aggregateId = registered.original.aggregate_id,
      member = registered.current.display.members[0]!.member_id;
    r = await f.call('GET', arrival + '/aggregates/' + aggregateId + '/options?member_ids=' + member + '&limit=20', s.officer);
    assert.equal(r.statusCode, 200, r.body);
    const sel = ArrivalOptions.parse(r.json()).items.find((c) => c.centre_id === f.id)?.rooms[0]?.selection;
    assert.ok(sel, r.body);
    r = await f.call('POST', arrival + '/drafts', s.officer, {
      ...key(),
      aggregate_id: aggregateId,
      expected_version: sel.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: sel,
    });
    assert.equal(r.statusCode, 200, r.body);
    const d = ArrivalOutcome.parse(r.json()).original;
    r = await f.call('POST', arrival + '/confirmations', s.officer, {
      ...key(),
      aggregate_id: aggregateId,
      draft_id: d.draft_id,
      expected_draft_version: d.draft_version,
      selection_hash: d.selection_hash,
      physical_confirmed: true,
      manual_source: 'SYNTHETIC in-person manual attestation',
    });
    assert.equal(r.statusCode, 200, r.body);
    const c = ArrivalOutcome.parse(r.json()).original;
    r = await f.call('POST', arrival + '/arrivals', s.officer, {
      ...key(),
      aggregate_id: aggregateId,
      expected_version: c.aggregate_version,
      draft_id: c.draft_id,
      expected_draft_version: c.draft_version,
      confirmation_id: c.confirmation_id,
      selection_hash: c.selection_hash,
    });
    assert.equal(r.statusCode, 200, r.body);
    r = await f.call(
      'GET',
      f.root + '/families/' + aggregateId + '/options?contract=S06-TRANSFER-1&phase=reserve&member_ids=' + member + '&limit=20',
      s.officer,
    );
    assert.equal(r.statusCode, 200, r.body);
    const move = Options.parse(r.json()).items.find((x) => x.centre_id === f.destination.id)?.rooms[0]?.selection;
    assert.ok(move, r.body);
    const transferId = randomUUID();
    r = await f.call('POST', f.root + '/reservations', s.officer, {
      ...f.key(),
      aggregate_id: aggregateId,
      expected_version: move.aggregate_version,
      transfer_id: transferId,
      selection: move,
      selection_hash: selectionHash(move),
    });
    assert.equal(r.statusCode, 200, r.body);
    Outcome.parse(r.json());
    return { aggregateId, transferId };
  }

  it("lists only the officer's own office's incoming transfers and counts the other office's without identifying them", async () => {
    const s = await setup();
    let r = await s.inbox();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, s.transferId);
    let inbox = Inbox.parse(r.json());
    assert.deepEqual(inbox.items, []);
    assert.deepEqual(inbox.restricted_incoming, { families: 1, transfers: 1 });
    const own = await ownIncoming(s);
    r = await s.inbox();
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, s.transferId);
    inbox = Inbox.parse(r.json());
    assert.deepEqual(
      inbox.items.map((i) => [i.aggregate_id, i.transfer.id]),
      [[own.aggregateId, own.transferId]],
    );
    assert.deepEqual(inbox.restricted_incoming, { families: 1, transfers: 1 });
    // The state filter applies to the restricted count too.
    inbox = Inbox.parse((await s.inbox('in_transit')).json());
    assert.deepEqual(inbox.items, []);
    assert.deepEqual(inbox.restricted_incoming, { families: 0, transfers: 0 });
    await f.physical('depart', s.transferId);
    r = await s.inbox('in_transit');
    assert.equal(r.statusCode, 200, r.body);
    assertNoMdrrmoIdentity(r.body, s.transferId);
    inbox = Inbox.parse(r.json());
    assert.deepEqual(inbox.items, []);
    assert.deepEqual(inbox.restricted_incoming, { families: 1, transfers: 1 });
    // The MDRRMO operator, who has scope, sees the MDRRMO transfer listed and the MSWDO one counted.
    const theirs = Inbox.parse(
      (await f.call('GET', f.root + '/receiving-inbox?contract=S06-TRANSFER-1&centre_id=' + f.destination.id, f.operator)).json(),
    );
    assert.deepEqual(
      theirs.items.map((i) => i.transfer.id),
      [s.transferId],
    );
    assert.deepEqual(theirs.restricted_incoming, { families: 1, transfers: 1 });
  });

  it("direct actions on the other office's transfer still refuse", async () => {
    const s = await setup();
    await f.physical('depart', s.transferId);
    const selection = await f.selected('receive', s.transferId);
    let r = await f.call(
      'GET',
      f.root + '/families/' + f.aggregateId + '/options?contract=S06-TRANSFER-1&phase=receive&transfer_id=' + s.transferId,
      s.officer,
    );
    assert.equal(r.statusCode, 403, r.body);
    r = await f.call('GET', f.root + '/families/' + f.aggregateId + '?contract=S06-TRANSFER-1', s.officer);
    assert.equal(r.statusCode, 403, r.body);
    r = await f.call('POST', f.root + '/drafts', s.officer, {
      ...f.key(),
      aggregate_id: f.aggregateId,
      expected_version: selection.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection,
      selection_hash: selectionHash(selection),
    });
    assert.equal(r.statusCode, 403, r.body);
    assertNoMdrrmoIdentity(r.body, s.transferId);
    assert.equal(
      await app.deps.store
        .repo(C.normalTransferDrafts)
        .count({ actor_user_id: (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'mswdo2' }))!.user_id }),
      0,
    );
  });

  it("an inconsistent index on the other office's family refuses the inbox; no assumed zero", async () => {
    const s = await setup(),
      index = (await app.deps.store.repo(C.evacuationStateIndex).findOne({ aggregate_id: f.aggregateId }))!;
    await app.deps.store.repo(C.evacuationStateIndex).update(index.id, { state_hash: '0'.repeat(64) }, index.version);
    const r = await s.inbox();
    assert.equal(r.statusCode, 409, r.body);
    assertNoMdrrmoIdentity(r.body, s.transferId);
  });
});
