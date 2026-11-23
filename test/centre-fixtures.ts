import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { bearer, signIn } from './helpers.ts';
import { caller } from './request-helpers.ts';
export async function centreFixture(app: FastifyInstance) {
  const call = caller(app),
    sa = bearer(await signIn(app, 'sa@milagros-admin.test')),
    viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const bars = await app.deps.store.repo(C.barangays).find({ limit: 2 });
  const profile = {
    name: 'Synthetic centre ' + randomUUID(),
    barangay_id: bars[0]!.id,
    address: 'Synthetic public address only',
    manager: 'Synthetic private manager',
    contact: 'Synthetic private contact',
    reported_capacity: null,
    reported_status: 'Open' as const,
    latitude: null,
    longitude: null,
    location_source: '',
    source_evidence: 'Synthetic private source evidence',
  };
  const body = { client_uuid: randomUUID(), profile };
  const base = '/staff/centre-profiles';
  const created = await call('POST', base, sa, body);
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().entity_id as string,
    path = base + '/' + id;
  const raw = () => app.deps.store.repo(C.evacuationCentres).require(id);
  const shareBody = async () => ({
    client_uuid: randomUUID(),
    expected_version: (await raw()).version,
    attested: true as const,
    checked_at: app.deps.clock.now().toISOString(),
    expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
    evidence: 'Synthetic authorized data-owner sharing test, no real facility endorsement',
  });
  async function publish() {
    const b = await shareBody();
    const r = await call('POST', path + '/share', sa, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, receipt: r.json() };
  }
  async function grant(
    actions = ['View', 'Edit centre profiles', 'View centre private', 'View centre history'],
    scope: 'lgu' | string[] = 'lgu',
  ) {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['centre-profiles'], items: { 'Centre profiles': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  return { call, sa, viewer, bars, profile, body, base, id, path, raw, shareBody, publish, grant };
}
