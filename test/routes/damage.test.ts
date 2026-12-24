import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, multipart, signIn, PERLITA } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture, damageSender } from '../damage-fixtures.ts';
import type { ContentType } from '../../src/modules/damage/schemas.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';

describe('BE-S08 damage assessment lifecycle and isolation', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let viewer: Record<string, string>;
  let citizen: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    citizen = bearer(await signIn(app, PERLITA));
  });
  afterEach(() => app.close());
  async function grant(actions: string[], scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['damage-and-needs'], items: { 'Damage & needs': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function assign(ids: string[]) {
    const old = await app.deps.store.repo(C.damageAccess).findOne({ person_id: 'viewer' });
    const r = await call('PUT', '/staff/damage-office-access/viewer', sa, { expected_version: old?.version ?? 0, office_ids: ids });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function action(path: string, name: string, version: number, extra: object = {}, as = sa) {
    return call('POST', `${path}/${name}`, as, {
      client_uuid: randomUUID(),
      expected_version: version,
      source: 'Synthetic review',
      ...extra,
    });
  }
  it('enforces dedicated actions, municipal review, office/barangay scopes and citizen isolation', async () => {
    const f = await damageFixture(app, sa);
    assert.equal((await call('GET', f.path)).statusCode, 401);
    assert.equal((await call('GET', f.path, citizen)).statusCode, 403);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    await grant(['View']);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    await assign([f.office.id]);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 200);
    assert.equal(
      (await call('PATCH', f.path, viewer, { client_uuid: randomUUID(), expected_version: 1, data: f.b.assessment.data })).statusCode,
      403,
    );
    await grant(['View'], ['Bacolod']);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    assert.equal((await call('GET', `/staff/damage-assessments?event_id=${f.event.id}`, viewer)).json().items.length, 0);
    await grant(['Validate assessment', 'Consolidate assessments'], ['Tawad']);
    assert.equal((await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, viewer)).statusCode, 403);
    await assign([]);
    assert.equal((await call('GET', `${f.path}/history`, viewer)).statusCode, 403);
  });
  it('lists by name who can follow up a need, for the office and barangay only, without turned-off accounts', async () => {
    const f = await damageFixture(app, sa);
    const at = (barangay = f.barangay.id) => `/staff/damage-owners?office_id=${f.office.id}&barangay_id=${barangay}`;
    const ids = async (headers = sa) => {
      const r = await call('GET', at(), headers);
      assert.equal(r.statusCode, 200, r.body);
      return (r.json().items as { person_id: string; name: string }[]).map((p) => p.person_id);
    };
    assert.equal((await call('GET', at(), citizen)).statusCode, 403);
    assert.ok((await ids()).includes('sa'));
    assert.ok(!(await ids()).includes('viewer'), 'no office yet');
    await grant(['View']);
    assert.equal((await call('GET', at(), viewer)).statusCode, 403);
    await assign([f.office.id]);
    assert.ok((await ids(viewer)).includes('viewer'));
    const items = (await call('GET', at(), sa)).json().items as { name: string }[];
    assert.deepEqual(
      items.map((p) => p.name),
      items.map((p) => p.name).sort((a, b) => a.localeCompare(b)),
    );
    await grant(['View'], ['Bacolod']);
    assert.ok(!(await ids()).includes('viewer'), 'the person covers another barangay');
    assert.equal((await call('GET', at(), viewer)).statusCode, 403);
    await grant(['View']);
    const user = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!.user_id;
    const row = (await app.deps.store.repo(C.users).get(user))!;
    await app.deps.store.repo(C.users).update(user, { disabled_at: app.deps.clock.now().toISOString() }, row.version);
    assert.ok(!(await ids()).includes('viewer'), 'a turned-off account is not offered');
  });
  it('keeps exact original PDF bytes, blocks signed URLs and revokes byte access immediately', async () => {
    const f = await damageFixture(app, sa);
    const r = await call('GET', `${f.path}/evidence/${f.file.id}/raw`, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.rawPayload, f.bytes);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(createHash('sha256').update(r.rawPayload).digest('hex'), f.file.sha256);
    assert.equal((await call('GET', `/files/${f.file.id}/url`, sa)).statusCode, 403);
    await grant(['View']);
    await assign([f.office.id]);
    assert.equal((await call('GET', `${f.path}/evidence/${f.file.id}/raw`, viewer)).statusCode, 200);
    await assign([]);
    assert.equal((await call('GET', `${f.path}/evidence/${f.file.id}/raw`, viewer)).statusCode, 403);
    assert.equal((await call('DELETE', `/files/${f.file.id}`, sa)).statusCode, 409);
  });
  it('requires valid evidence and review digest; supports correction and immutable prior snapshots', async () => {
    const f = await damageFixture(app, sa, 'submitted');
    assert.equal((await action(f.path, 'validate', f.b.assessment.version)).statusCode, 409);
    let r = await action(f.path, 'validate', f.b.assessment.version, { evidence_attested: true, evidence_digest: f.b.evidence_digest });
    assert.equal(r.statusCode, 200, r.body);
    const validated = r.json();
    assert.equal(
      (
        await call('PATCH', f.path, sa, {
          client_uuid: randomUUID(),
          expected_version: validated.assessment.version,
          data: f.b.assessment.data,
        })
      ).statusCode,
      409,
    );
    await app.deps.storage.delete(f.file.key);
    assert.equal((await call('GET', `${f.path}/evidence/${f.file.id}/raw`, sa)).statusCode, 404);
    r = await action(f.path, 'correction', validated.assessment.version, { reason: 'Replace unavailable original evidence' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().assessment.validated_revision, null);
    assert.equal((await action(f.path, 'submit', r.json().assessment.version)).statusCode, 409);
    const hist = (await call('GET', `${f.path}/history`, sa)).json().items;
    assert.ok(
      hist.some(
        (h: { snapshot: { status: string; data: { evidence_ids: string[] } } }) =>
          h.snapshot.status === 'validated' && h.snapshot.data.evidence_ids[0] === f.file.id,
      ),
    );
  });
  it('uses stable command idempotency, rejects UUID payload reuse, stale versions and invalid transitions', async () => {
    const f = await damageFixture(app, sa);
    const body = { client_uuid: randomUUID(), expected_version: 1, data: { ...f.b.assessment.data, method: 'Revised method' } };
    const first = await call('PATCH', f.path, sa, body);
    assert.equal(first.statusCode, 200, first.body);
    const replay = await call('PATCH', f.path, sa, body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().assessment.version, first.json().assessment.version);
    assert.equal((await call('PATCH', f.path, sa, { ...body, data: f.b.assessment.data })).statusCode, 409);
    assert.equal((await call('PATCH', f.path, sa, { ...body, client_uuid: randomUUID() })).statusCode, 409);
    assert.equal(
      (
        await action(f.path, 'validate', first.json().assessment.version, {
          evidence_attested: true,
          evidence_digest: first.json().evidence_digest,
        })
      ).statusCode,
      409,
    );
    const nochange = await call('PATCH', f.path, sa, {
      ...body,
      client_uuid: randomUUID(),
      expected_version: first.json().assessment.version,
    });
    assert.equal(nochange.statusCode, 200, nochange.body);
    assert.equal(nochange.json().assessment.version, first.json().assessment.version);
  });
  it('preserves null versus zero and exact PHP cents; excludes preliminary or reopened content', async () => {
    const f = await damageFixture(app, sa);
    const data = structuredClone(f.b.assessment.data);
    data.families = 0;
    data.categories[0]!.estimate_php = '999999999999.99';
    data.categories[0]!.source = 'Synthetic estimate';
    data.categories[0]!.description = 'Housing damage';
    let r = await call('PATCH', f.path, sa, { client_uuid: randomUUID(), expected_version: 1, data });
    assert.equal(r.statusCode, 200, r.body);
    let aggregate = await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, sa);
    assert.equal(aggregate.json().sources.length, 0);
    r = await action(f.path, 'submit', r.json().assessment.version, {}, await damageSender(app));
    assert.equal(r.statusCode, 200, r.body);
    r = await action(f.path, 'validate', r.json().assessment.version, {
      evidence_attested: true,
      evidence_digest: r.json().evidence_digest,
    });
    assert.equal(r.statusCode, 200, r.body);
    aggregate = await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, sa);
    assert.equal(aggregate.statusCode, 200, aggregate.body);
    const a = aggregate.json();
    assert.equal(a.families.known_sum, 0);
    assert.equal(a.people.known_sum, null);
    assert.equal(a.category_estimates[0].known_sum_php, '999999999999.99');
    assert.equal(a.economic_loss_total, null);
    await action(f.path, 'correction', r.json().assessment.version, { reason: 'Recheck housing loss' });
    assert.equal((await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, sa)).json().sources.length, 0);
  });
  it('rejects invalid dates, ambiguous events, precision, coverage and cross-barangay identity references', async () => {
    const f = await damageFixture(app, sa);
    for (const patch of [
      { observed_at: '2026-10-15T00:01:00Z' },
      { observed_at: '2026-10-14T15:59:00Z' },
      { families: -1 },
      { family_ids: [randomUUID()] },
      { complete_coverage: true },
      { people: 0, person_ids: [randomUUID()] },
      { categories: f.b.assessment.data.categories.map((c) => ({ ...c, estimate_php: '1.001' })) },
    ]) {
      const r = await call('PATCH', f.path, sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        data: { ...f.b.assessment.data, ...patch },
      });
      assert.equal(r.statusCode, 400, r.body);
    }
    // Server items (25 Dec 2026): each date refusal names the box and says which rule it broke.
    for (const [observed_at, details] of [
      ['2026-10-15T00:01:00Z', { field: 'observed_at', reason: 'IN_FUTURE' }],
      ['2026-10-14T15:59:00Z', { field: 'observed_at', reason: 'BEFORE_DISASTER_STARTED', started_on: '2026-10-15' }],
    ] as const) {
      const refused = await call('PATCH', f.path, sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        data: { ...f.b.assessment.data, observed_at },
      });
      assert.equal(refused.json().error.code, 'INVALID_DAMAGE_CONTENT');
      assert.deepEqual(refused.json().error.details, details);
    }
    const r = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: f.event.name.toUpperCase(),
      started_on: f.event.started_on,
      source: 'Synthetic duplicate',
    });
    assert.equal(r.statusCode, 409, r.body);
    // The year typed as "26" (edge check J2, 25 Dec 2026).
    const early = await call('POST', '/staff/damage-events', sa, {
      client_uuid: randomUUID(),
      name: 'Sample flood',
      started_on: '0026-10-15',
    });
    assert.equal(early.statusCode, 400, early.body);
    assert.equal(early.json().error.code, 'DISASTER_START_TOO_EARLY');
    assert.equal(early.json().error.details.field, 'started_on');
  });
  it('validates actual uploaded PDF content and dedicated upload access', async () => {
    const f = await damageFixture(app, sa);
    const send = async (data: Buffer, h: Record<string, string>) => {
      const mp = multipart({ purpose: 'damage_evidence' }, { data, filename: 'synthetic.pdf', contentType: 'application/pdf' });
      return app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload });
    };
    assert.equal((await send(f.bytes, citizen)).statusCode, 403);
    assert.equal((await send(f.bytes, viewer)).statusCode, 403);
    assert.equal((await send(Buffer.from('%PDF-corrupt'), sa)).statusCode, 422);
    const uploaded = await send(f.bytes, sa);
    assert.equal(uploaded.statusCode, 201, uploaded.body);
    assert.equal(uploaded.json().sha256, f.file.sha256);
  });
  it('retains JPEG/PNG/WebP original bytes and dimensions rather than normalizing evidence', async () => {
    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const bytes = await sharp({ create: { width: 1300, height: 10, channels: 3, background: '#123456' } })
        [format]()
        .toBuffer();
      const mp = multipart(
        { purpose: 'damage_evidence' },
        { data: bytes, filename: `synthetic.${format}`, contentType: `image/${format}` },
      );
      const r = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...sa, ...mp.headers }, payload: mp.payload });
      assert.equal(r.statusCode, 201, r.body);
      const file = await app.deps.store.repo(C.files).require(r.json().id);
      assert.equal(file.width, 1300);
      assert.deepEqual(await app.deps.storage.get(file.key), bytes);
    }
  });
  it('deduplicates canonical heads/members and excludes validated records after membership drift', async () => {
    const f = await damageFixture(app, sa);
    // Seed identities are synthetic and canonical; use their registered barangay rather than prototype IDs.
    const family = (await app.deps.store.repo(C.families).find({ limit: 1 }))[0]!;
    assert.ok(family);
    const bgy = await app.deps.store.repo(C.barangays).require(family.barangay_id);
    const refs = await call('GET', `/staff/damage-barangays/${bgy.id}/families?office_id=${f.office.id}`, sa);
    assert.equal(refs.statusCode, 200, refs.body);
    const canonical = refs.json().items.find((x: { id: string }) => x.id === family.id);
    assert.ok(canonical);
    const people = canonical.people as Array<{ id: string; canonical_key: string }>;
    const ids = [...new Map(people.map((p) => [p.canonical_key, p.id])).values()];
    const data: ContentType = {
      ...f.b.assessment.data,
      family_ids: [family.id],
      person_ids: ids,
      families: 1,
      people: ids.length,
      complete_coverage: true,
      evidence_ids: [],
    };
    // Existing immutable evidence cannot be attached to a different assessment; create a fresh byte object.
    const mp = multipart({ purpose: 'damage_evidence' }, { data: f.bytes, filename: 'canonical.pdf', contentType: 'application/pdf' });
    const upload = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...sa, ...mp.headers }, payload: mp.payload });
    assert.equal(upload.statusCode, 201, upload.body);
    data.evidence_ids = [upload.json().id];
    let r;
    let path = f.path;
    if (bgy.id === f.barangay.id) r = await call('PATCH', path, sa, { client_uuid: randomUUID(), expected_version: 1, data });
    else {
      r = await call('POST', '/staff/damage-assessments', sa, {
        client_uuid: randomUUID(),
        event_id: f.event.id,
        barangay_id: bgy.id,
        office_id: f.office.id,
        data,
      });
      path = `/staff/damage-assessments/${r.json().assessment?.id}`;
    }
    assert.ok(r.statusCode < 300, r.body);
    r = await action(path, 'submit', r.json().assessment.version, {}, await damageSender(app));
    assert.equal(r.statusCode, 200, r.body);
    r = await action(path, 'validate', r.json().assessment.version, { evidence_attested: true, evidence_digest: r.json().evidence_digest });
    assert.equal(r.statusCode, 200, r.body);
    let aggregate = await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, sa);
    assert.equal(aggregate.json().unique_identified_people, ids.length);
    assert.equal(aggregate.json().deduplicated_totals_complete, true);
    const member = (await app.deps.store.repo(C.familyMembers).find({ where: { family_id: family.id } }))[0];
    if (member) await app.deps.store.repo(C.familyMembers).update(member.id, { linked_account_id: randomUUID() });
    else await app.deps.store.repo(C.families).update(family.id, { head_individual_id: randomUUID() });
    aggregate = await call('GET', `/staff/damage-events/${f.event.id}/consolidation`, sa);
    assert.equal(aggregate.statusCode, 200, aggregate.body);
    assert.equal(aggregate.json().sources.length, 0);
    r = await action(path, 'correction', r.json().assessment.version, { reason: 'Canonical membership changed' });
    assert.equal(r.statusCode, 200, r.body);
  });
  it('persists assessment, commands, immutable history and exact original bytes across a fresh process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-s08-'));
    await app.close();
    try {
      app = await buildDemoApp(
        { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'data'), STORAGE: 'local', UPLOADS_DIR: join(dir, 'uploads') },
        { clock: new ManualClock('2026-10-15T00:00:00.000Z') },
      );
      sa = bearer(await signIn(app, staff('sa')));
      const f = await damageFixture(app, sa, 'validated');
      await app.close();
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
        import {buildDemoApp,bearer,signIn} from './test/helpers.ts';
        import {ManualClock} from './src/ports/clock.ts';
        import {createHash} from 'node:crypto';
        const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:process.env.S08_DATA,STORAGE:'local',UPLOADS_DIR:process.env.S08_UPLOADS},{clock:new ManualClock('2026-10-15T00:00:00.000Z')});
        try {
          const headers=bearer(await signIn(app,'sa@milagros-admin.test'));
          const get=async(path)=>{const r=await app.inject({method:'GET',url:'/api/v1'+path,headers});if(r.statusCode!==200)throw new Error(r.body);return r;};
          const b=(await get(process.env.S08_PATH)).json();const h=(await get(process.env.S08_PATH+'/history')).json();const bytes=(await get(process.env.S08_PATH+'/evidence/'+process.env.S08_FILE+'/raw')).rawPayload;
          console.log(JSON.stringify({b,history:h.items.length,sha:createHash('sha256').update(bytes).digest('hex')}));
        }finally{await app.close();}
      `,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, S08_DATA: join(dir, 'data'), S08_UPLOADS: join(dir, 'uploads'), S08_PATH: f.path, S08_FILE: f.file.id },
          timeout: CHILD_TIMEOUT_MS,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const verified = JSON.parse(result.stdout);
      assert.deepEqual(verified.b, f.b);
      assert.equal(verified.history, 3);
      assert.equal(verified.sha, f.file.sha256);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
