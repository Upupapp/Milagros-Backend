import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { centreFixture } from './centre-fixtures.ts';
export const configurationEvidence = () => ({
  kind: 'capacity' as const,
  subject: 'Synthetic proposed limit',
  claimed_assessor: 'Synthetic claim',
  qualification_source: 'Synthetic unverified source',
  status: 'Not assessed' as const,
  room_id: null,
  limit: 0,
  unit: 'people' as const,
  source: 'Synthetic private source',
  source_revision: 'Synthetic rev',
  effective: null,
  expires: null,
  finding: 'Synthetic finding',
  action: 'Synthetic action',
});
export async function configurationFixture(app: FastifyInstance) {
  const f = await centreFixture(app),
    createBody = { client_uuid: randomUUID(), centre_id: f.id, profile_revision: 1 },
    created = await f.call('POST', '/staff/centre-configurations', f.sa, createBody);
  assert.equal(created.statusCode, 200, created.body);
  const configurationId = created.json().configuration_id as string,
    path = '/staff/centre-configurations/' + configurationId;
  const zone = randomUUID(),
    room = randomUUID(),
    inventory = {
      zones: [{ id: zone, name: 'Synthetic zone', archived: false }],
      rooms: [
        {
          id: room,
          zone_id: zone,
          name: 'Synthetic room',
          people: null,
          accessible: 'Unknown' as const,
          restrictions: '',
          archived: false,
        },
      ],
    };
  const inv = await f.call('POST', path + '/inventory', f.sa, {
    client_uuid: randomUUID(),
    expected_version: 1,
    profile_revision: 1,
    inventory,
  });
  assert.equal(inv.statusCode, 200, inv.body);
  const fields = configurationEvidence(),
    evidenceBody = { client_uuid: randomUUID(), expected_version: 2, profile_revision: 1, fields },
    evidence = await f.call('POST', path + '/evidence', f.sa, evidenceBody);
  assert.equal(evidence.statusCode, 200, evidence.body);
  return {
    ...f,
    configurationId,
    configPath: path,
    inventory,
    fields,
    evidenceId: evidence.json().resource_id as string,
    createBody,
    createReceipt: created.json(),
    evidenceBody,
    evidenceReceipt: evidence.json(),
  };
}
