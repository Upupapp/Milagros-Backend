import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C } from '../src/data/collections.ts';
import { actions, PURPOSE } from '../src/modules/centre-review/schemas.ts';
import { bootstrap } from '../src/modules/centre-review/service.ts';
import { originalFixture } from './original-fixtures.ts';
import { bearer, signIn } from './helpers.ts';
export async function reviewFixture(app: FastifyInstance) {
  const f = await originalFixture(app),
    file = await f.upload();
  const attached = await f.call('POST', f.root + '/attach', f.sa, {
    client_uuid: randomUUID(),
    file_id: file,
    expected_version: 1,
    expected_configuration_version: 3,
    profile_revision: 1,
  });
  assert.equal(attached.statusCode, 200, attached.body);
  const roles = [
      ['viewer', 'preparer'],
      ['mswdo2', 'reviewer'],
      ['editor1', 'editor'],
      ['tawad1', 'reviewer'],
    ] as const,
    actors = [];
  for (const [person, role] of roles) {
    const reviewActions =
      role === 'preparer'
        ? ['View', 'View review private', 'View review history', 'Prepare administrative review', 'Submit administrative review']
        : role === 'editor'
          ? ['View', 'View review private', 'View review history', 'Edit review provenance']
          : ['View', 'View review private', 'View review history', 'Decide administrative review', 'Revoke administrative review'];
    const granted = await f.call('PUT', '/staff/users/' + person + '/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['centre-configuration', 'centre-administrative-review'],
          items: {
            'Centre configuration': ['View', 'View private configuration evidence', 'View configuration history'],
            'Centre administrative review': reviewActions,
          },
        },
      },
    });
    assert.equal(granted.statusCode, 200, granted.body);
    const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: person });
    assert.ok(profile);
    actors.push({
      person,
      role,
      user: profile.user_id,
      headers: bearer(await signIn(app, person + '@milagros-admin.test')) as Record<string, string>,
      reviewActions,
    });
  }
  const effective = new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
    expires = new Date(app.deps.clock.now().getTime() + 3600000).toISOString();
  const input = {
    configuration_id: f.configurationId,
    fixture_key: 'S05-OP-I-SYNTHETIC-ONLY' as const,
    purpose: PURPOSE,
    source: 'SYNTHETIC fixture technical policy',
    source_revision: 'SYNTHETIC-1',
    effective,
    expires,
    revoked: false,
    required_evidence_ids: [f.evidenceId],
    require_originals: true,
    designations: actors.map((a) => ({
      user_id: a.user,
      person_id: a.person,
      role: a.role,
      purpose: PURPOSE,
      qualification_source: 'SYNTHETIC purpose qualification fixture',
      qualification_revision: 'SYNTHETIC-Q1',
      effective,
      expires,
      revoked: false,
    })),
  };
  const policy = await app.deps.store.run((tx) => bootstrap({ server: app } as Pick<FastifyRequest, 'server'>, tx, input));
  const [A, B, E, D] = actors;
  assert.ok(A && B && E && D);
  const root = f.configPath + '/administrative-review',
    call = (method: string, path: string, actor = A, body?: unknown) => f.call(method as 'GET' | 'POST', root + path, actor.headers, body);
  const manifest = async () => {
    const q = await call('GET', '/manifest');
    assert.equal(q.statusCode, 200, q.body);
    return q.json();
  };
  async function prepare(predecessor: string | null = null, head = 0) {
    const body = {
      client_uuid: randomUUID(),
      manifest: await manifest(),
      predecessor_id: predecessor,
      expected_lineage_version: head,
      reason: 'SYNTHETIC explicit review preparation',
    };
    const q = await call('POST', '/cases', A, body);
    assert.equal(q.statusCode, 200, q.body);
    return { id: q.json().case_id as string, body, receipt: q.json() };
  }
  async function submit(id: string, version = 1) {
    const b = { client_uuid: randomUUID(), expected_version: version },
      q = await call('POST', '/cases/' + id + '/submit', A, b);
    assert.equal(q.statusCode, 200, q.body);
    return q.json();
  }
  async function decide(id: string, version = 2, actor = B) {
    const b = {
        client_uuid: randomUUID(),
        expected_version: version,
        outcome: 'administratively_approved',
        reason: 'SYNTHETIC technical administrative decision only',
      },
      q = await call('POST', '/cases/' + id + '/decide', actor, b);
    assert.equal(q.statusCode, 200, q.body);
    return { body: b, receipt: q.json() };
  }
  return { ...f, file, policy, input, actors, A, B, E, D, root, call, manifest, prepare, submit, decide, allActions: actions };
}
