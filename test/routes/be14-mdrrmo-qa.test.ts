// BE-14: the backend findings of QA-04 (MDRRMO / Sakuna) that need no owner decision. Synthetic advisories, sample staff
// and demo residents only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, type H } from '../request-helpers.ts';
import { alertFixture } from '../alert-fixtures.ts';

describe('BE-14: QA-04 MDRRMO backend fixes', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let f: Awaited<ReturnType<typeof alertFixture>>;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    // One S04 advisory in effect, municipality-wide.
    f = await alertFixture(app, sa, 'Published', true);
  });
  after(() => app.close());

  it('H6: an older-route advisory notifies nobody, so no resident gets a notice the app cannot open', async () => {
    const r = await verifiedCitizen(app, { first: 'Sample', last: 'Matanglad', mobile: '09175554141', barangay: 'Matanglad' });
    const d = await call('POST', '/staff/advisories', sa, {
      title: 'Sample older advisory',
      body: 'Sample older advisory body for BE-14 tests.',
      level: 'danger',
      audience_barangays: ['Matanglad'],
    });
    assert.equal(d.statusCode, 201, d.body);
    const pub = await call('POST', `/staff/advisories/${d.json().id}/publish?expected_version=${d.json().version}`, sa);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal(pub.json().notified, 0);
    await app.deps.background.drain();
    const notes = await app.deps.store.repo(C.notifications).all({ user_id: r.userId });
    assert.equal(notes.filter((n) => String(n.deep_link ?? '').startsWith('milagros://advisories/')).length, 0);
    // Kept as data: still listed for older clients (GET /advisories) and counted in its own analytics block.
    assert.ok((await call('GET', '/advisories?barangay=Matanglad')).json().items.some((a: { id: string }) => a.id === d.json().id));
    // No older-route advisory notice exists for anyone.
    assert.equal(await app.deps.store.repo(C.notifications).count({ kind: 'advisory.published' }), 0);
  });

  it('M3: the summary counts the advisories the board and the library list, not older ones', async () => {
    const list = await call('GET', '/staff/alert-advisories?state=Published', sa);
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().items.length, 1);
    const a = await call('GET', '/staff/sakuna-analytics/advisories', sa);
    assert.equal(a.statusCode, 200, a.body);
    const body = a.json();
    assert.equal(body.managed.data.in_effect_now, 1);
    assert.ok(body.legacy.data.in_effect_now >= 1, 'the older advisory published above stays in its own block');
    assert.deepEqual(body.summary, ['1 advisory is in effect now.']);
  });

  it('H2/H3: no advisory office reads ALERT_OFFICE_UNASSIGNED on the list, the context, compose and a record', async () => {
    const cur = (await call('GET', '/staff/users/viewer', sa)).json().person;
    assert.equal(
      (
        await call('PUT', '/staff/users/viewer/grants', sa, {
          scope: 'lgu',
          tabs: { ...cur.tabs, sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Edit advisory'] } } },
        })
      ).statusCode,
      200,
    );
    const viewer = bearer(await signIn(app, staff('viewer')));
    const list = await call('GET', '/staff/alert-advisories', viewer);
    assert.equal(list.statusCode, 200, list.body);
    assert.deepEqual(list.json().items, []);
    assert.equal(list.json().withheld_reason, 'ALERT_OFFICE_UNASSIGNED');
    const ctx = await call('GET', '/staff/alert-context', viewer);
    assert.equal(ctx.statusCode, 200, ctx.body);
    assert.deepEqual(ctx.json().offices, []);
    assert.equal(ctx.json().withheld_reason, 'ALERT_OFFICE_UNASSIGNED');
    const compose = await call('POST', '/staff/alert-advisories', viewer, {
      client_uuid: randomUUID(),
      content: { ...f.content, community_ids: [], audience: 'municipality_public' },
    });
    assert.equal(compose.statusCode, 403, compose.body);
    assert.equal(compose.json().error.code, 'ALERT_OFFICE_UNASSIGNED');
    const one = await call('GET', f.path, viewer);
    assert.equal(one.json().error.code, 'ALERT_OFFICE_UNASSIGNED');

    // Assigned by the person who manages Access control (a separate step; a role never assigns an office).
    assert.equal(
      (await call('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: 0, office_ids: [f.office.id] })).statusCode,
      200,
    );
    const after = await call('GET', '/staff/alert-advisories', viewer);
    assert.equal(after.json().withheld_reason, null);
    assert.ok(after.json().items.some((x: { id: string }) => x.id === f.bundle.advisory.id));
    assert.equal((await call('GET', '/staff/alert-context', viewer)).json().withheld_reason, null);
    // Another office's advisory still answers ALERT_OFFICE_OUT_OF_SCOPE (an office is assigned, just not that one).
    const other = (await app.deps.store.repo(C.offices).find({ limit: 30 })).find((o) => o.id !== f.office.id)!;
    assert.equal(
      (await call('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: 1, office_ids: [other.id] })).statusCode,
      200,
    );
    assert.equal((await call('GET', f.path, viewer)).json().error.code, 'ALERT_OFFICE_OUT_OF_SCOPE');
    // The Super Admin sees every office.
    assert.equal((await call('GET', '/staff/alert-advisories', sa)).json().withheld_reason, null);
  });
});
