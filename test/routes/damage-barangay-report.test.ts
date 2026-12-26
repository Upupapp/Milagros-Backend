import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { roleByKey } from '../../src/modules/access/portal/roles.ts';
import { emptyContent } from '../../src/modules/damage/schemas.ts';
import { damageFixture } from '../damage-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/**
 * S14, decided 26 Dec 2026: on a disaster day the barangay is there first, so its hall sends the first damage report of its own
 * barangay, also one given by phone without a photo. The MDRRMO checks and approves it.
 */
const HALL = ['View', 'Edit assessment', 'Submit assessment'];
const PHONED = 'Phone or radio call';

describe('damage reports: the barangay sends the first one', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let hall: H;
  let event: string;
  let tawad: string;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    hall = bearer(await signIn(app, staff('viewer')));
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: ['Tawad'],
      tabs: { sakuna: { subs: ['damage-and-needs'], items: { 'Damage & needs': HALL } } },
    });
    assert.equal(r.statusCode, 200, r.body);
    const f = await damageFixture(app, sa);
    // Its own draft (made by the Super Admin for Tawad) is taken away, so Tawad has no report yet in this disaster.
    await app.deps.store.repo(C.damageAssessments).delete(f.b.assessment.id);
    event = f.event.id;
    tawad = f.barangay.id;
  });
  afterEach(async () => app.close());

  const office = async () => (await call('GET', '/staff/damage-context', hall)).json().offices as { id: string; name: string }[];
  const report = async (over: Record<string, unknown> = {}, by = hall, barangay = tawad) =>
    call('POST', '/staff/damage-assessments', by, {
      client_uuid: randomUUID(),
      event_id: event,
      barangay_id: barangay,
      office_id: (await office())[0]!.id,
      data: { ...emptyContent(), observed_at: app.deps.clock.now().toISOString(), source: 'Barangay Secretary', method: PHONED, ...over },
    });
  const act = (id: string, action: string, by: H, version: number, more: Record<string, unknown> = {}) =>
    call('POST', `/staff/damage-assessments/${id}/${action}`, by, {
      client_uuid: randomUUID(),
      expected_version: version,
      source: 'By phone',
      ...more,
    });
  const notices = async (person: string) => {
    const who = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: person }))!;
    return (await app.deps.store.repo(C.staffNotices).find({ where: { user_id: who.user_id } })).filter((n) =>
      /damage report/.test(n.title),
    );
  };

  it('the Punong Barangay and the Barangay Secretary write and send, and approve nothing', () => {
    for (const k of ['punong-barangay', 'barangay-secretary'])
      assert.deepEqual(roleByKey(k)!.grant['sakuna']!.items['Damage & needs'], HALL, k);
  });

  it('needs no office of its own: the report goes to the MDRRMO, for its own barangay only', async () => {
    const offices = await office();
    assert.deepEqual(
      offices.map((o) => o.name),
      [(await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.name],
    );
    assert.equal((await call('GET', '/staff/damage-context', hall)).json().photo_optional_by_phone, true);
    const made = await report();
    assert.equal(made.statusCode, 201, made.body);
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== tawad)!;
    assert.equal((await report({}, hall, other.id)).statusCode, 403);
    const seen = (await call('GET', '/staff/damage-assessments', hall)).json().items as { barangay: string }[];
    assert.deepEqual([...new Set(seen.map((r) => r.barangay))], ['Tawad']);
  });

  it('a report given by phone is sent and approved without a photo, and is counted', async () => {
    const made = (await report({ families: 12, houses_total: 3 })).json();
    const id = made.assessment.id as string;
    const sent = await act(id, 'submit', hall, made.assessment.version);
    assert.equal(sent.statusCode, 200, sent.body);
    // The MDRRMO hears that it waits and that nobody has been there yet; the hall can't approve its own.
    const told = await notices('mdrrmo-head');
    const ask = told.length ? told : await notices('sa');
    assert.match(ask[0]!.title, /Tawad waits for your approval/);
    assert.match(ask[0]!.detail, /nobody has seen it on site yet/);
    assert.equal((await act(id, 'validate', hall, sent.json().assessment.version)).statusCode, 403);

    const ok = await act(id, 'validate', sa, sent.json().assessment.version, {
      evidence_attested: true,
      evidence_digest: sent.json().evidence_digest,
    });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().validation_current, true);
    assert.deepEqual(ok.json().currentness_reasons, []);
    const sums = (await call('GET', `/staff/damage-events/${event}/consolidation`, sa)).json();
    assert.equal(sums.families.known_sum, 12);
    assert.match((await notices('viewer'))[0]!.title, /for Tawad is approved/);
  });

  it('a report from a visit still needs its photo, also when a call is ticked beside the visit', async () => {
    for (const method of ['Site visit', `Site visit; ${PHONED}`, 'Barangay report']) {
      const made = (await report({ method })).json();
      const r = await act(made.assessment.id, 'submit', hall, made.assessment.version);
      assert.equal(r.statusCode, 409, method);
      assert.equal(r.json().error.code, 'SUBMISSION_EVIDENCE_REQUIRED');
      await app.deps.store.repo(C.damageAssessments).delete(made.assessment.id);
    }
  });

  it('a returned report tells the hall what to correct, and it can send it again', async () => {
    const made = (await report()).json();
    const id = made.assessment.id as string;
    const sent = (await act(id, 'submit', hall, made.assessment.version)).json();
    const back = await act(id, 'correction', sa, sent.assessment.version, { reason: 'Say how many families' });
    assert.equal(back.statusCode, 200, back.body);
    const told = await notices('viewer');
    assert.match(told[0]!.title, /for Tawad was returned/);
    assert.match(told[0]!.detail, /Say how many families/);
    const saved = await call('PATCH', `/staff/damage-assessments/${id}`, hall, {
      client_uuid: randomUUID(),
      expected_version: back.json().assessment.version,
      data: { ...back.json().assessment.data, families: 9 },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal((await act(id, 'submit', hall, saved.json().assessment.version)).statusCode, 200);
  });

  it('staff of the whole town without an assigned office still see no report', async () => {
    await report();
    await call('PUT', '/staff/users/viewer/grants', sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['damage-and-needs'], items: { 'Damage & needs': HALL } } },
    });
    assert.deepEqual((await call('GET', '/staff/damage-assessments', hall)).json().items, []);
    assert.deepEqual(await office(), []);
  });
});
