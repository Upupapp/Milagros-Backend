import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { normalTransferFixture } from '../normal-transfer-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { NormalRecordedScope } from '../../src/modules/normal-arrival/authority.ts';

it('one normal datastore retains readiness/arrival/transfer/checkout while shared-family relief issues and receives', async () => {
  const app = await buildDemoApp();
  try {
    assert(app.deps.evacuationAuthority instanceof NormalRecordedScope);
    const e = await normalTransferFixture(app),
      hold = await e.reserve(),
      transferId = hold.out.original.transfer_id;
    await e.physical('depart', transferId);
    const transferred = await e.physical('receive', transferId),
      member = e.memberIds[0]!;
    const okay = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const r = await e.call(method, path, e.operator, body);
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    const key = () => ({ contract: 'S06-CHECKOUT-1', client_uuid: randomUUID(), attempt_id: randomUUID() }),
      root = '/staff/normal-checkout';
    const selection = await okay(
      'GET',
      root + '/families/' + e.aggregateId + '/source-options?contract=S06-CHECKOUT-1&member_ids=' + member,
    );
    assert(selection.selection);
    const draft = await okay('POST', root + '/drafts', {
      ...key(),
      aggregate_id: e.aggregateId,
      expected_version: selection.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: selection.selection,
      departure: {
        reported_destination: { status: 'not_known_or_not_provided', detail: null },
        follow_up_note: { status: 'recorded', detail: 'SYNTHETIC consolidated checkout' },
      },
    });
    const confirmed = await okay('POST', root + '/confirmations', {
        ...key(),
        aggregate_id: e.aggregateId,
        draft_id: draft.original.draft_id,
        expected_draft_version: draft.original.draft_version,
        selection_hash: draft.original.selection_hash,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC actual exit',
      }),
      o = confirmed.original;
    const exited = await okay('POST', root + '/checkouts', {
      ...key(),
      aggregate_id: e.aggregateId,
      expected_version: o.aggregate_version,
      draft_id: o.draft_id,
      expected_draft_version: o.draft_version,
      confirmation_id: o.confirmation_id,
      selection_hash: o.selection_hash,
    });
    const before = {
      aggregate: await app.deps.store.repo(C.evacuationFamilies).require(e.aggregateId),
      counters: await app.deps.store.repo(C.readinessCounters).find({}),
      normalCommands: await app.deps.store.repo(C.normalTransferCommands).count(),
      checkoutCommands: await app.deps.store.repo(C.normalCheckoutCommands).count(),
    };
    const f = await physicalFixture(app),
      a = await f.approved();
    const intake = await app.deps.store.repo(C.reliefIntakes).require(a.id);
    assert.equal(intake.family_id, e.familyId);
    const originalDecision = await app.deps.store.repo(C.reliefDecisions).findOne({ intake_id: a.id });
    await f.reserve(a.id);
    await f.release(a.id);
    const received = await f.okay(
      'POST',
      a.root + '/receipts',
      f.reviewer,
      await f.receiveBody(a.id, { usable: '1.250', damaged: '0.000', missing: '0.000' }),
    );
    assert.equal(received.current.intake.stage, 'received');
    assert.equal(received.current.reservation.lot.balance.on_hand, '3.750');
    assert.equal(received.current.reservation.lot.balance.reserved, '0.000');
    assert.deepEqual(await app.deps.store.repo(C.reliefDecisions).findOne({ intake_id: a.id }), originalDecision);
    assert.deepEqual(
      {
        aggregate: await app.deps.store.repo(C.evacuationFamilies).require(e.aggregateId),
        counters: await app.deps.store.repo(C.readinessCounters).find({}),
        normalCommands: await app.deps.store.repo(C.normalTransferCommands).count(),
        checkoutCommands: await app.deps.store.repo(C.normalCheckoutCommands).count(),
      },
      before,
    );
    const own = await f.okay('GET', '/citizen/relief-tracking/' + a.id + '?contract=S07-OWN-RELIEF-2', f.citizen);
    assert.equal(own.received_quantity, '1.250');
    // Regrant the normal evacuation view using its existing normal endpoint; relief grants do not grant it implicitly.
    await e.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs']);
    const recovery = await okay('GET', '/staff/normal-transfer/commands/' + transferred.body.client_uuid + '?contract=S06-TRANSFER-1');
    assert.deepEqual(recovery.original, transferred.out.original);
    const checkoutRecovery = await okay('GET', root + '/commands/' + exited.original.client_uuid + '?contract=S06-CHECKOUT-1');
    assert.deepEqual(checkoutRecovery.original, exited.original);
    const stay = await e.call('GET', '/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-3', e.citizen);
    assert.equal(stay.statusCode, 200, stay.body);
    assert(stay.json().history.length > 0);
  } finally {
    await app.close();
  }
});
