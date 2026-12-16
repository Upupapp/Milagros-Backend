import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { verifiedCitizen, caller } from './request-helpers.ts';
import { multipart } from './helpers.ts';
import { normalTransferFixture } from './normal-transfer-fixtures.ts';
import { normalArrivalFixture } from './normal-arrival-fixtures.ts';
import { readinessFixture } from './readiness-fixtures.ts';
import { centreFixture } from './centre-fixtures.ts';
import { configurationFixture, configurationEvidence } from './configuration-fixtures.ts';
import { originalFixture } from './original-fixtures.ts';
type Case = (c: {
  app: FastifyInstance;
  sa: Record<string, string>;
}) => Promise<{ method: string; url: string; payload?: unknown; headers?: Record<string, string>; expectedStatus?: number }>;
async function originalAuditFixture(app: FastifyInstance) {
  const f = await originalFixture(app);
  for (const state of ['reserved', 'receiving'] as const) {
    const pending = await app.deps.store.repo(C.centreOriginalIntents).find({ where: { state }, limit: 100 });
    for (const intent of pending) {
      const r = await f.call(
        'POST',
        `/staff/centre-configurations/${intent.configuration_id}/evidence/${intent.evidence_id}/originals/intents/${intent.client_uuid}/cancel`,
        f.sa,
        {},
      );
      assert.equal(r.statusCode, 200, r.body);
    }
  }
  return f;
}
let normalArrivalSubjectNumber = 0;
async function normalArrivalAudit(app: FastifyInstance) {
  const n = ++normalArrivalSubjectNumber,
    who = await verifiedCitizen(app, {
      first: 'NormalArrival' + n,
      last: 'Audit',
      mobile: '0917222' + String(n).padStart(4, '0'),
      barangay: 'Matanglad',
    });
  return normalArrivalFixture(app, false, who.email, 'Sample-Pass1');
}
async function normalCheckoutAudit(app: FastifyInstance) {
  const f = await normalArrivalAudit(app);
  await f.arrive();
  const key = () => ({ contract: 'S06-CHECKOUT-1', client_uuid: randomUUID(), attempt_id: randomUUID() }),
    root = '/staff/normal-checkout';
  const s = await f.call(
    'GET',
    root + '/families/' + f.aggregateId + '/source-options?contract=S06-CHECKOUT-1&member_ids=' + f.memberIds[0],
    f.operator,
  );
  assert.equal(s.statusCode, 200, s.body);
  const payload = {
    ...key(),
    aggregate_id: f.aggregateId,
    expected_version: s.json().aggregate_version,
    draft_id: null,
    expected_draft_version: 0,
    selection: s.json().selection,
    departure: {
      reported_destination: { status: 'not_known_or_not_provided', detail: null },
      follow_up_note: { status: 'not_known_or_not_provided', detail: null },
    },
  };
  async function draft() {
    const r = await f.call('POST', root + '/drafts', f.operator, payload);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().original;
  }
  async function confirmPayload() {
    const d = await draft();
    return {
      ...key(),
      aggregate_id: f.aggregateId,
      draft_id: d.draft_id,
      expected_draft_version: d.draft_version,
      selection_hash: d.selection_hash,
      physical_confirmed: true,
      manual_source: 'SYNTHETIC normal departure audit attestation',
    };
  }
  return { ...f, key, root, payload, draft, confirmPayload };
}
async function normalTransferAudit(app: FastifyInstance) {
  const n = ++normalArrivalSubjectNumber,
    who = await verifiedCitizen(app, {
      first: 'NormalTransfer' + n,
      last: 'Audit',
      mobile: '0917222' + String(n).padStart(4, '0'),
      barangay: 'Matanglad',
    });
  return normalTransferFixture(app, who.email, 'Sample-Pass1');
}
export const normalSourceAuditCases: Record<string, Case> = {
  'POST /staff/normal-arrival/registry': async ({ app }) => {
    const f = await normalArrivalAudit(app),
      n = ++normalArrivalSubjectNumber,
      who = await verifiedCitizen(app, {
        first: 'NormalRegistry' + n,
        last: 'Audit',
        mobile: '0917333' + String(n).padStart(4, '0'),
        barangay: 'Matanglad',
      }),
      household = await f.call('GET', '/citizen/household', who.h);
    assert.equal(household.statusCode, 200, household.body);
    return {
      method: 'POST',
      url: f.root + '/registry',
      headers: f.operator,
      payload: { ...f.key(), family_id: household.json().family.familyId, office_id: f.office.id },
    };
  },
  'POST /staff/normal-arrival/drafts': async ({ app }) => {
    const f = await normalArrivalAudit(app),
      selection = await f.selected();
    return {
      method: 'POST',
      url: f.root + '/drafts',
      headers: f.operator,
      payload: {
        ...f.key(),
        aggregate_id: f.aggregateId,
        expected_version: selection.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection,
      },
    };
  },
  'POST /staff/normal-arrival/confirmations': async ({ app }) => {
    const f = await normalArrivalAudit(app),
      d = await f.draft();
    return {
      method: 'POST',
      url: f.root + '/confirmations',
      headers: f.operator,
      payload: {
        ...f.key(),
        aggregate_id: f.aggregateId,
        draft_id: d.outcome.original.draft_id,
        expected_draft_version: d.outcome.original.draft_version,
        selection_hash: d.outcome.original.selection_hash,
        physical_confirmed: true,
        manual_source: 'SYNTHETIC actual staff audit attestation',
      },
    };
  },
  'POST /staff/normal-arrival/arrivals': async ({ app }) => {
    const f = await normalArrivalAudit(app),
      d = await f.draft(),
      c = await f.confirm(d);
    return { method: 'POST', url: f.root + '/arrivals', headers: f.operator, payload: await f.arrivalBody(c) };
  },
  'POST /staff/normal-transfer/reservations': async ({ app }) => {
    const f = await normalTransferAudit(app);
    return { method: 'POST', url: f.root + '/reservations', headers: f.operator, payload: await f.reserveBody() };
  },
  'POST /staff/normal-transfer/drafts': async ({ app }) => {
    const f = await normalTransferAudit(app),
      r = await f.reserve();
    return { method: 'POST', url: f.root + '/drafts', headers: f.operator, payload: await f.draftBody('depart', r.body.transfer_id) };
  },
  'POST /staff/normal-transfer/confirmations': async ({ app }) => {
    const f = await normalTransferAudit(app),
      r = await f.reserve();
    return {
      method: 'POST',
      url: f.root + '/confirmations',
      headers: f.operator,
      payload: await f.confirmBody('depart', r.body.transfer_id),
    };
  },
  'POST /staff/normal-transfer/departures': async ({ app }) => {
    const f = await normalTransferAudit(app),
      r = await f.reserve();
    return {
      method: 'POST',
      url: f.root + '/departures',
      headers: f.operator,
      payload: await f.physicalBody('depart', r.body.transfer_id),
    };
  },
  'POST /staff/normal-transfer/receipts': async ({ app }) => {
    const f = await normalTransferAudit(app),
      r = await f.reserve();
    await f.physical('depart', r.body.transfer_id);
    return { method: 'POST', url: f.root + '/receipts', headers: f.operator, payload: await f.physicalBody('receive', r.body.transfer_id) };
  },
  'POST /staff/normal-transfer/cancellations': async ({ app }) => {
    const f = await normalTransferAudit(app),
      r = await f.reserve();
    return { method: 'POST', url: f.root + '/cancellations', headers: f.operator, payload: await f.cancelBody(r.body.transfer_id) };
  },
  'POST /staff/normal-checkout/drafts': async ({ app }) => {
    const f = await normalCheckoutAudit(app);
    return { method: 'POST', url: f.root + '/drafts', headers: f.operator, payload: f.payload };
  },
  'POST /staff/normal-checkout/confirmations': async ({ app }) => {
    const f = await normalCheckoutAudit(app);
    return { method: 'POST', url: f.root + '/confirmations', headers: f.operator, payload: await f.confirmPayload() };
  },
  'POST /staff/normal-checkout/checkouts': async ({ app }) => {
    const f = await normalCheckoutAudit(app),
      r = await f.call('POST', f.root + '/confirmations', f.operator, await f.confirmPayload());
    assert.equal(r.statusCode, 200, r.body);
    const o = r.json().original;
    return {
      method: 'POST',
      url: f.root + '/checkouts',
      headers: f.operator,
      payload: {
        ...f.key(),
        aggregate_id: f.aggregateId,
        expected_version: o.aggregate_version,
        draft_id: o.draft_id,
        expected_draft_version: o.draft_version,
        confirmation_id: o.confirmation_id,
        selection_hash: o.selection_hash,
      },
    };
  },
  'POST /staff/centre-readiness/{id}/material': async ({ app }) => {
    const f = await readinessFixture(app);
    return { method: 'POST', url: f.root + '/material', headers: f.manager, payload: await f.saveBody() };
  },
  'POST /staff/centre-readiness/{id}/submit': async ({ app }) => {
    const f = await readinessFixture(app);
    await f.save();
    return { method: 'POST', url: f.root + '/submit', headers: f.manager, payload: await f.submitBody() };
  },
  'POST /staff/centre-readiness/{id}/decisions': async ({ app }) => {
    const f = await readinessFixture(app);
    await f.save();
    await f.submit();
    return { method: 'POST', url: f.root + '/decisions', headers: f.mdrrmo, payload: await f.decideBody() };
  },
  'POST /staff/centre-readiness/{id}/assignments/{personId}': async ({ app }) => {
    const f = await readinessFixture(app);
    return {
      method: 'POST',
      url: f.root + '/assignments/viewer',
      payload: { client_uuid: randomUUID(), expected_version: 1, manager: false, mdrrmo: false, mdrrmo_office_id: null },
    };
  },
  'PUT /staff/centre-readiness/{id}/team': async ({ app }) => {
    const f = await readinessFixture(app);
    const { revision } = (await f.call('GET', f.root + '/team', f.sa)).json();
    return {
      method: 'PUT',
      url: f.root + '/team',
      payload: { client_uuid: randomUUID(), expected_revision: revision, manager_person_id: 'viewer', approver_person_id: 'mswdo2' },
    };
  },
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents': async ({ app }) => {
    const f = await originalAuditFixture(app);
    return { method: 'POST', url: f.root + '/intents', headers: f.sa, payload: f.body };
  },
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents/{uuid}/cancel': async ({ app }) => {
    const f = await originalAuditFixture(app);
    return { method: 'POST', url: f.root + '/intents/' + f.uuid + '/cancel', headers: f.sa, payload: {} };
  },
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents/{uuid}/transfer': async ({ app }) => {
    const f = await originalAuditFixture(app);
    assert.equal((await f.reserve()).statusCode, 200);
    const mp = multipart({}, { data: f.bytes, filename: 'Synthetic original.png', contentType: 'image/png' });
    return { method: 'POST', url: f.root + '/intents/' + f.uuid + '/transfer', headers: { ...f.sa, ...mp.headers }, payload: mp.payload };
  },
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/attach': async ({ app }) => {
    const f = await originalAuditFixture(app),
      file = await f.upload();
    return {
      method: 'POST',
      url: f.root + '/attach',
      headers: f.sa,
      payload: { client_uuid: randomUUID(), file_id: file, expected_version: 1, expected_configuration_version: 3, profile_revision: 1 },
    };
  },
  'POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/unlink': async ({ app }) => {
    const f = await originalAuditFixture(app),
      file = await f.upload();
    assert.equal(
      (
        await f.call('POST', f.root + '/attach', f.sa, {
          client_uuid: randomUUID(),
          file_id: file,
          expected_version: 1,
          expected_configuration_version: 3,
          profile_revision: 1,
        })
      ).statusCode,
      200,
    );
    return {
      method: 'POST',
      url: f.root + '/unlink',
      headers: f.sa,
      payload: {
        client_uuid: randomUUID(),
        file_id: file,
        expected_version: 2,
        expected_configuration_version: 4,
        profile_revision: 1,
        reason: 'Synthetic audit unlink',
      },
    };
  },
  'POST /staff/centre-configurations': async ({ app }) => {
    const f = await centreFixture(app);
    return {
      method: 'POST',
      url: '/staff/centre-configurations',
      payload: { client_uuid: randomUUID(), centre_id: f.id, profile_revision: 1 },
    };
  },
  'POST /staff/centre-configurations/{id}/inventory': async ({ app }) => {
    const f = await configurationFixture(app);
    return {
      method: 'POST',
      url: f.configPath + '/inventory',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 3,
        profile_revision: 1,
        inventory: { ...f.inventory, rooms: [{ ...f.inventory.rooms[0]!, people: 1 }] },
      },
    };
  },
  'POST /staff/centre-configurations/{id}/evidence': async ({ app }) => {
    const f = await configurationFixture(app);
    return {
      method: 'POST',
      url: f.configPath + '/evidence',
      payload: { client_uuid: randomUUID(), expected_version: 3, profile_revision: 1, fields: configurationEvidence() },
    };
  },
  'PUT /staff/centre-configurations/{id}/evidence/{evidence_id}': async ({ app }) => {
    const f = await configurationFixture(app);
    return {
      method: 'PUT',
      url: f.configPath + '/evidence/' + f.evidenceId,
      payload: {
        client_uuid: randomUUID(),
        expected_version: 1,
        expected_configuration_version: 3,
        profile_revision: 1,
        fields: { ...f.fields, finding: 'Synthetic revised finding' },
      },
    };
  },
  'POST /staff/centre-configurations/{id}/policy': async ({ app }) => {
    const f = await configurationFixture(app);
    return {
      method: 'POST',
      url: f.configPath + '/policy',
      payload: {
        client_uuid: randomUUID(),
        expected_version: 3,
        profile_revision: 1,
        policy: {
          source: 'Synthetic source',
          source_revision: '',
          context: '',
          requirements: '',
          proposed_roles: [],
          proposed_approver_ids: [],
          separation: 'unset',
          proposed_receiving_office_ids: [],
          effective: null,
          expires: null,
        },
      },
    };
  },
  'POST /staff/centre-configurations/{id}/submit': async ({ app }) => {
    const f = await configurationFixture(app);
    return {
      method: 'POST',
      url: f.configPath + '/submit',
      payload: { client_uuid: randomUUID(), expected_version: 3, profile_revision: 1 },
    };
  },
  'POST /staff/centre-configurations/{id}/withdraw': async ({ app }) => {
    const f = await configurationFixture(app);
    assert.equal(
      (await f.call('POST', f.configPath + '/submit', f.sa, { client_uuid: randomUUID(), expected_version: 3, profile_revision: 1 }))
        .statusCode,
      200,
    );
    return {
      method: 'POST',
      url: f.configPath + '/withdraw',
      payload: { client_uuid: randomUUID(), expected_version: 4, profile_revision: 1 },
    };
  },
  'POST /staff/centre-configurations/{id}/rebind': async ({ app }) => {
    const f = await configurationFixture(app);
    assert.equal(
      (
        await f.call('PATCH', f.path, f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          profile: { ...f.profile, address: 'Synthetic changed profile source' },
        })
      ).statusCode,
      200,
    );
    return {
      method: 'POST',
      url: f.configPath + '/rebind',
      payload: { client_uuid: randomUUID(), expected_version: 3, profile_revision: 2 },
    };
  },
  'POST /staff/centre-profiles': async ({ app }) => {
    const f = await centreFixture(app);
    return {
      method: 'POST',
      url: f.base,
      payload: { client_uuid: randomUUID(), profile: { ...f.profile, name: 'Synthetic audit ' + randomUUID() } },
    };
  },
  'POST /staff/centre-profiles/{id}/adopt': async ({ app, sa }) => {
    const f = await centreFixture(app);
    const b = f.bars[0]!;
    const old = await caller(app)('POST', '/staff/evacuation-centres', sa, {
      name: 'Synthetic legacy ' + randomUUID(),
      barangay: b.name,
      total_capacity: 5,
    });
    assert.equal(old.statusCode, 201, old.body);
    return {
      method: 'POST',
      url: f.base + '/' + old.json().id + '/adopt',
      payload: { client_uuid: randomUUID(), expected_version: old.json().version, profile: { ...f.profile, name: old.json().name } },
    };
  },
  'PATCH /staff/centre-profiles/{id}': async ({ app }) => {
    const f = await centreFixture(app);
    return {
      method: 'PATCH',
      url: f.path,
      payload: { client_uuid: randomUUID(), expected_version: 1, profile: { ...f.profile, address: 'Synthetic changed audit address' } },
    };
  },
  'POST /staff/centre-profiles/{id}/status': async ({ app }) => {
    const f = await centreFixture(app);
    return {
      method: 'POST',
      url: f.path + '/status',
      payload: { client_uuid: randomUUID(), expected_version: 1, reported_status: 'Full' },
    };
  },
  'POST /staff/centre-profiles/{id}/share': async ({ app }) => {
    const f = await centreFixture(app);
    return { method: 'POST', url: f.path + '/share', payload: await f.shareBody() };
  },
  'POST /staff/centre-profiles/{id}/withdraw': async ({ app }) => {
    const f = await centreFixture(app);
    await f.publish();
    return { method: 'POST', url: f.path + '/withdraw', payload: { client_uuid: randomUUID(), expected_version: 2 } };
  },
};
