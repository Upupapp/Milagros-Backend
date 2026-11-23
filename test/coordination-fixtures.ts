import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { bearer, signIn } from './helpers.ts';
import { caller } from './request-helpers.ts';
import { LGU_HOTLINES } from '../src/modules/coordination/seed.ts';
let fixtureNumber = 0;
/** The demo boot seeds the LGU's published hotlines (BE-06). Lifecycle tests start from an empty directory, so remove them. */
export async function withoutSeededHotlines(app: FastifyInstance) {
  const phones = new Set(LGU_HOTLINES.map((h) => h.phone));
  for (const r of await app.deps.store.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 501 }))
    if (r.number && phones.has(r.number)) await app.deps.store.repo(C.hotlines).delete(r.id);
}
export async function coordinationFixture(app: FastifyInstance) {
  await withoutSeededHotlines(app);
  const n = ++fixtureNumber;
  const call = caller(app);
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  const bars = await app.deps.store.repo(C.barangays).find({ limit: 2 });
  const at = app.deps.clock.now().toISOString();
  const until = new Date(app.deps.clock.now().getTime() + 3600000).toISOString();
  const data = {
    name: 'Synthetic coordination ' + n,
    organization: 'Synthetic agency only',
    group: 'Agency' as const,
    office_id: office.id,
    barangay_ids: [bars[0]!.id],
    event_ids: [],
    centre_ids: [],
    phone: '+999000' + String(n).padStart(6, '0'),
    website: 'https://agency.example.invalid/contact/' + n,
    visibility: 'public' as const,
    public_location: 'Synthetic public location; no routing claim',
    private_location: 'Synthetic internal location',
    public_source_label: 'Synthetic public source statement',
    source_evidence: 'Synthetic private source evidence',
    source_checked_at: at,
    source_expires_at: until,
    fallback: 'Synthetic manual-copy fallback; no live call',
    private_note: 'Synthetic private note',
  };
  const base = '/staff/coordination-contacts';
  const body = { client_uuid: randomUUID(), data };
  const created = await call('POST', base, sa, body);
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().entity_id as string;
  const path = base + '/' + id;
  const raw = () => app.deps.store.repo(C.hotlines).require(id);
  const read = async (headers = sa) => {
    const r = await call('GET', path, headers);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const verifyBody = async () => ({
    client_uuid: randomUUID(),
    expected_version: (await raw()).version,
    attested: true as const,
    checked_at: at,
    expires_at: until,
    evidence: 'Synthetic actual-staff attestation only',
  });
  async function verify() {
    const b = await verifyBody();
    const r = await call('POST', path + '/verify', sa, b);
    assert.equal(r.statusCode, 200, r.body);
    return { body: b, receipt: r.json() };
  }
  async function publish() {
    await verify();
    const body = { client_uuid: randomUUID(), expected_version: (await raw()).version };
    const r = await call('POST', path + '/publish', sa, body);
    assert.equal(r.statusCode, 200, r.body);
    return { body, receipt: r.json() };
  }
  async function grant(actions: string[] = ['View', 'Edit coordination contacts', 'View coordination audit']) {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['coordination-directory'], items: { 'Coordination directory': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function assign(
    a = { lgu: false, office_ids: [office.id], barangay_ids: [bars[0]!.id], event_ids: [] as string[], centre_ids: [] as string[] },
  ) {
    const old = await app.deps.store.repo(C.directoryAccess).findOne({ person_id: 'viewer' });
    const r = await call('PUT', '/staff/coordination-access/viewer', sa, { ...a, expected_version: old?.version ?? 0 });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  return { call, sa, viewer, office, bars, data, body, id, path, raw, read, at, until, verifyBody, verify, publish, grant, assign };
}
