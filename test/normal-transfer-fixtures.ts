import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { normalArrivalFixture } from './normal-arrival-fixtures.ts';
import { readinessFixture } from './readiness-fixtures.ts';
import { C } from '../src/data/collections.ts';
import { Options, Outcome, type PhaseType } from '../src/modules/normal-transfer/schemas.ts';
import { selectionHash } from '../src/modules/normal-transfer/authority.ts';
import { PERLITA } from './helpers.ts';
/** Existing normal API fixtures only; no synthetic physical authority or direct occupancy inserts. */
export async function normalTransferFixture(app: FastifyInstance, email = PERLITA, password = 'demo') {
  const f = await normalArrivalFixture(app, false, email, password);
  await f.arrive(f.memberIds);
  const destination = await readinessFixture(app);
  await destination.save();
  await destination.submit();
  await destination.decide();
  await f.grantOps(['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs']);
  const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }),
    acl = await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: 'viewer' });
  assert(profile);
  let r = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
    expected_version: acl?.version ?? 0,
    office_ids: [f.office.id],
    receiving_centre_ids: [destination.id],
  });
  assert.equal(r.statusCode, 200, r.body);
  const root = '/staff/normal-transfer',
    key = () => ({ contract: 'S06-TRANSFER-1' as const, client_uuid: randomUUID(), attempt_id: randomUUID() });
  async function selected(phase: PhaseType = 'reserve', transferId?: string, ids = [f.memberIds[0]!]) {
    const response = await f.call(
      'GET',
      root +
        '/families/' +
        f.aggregateId +
        '/options?contract=S06-TRANSFER-1&phase=' +
        phase +
        (phase === 'reserve' ? '&member_ids=' + ids.join(',') + '&limit=20' : '&transfer_id=' + transferId),
      f.operator,
    );
    assert.equal(response.statusCode, 200, response.body);
    const o = Options.parse(response.json()),
      s = phase === 'reserve' ? o.items.find((c) => c.centre_id === destination.id)?.rooms[0]?.selection : o.selection;
    assert(s, response.body);
    return s;
  }
  async function reserveBody(ids = [f.memberIds[0]!]) {
    const s = await selected('reserve', undefined, ids);
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      transfer_id: randomUUID(),
      selection: s,
      selection_hash: selectionHash(s),
    };
  }
  async function reserve(ids = [f.memberIds[0]!]) {
    const body = await reserveBody(ids),
      out = await f.call('POST', root + '/reservations', f.operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return { body, out: Outcome.parse(out.json()) };
  }
  async function draftBody(phase: 'depart' | 'receive', transferId: string) {
    const s = await selected(phase, transferId);
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: s,
      selection_hash: selectionHash(s),
    };
  }
  async function draft(phase: 'depart' | 'receive', transferId: string) {
    const body = await draftBody(phase, transferId),
      out = await f.call('POST', root + '/drafts', f.operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return Outcome.parse(out.json());
  }
  async function confirmBody(phase: 'depart' | 'receive', transferId: string) {
    const o = (await draft(phase, transferId)).original;
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      draft_id: o.draft_id!,
      expected_draft_version: o.draft_version,
      selection_hash: o.selection_hash,
      physical_confirmed: true as const,
      manual_source: 'SYNTHETIC physical transfer fixture attestation',
    };
  }
  async function physicalBody(phase: 'depart' | 'receive', transferId: string) {
    const b = await confirmBody(phase, transferId),
      out = await f.call('POST', root + '/confirmations', f.operator, b);
    assert.equal(out.statusCode, 200, out.body);
    const o = Outcome.parse(out.json()).original;
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: o.aggregate_version,
      transfer_id: transferId,
      draft_id: o.draft_id!,
      expected_draft_version: o.draft_version,
      confirmation_id: o.confirmation_id!,
      selection_hash: o.selection_hash,
    };
  }
  async function physical(phase: 'depart' | 'receive', transferId: string) {
    const body = await physicalBody(phase, transferId),
      out = await f.call('POST', root + (phase === 'depart' ? '/departures' : '/receipts'), f.operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return { body, out: Outcome.parse(out.json()) };
  }
  async function cancelBody(transferId: string) {
    const s = await selected('cancel', transferId);
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      transfer_id: transferId,
      selection: s,
      selection_hash: selectionHash(s),
    };
  }
  r = await f.call('GET', root + '/context?contract=S06-TRANSFER-1', f.operator);
  assert.equal(r.statusCode, 200, r.body);
  return {
    ...f,
    root,
    destination,
    key,
    selected,
    reserveBody,
    reserve,
    draftBody,
    draft,
    confirmBody,
    physicalBody,
    physical,
    cancelBody,
  };
}
