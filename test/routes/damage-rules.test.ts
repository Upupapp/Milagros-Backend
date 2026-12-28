// Live test of the portal's Sakuna module, 24 Dec 2026: the sender of a damage report validated it (C1.7, C1.7.r), and a
// report was saved on a disaster that had ended (I31).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { damageFixture, damageOffice, damageSender } from '../damage-fixtures.ts';

describe('Damage reports: a second person decides, and an ended disaster takes no more reports', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let head: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
  });
  afterEach(() => app.close());
  const act = (as: Record<string, string>, path: string, name: string, b: { assessment: { version: number }; evidence_digest: string }) =>
    call('POST', `${path}/${name}`, as, {
      client_uuid: randomUUID(),
      expected_version: b.assessment.version,
      source: 'Synthetic review',
      ...(name === 'validate' ? { evidence_attested: true, evidence_digest: b.evidence_digest } : {}),
      ...(name === 'correction' ? { reason: 'Recheck the families' } : {}),
    });

  it('the person who sent it, a Super Admin too, can neither validate nor return it; another person can', async () => {
    const f = await damageFixture(app, sa, 'draft');
    const sent = await act(sa, f.path, 'submit', f.b);
    assert.equal(sent.statusCode, 200, sent.body);
    for (const name of ['validate', 'correction']) {
      const r = await act(sa, f.path, name, sent.json());
      assert.equal(r.statusCode, 403, r.body);
      assert.equal(r.json().error.code, 'DAMAGE_SELF_REVIEW');
      assert.match(r.json().error.message, /another person/);
    }
    assert.equal((await app.deps.store.repo(C.damageAssessments).require(sent.json().assessment.id)).status, 'submitted');
    // Whoever sent it reads who checks it, and is never one of them (28 Dec 2026).
    const next = (await call('GET', `/staff/who-can/damage-report/${sent.json().assessment.id}`, sa)).json(),
      [me, other] = await Promise.all([sa, head].map(async (h) => (await call('GET', '/staff/me', h)).json().person.name));
    assert.deepEqual([next.waiting, next.mine, next.needs.action], [true, true, 'Validate assessment']);
    assert.ok(next.people.some((p: { name: string }) => p.name === other));
    assert.ok(!next.people.some((p: { name: string }) => p.name === me));
    const validated = await act(head, f.path, 'validate', sent.json());
    assert.equal(validated.statusCode, 200, validated.body);
    assert.equal(validated.json().assessment.status, 'validated');
    // Once another person validated it, reopening it for correction is not a decision on one's own report.
    const reopened = await act(sa, f.path, 'correction', validated.json());
    assert.equal(reopened.statusCode, 200, reopened.body);
  });

  it('somebody who follows up a need was deleted: saving and sending ask for somebody else, approving goes on (U6, 26 Dec 2026)', async () => {
    const need = { description: 'Rice for 40 families', quantity: '40', unit: 'packs' as const, proposed_resource_ref: null };
    const made = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 9', email: 'mdrrmo9@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const gone = made.json().person.id as string;
    const office = await damageOffice(app);
    const access = await call('PUT', `/staff/damage-office-access/${gone}`, sa, { expected_version: 0, office_ids: [office.id] });
    assert.equal(access.statusCode, 200, access.body);
    const f = await damageFixture(app, sa, 'draft', { needs: [{ ...need, owner_person_id: gone }] });
    const sent = await act(await damageSender(app), f.path, 'submit', f.b);
    assert.equal(sent.statusCode, 200, sent.body);
    const later = await damageFixture(app, sa, 'draft', { needs: [{ ...need, owner_person_id: gone }] });
    // An account that is turned off can't follow up anything either.
    assert.equal((await call('PATCH', `/staff/users/${gone}`, sa, { disabled: true })).statusCode, 200);
    assert.equal((await act(await damageSender(app), later.path, 'submit', later.b)).json().error.code, 'INVALID_DAMAGE_CONTENT');
    assert.equal((await call('DELETE', `/staff/users/${gone}`, sa)).statusCode, 204);

    // Sent before they left: the approver can't change it, and can still decide it.
    const validated = await act(sa, f.path, 'validate', sent.json());
    assert.equal(validated.statusCode, 200, validated.body);
    // Not sent yet: whoever writes it is told which need, and what to do.
    const refused = await act(await damageSender(app), later.path, 'submit', later.b);
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error.code, 'INVALID_DAMAGE_CONTENT');
    assert.match(refused.json().error.message, /^Choose somebody else to follow up “Rice for 40 families”\./);
    assert.deepEqual(refused.json().error.details, { field: 'needs', need: 0 });
    const chosen = await call('PATCH', later.path, sa, {
      client_uuid: randomUUID(),
      expected_version: later.b.assessment.version,
      data: { ...later.b.assessment.data, needs: [{ ...need, owner_person_id: 'sa' }] },
    });
    assert.equal(chosen.statusCode, 200, chosen.body);
    assert.equal((await act(await damageSender(app), later.path, 'submit', chosen.json())).statusCode, 200);
  });

  it('approved with a need whose person has left: its office hears that nobody follows it up, or the Super Admins if nobody is there', async () => {
    const store = app.deps.store;
    const made = await call('POST', '/staff/users', sa, { name: 'MDRRMO Staff 9', email: 'mdrrmo9@milagros-admin.test' });
    assert.equal(made.statusCode, 201, made.body);
    const gone = made.json().person.id as string;
    const office = await damageOffice(app);
    const access = await call('PUT', `/staff/damage-office-access/${gone}`, sa, { expected_version: 0, office_ids: [office.id] });
    assert.equal(access.statusCode, 200, access.body);
    const need = (description: string, owner_person_id: string) => ({
      description,
      quantity: '40',
      unit: 'packs' as const,
      owner_person_id,
      proposed_resource_ref: null,
    });
    const one = await damageFixture(app, sa, 'submitted', { needs: [need('Rice for 40 families', gone), need('Water', 'sa')] });
    const two = await damageFixture(app, sa, 'submitted', { needs: [need('Rice for 40 families', gone), need('Tarpaulins', gone)] });
    const fine = await damageFixture(app, sa, 'submitted', { needs: [need('Water', 'sa')] });
    assert.equal((await call('DELETE', `/staff/users/${gone}`, sa)).statusCode, 204);
    const writer = await damageSender(app);
    const told = async (as: Record<string, string>) =>
      ((await call('GET', '/staff/notices', as)).json().items as { title: string; detail: string; link: string }[]).filter((n) =>
        /nobody to follow/.test(n.title),
      );
    const approve = async (f: typeof one) => {
      const r = await act(sa, f.path, 'validate', f.b);
      assert.equal(r.statusCode, 200, r.body);
    };

    await approve(fine);
    assert.deepEqual(await told(writer), [], 'everybody named there is still here');
    await approve(one);
    const [notice, ...more] = await told(writer);
    assert.deepEqual(more, []);
    assert.equal(notice!.title, 'A need in Tawad has nobody to follow it up');
    assert.equal(notice!.link, `/sakuna/damage-and-needs/review/${one.b.assessment.id}`);
    assert.ok(!/Rice/.test(notice!.title + notice!.detail), 'what is needed stays in the report');
    assert.deepEqual(await told(sa), []);

    // Nobody writes damage reports for that office any more.
    for (const a of await store.repo(C.damageAccess).all()) await store.repo(C.damageAccess).delete(a.id);
    await approve(two);
    assert.deepEqual(
      (await told(sa)).map((n) => n.title),
      ['2 needs in Tawad have nobody to follow them up'],
    );
    assert.equal((await told(writer)).length, 1);
  });

  // 25 Dec 2026: on an office laptop five minutes fast, every new damage report and report was refused as later than now.
  it('the reads that Damage & needs and Reports & executive open with tell the server’s time; the access read never does', async () => {
    const clock = app.deps.clock as ManualClock;
    const read = async (path: string) => {
      const r = await call('GET', path, sa);
      assert.equal(r.statusCode, 200, r.body);
      return r;
    };
    const me = (await read('/staff/me')).body;
    for (const at of ['2026-10-15T00:01:00.000Z', '2026-10-15T00:02:30.000Z']) {
      clock.set(at);
      for (const path of ['/staff/damage-context', '/staff/disaster-report-context'])
        assert.equal((await read(path)).json().server_time, at, path);
      // The portal compares two of these whole, and starts its open pages over when they differ.
      assert.equal((await read('/staff/me')).body, me);
    }
  });

  it('the last send counts: a report the Super Admin returned and someone else sent again is the Super Admin’s to decide', async () => {
    const f = await damageFixture(app, sa, 'draft');
    let r = await act(sa, f.path, 'submit', f.b);
    assert.equal(r.statusCode, 200, r.body);
    r = await act(head, f.path, 'correction', r.json());
    assert.equal(r.statusCode, 200, r.body);
    r = await act(await damageSender(app), f.path, 'submit', r.json());
    assert.equal(r.statusCode, 200, r.body);
    r = await act(sa, f.path, 'validate', r.json());
    assert.equal(r.statusCode, 200, r.body);
  });

  it('a completed disaster refuses a new report, a change and a send with EVENT_ENDED; a sent one can still be validated', async () => {
    const draft = await damageFixture(app, sa, 'draft');
    const waiting = await damageFixture(app, sa, 'submitted');
    const end = async (eventId: string, state: 'completed' | 'active') => {
      const event = await app.deps.store.repo(C.damageEvents).require(eventId);
      const r = await call('PATCH', `/staff/disasters/${eventId}`, sa, { expected_version: event.version, state });
      assert.equal(r.statusCode, 200, r.body);
    };
    await end(draft.event.id, 'completed');
    await end(waiting.event.id, 'completed');
    const refused = (r: Awaited<ReturnType<typeof call>>) => {
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'EVENT_ENDED');
    };
    const saved = await call('PATCH', draft.path, sa, {
      client_uuid: randomUUID(),
      expected_version: draft.b.assessment.version,
      data: { ...draft.b.assessment.data, method: 'Changed after the end' },
    });
    refused(saved);
    assert.deepEqual(saved.json().error.details, { event_id: draft.event.id });
    refused(await act(sa, draft.path, 'submit', draft.b));
    const other = (await app.deps.store.repo(C.barangays).find({})).find((b) => b.id !== draft.barangay.id)!;
    refused(
      await call('POST', '/staff/damage-assessments', sa, {
        client_uuid: randomUUID(),
        event_id: draft.event.id,
        barangay_id: other.id,
        office_id: draft.office.id,
      }),
    );
    assert.equal((await app.deps.store.repo(C.damageAssessments).find({ where: { event_id: draft.event.id } })).length, 1);
    refused(await act(sa, waiting.path, 'correction', waiting.b));
    const validated = await act(sa, waiting.path, 'validate', waiting.b);
    assert.equal(validated.statusCode, 200, validated.body);
    // Marked active again, its reports can be changed again.
    await end(draft.event.id, 'active');
    const again = await call('PATCH', draft.path, sa, {
      client_uuid: randomUUID(),
      expected_version: draft.b.assessment.version,
      data: { ...draft.b.assessment.data, method: 'Changed after reopening' },
    });
    assert.equal(again.statusCode, 200, again.body);
  });
});
