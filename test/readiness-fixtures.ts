import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { configurationFixture } from './configuration-fixtures.ts';
import { bearer, signIn } from './helpers.ts';
import { actions } from '../src/modules/centre-readiness/basis.ts';
import { View, type MaterialType } from '../src/modules/centre-readiness/schemas.ts';
export async function readinessFixture(app: FastifyInstance) {
  const f = await configurationFixture(app),
    root = '/staff/centre-readiness/' + f.id;
  const office = await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' });
  assert.ok(office);
  async function grant(person: string, list = actions, scope: 'lgu' | string[] = 'lgu') {
    const r = await f.call('PUT', '/staff/users/' + person + '/grants', f.sa, {
      scope,
      tabs: {
        sakuna: {
          subs: ['centre-readiness', 'evacuee-monitoring'],
          items: { 'Centre readiness': list, 'Evacuee monitoring': ['View', 'View evacuee needs'] },
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  for (const person of ['viewer', 'mswdo2', 'editor1']) await grant(person);
  const manager = bearer(await signIn(app, 'viewer@milagros-admin.test')),
    mdrrmo = bearer(await signIn(app, 'mswdo2@milagros-admin.test')),
    both = bearer(await signIn(app, 'editor1@milagros-admin.test'));
  async function assign(person: string, managerRole: boolean, mdrrmoRole: boolean, version = 0) {
    const b = {
      client_uuid: randomUUID(),
      expected_version: version,
      manager: managerRole,
      mdrrmo: mdrrmoRole,
      mdrrmo_office_id: mdrrmoRole ? office!.id : null,
    };
    const r = await f.call('POST', root + '/assignments/' + person, f.sa, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, receipt: r.json() };
  }
  await assign('viewer', true, false);
  await assign('mswdo2', false, true);
  await assign('editor1', true, true);
  async function read(headers = manager) {
    const r = await f.call('GET', root, headers);
    assert.equal(r.statusCode, 200, r.body);
    return View.parse(r.json());
  }
  const material: MaterialType = {
    source: 'SYNTHETIC sourced declaration; no real facility endorsement',
    source_revision: 'SYNTHETIC-1',
    evidence: [{ id: f.evidenceId, version: 1 }],
    effective: new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
    expires: null,
    centre_limit: 10,
    ready: 'yes',
    rooms: [{ room_id: f.inventory.rooms[0]!.id, limit: 10, ready: 'yes', accessible: 'yes', medical: 'yes', assisted: 'yes' }],
    opening: {
      intent: 'establish',
      source: 'SYNTHETIC explicit empty canonical opening reviewed',
      remaining_present: 0,
      remaining_reserved: 0,
      basis_reviewed: true,
      non_overlap: true,
    },
  };
  async function saveBody(value = material, headers = manager) {
    const v = await read(headers);
    assert.ok(v.basis);
    return {
      client_uuid: randomUUID(),
      expected_version: v.declaration?.version ?? 0,
      expected_material_version: v.declaration?.material_version ?? 0,
      expected_basis_hash: v.basis.basis_hash,
      material: structuredClone(value),
    };
  }
  async function submitBody(headers = manager) {
    const v = await read(headers);
    assert.ok(v.basis && v.declaration);
    return {
      client_uuid: randomUUID(),
      expected_version: v.declaration.version,
      expected_material_version: v.declaration.material_version,
      expected_basis_hash: v.basis.basis_hash,
    };
  }
  async function decideBody(decision: 'approved' | 'changes_requested' = 'approved', headers = mdrrmo) {
    const v = await read(headers);
    assert.ok(v.declaration?.submission);
    return {
      ...(await submitBody(headers)),
      submission_id: v.declaration.submission.id,
      decision,
      reason: 'SYNTHETIC explicit designated decision',
    };
  }
  async function save(value = material, headers = manager) {
    const b = await saveBody(value, headers),
      r = await f.call('POST', root + '/material', headers, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, outcome: r.json() };
  }
  async function submit(headers = manager) {
    const b = await submitBody(headers),
      r = await f.call('POST', root + '/submit', headers, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, outcome: r.json() };
  }
  async function decide(decision: 'approved' | 'changes_requested' = 'approved', headers = mdrrmo) {
    const b = await decideBody(decision, headers),
      r = await f.call('POST', root + '/decisions', headers, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, outcome: r.json() };
  }
  return {
    ...f,
    root,
    office,
    manager,
    mdrrmo,
    both,
    grant,
    assign,
    read,
    material,
    saveBody,
    submitBody,
    decideBody,
    save,
    submit,
    decide,
  };
}
