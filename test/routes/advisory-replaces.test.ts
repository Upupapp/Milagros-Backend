// Server items, 25 Dec 2026: a new advisory carries which one it replaces. The link is a note: publishing the new one
// ends nothing, the old one still ends with its own replace (or withdraw) step.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const checks = { audience: true, action: true, equivalence: true };

describe('Advisories: which one a new advisory replaces', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());
  /** A published advisory to one community, and a draft for the whole municipality written to replace it. */
  async function pair() {
    const old = await alertFixture(app, sa, 'Published');
    const content = { ...old.content, title: 'Synthetic newer advisory', audience: 'municipality_public', community_ids: [] };
    const body = { client_uuid: randomUUID(), content, replaces_id: old.bundle.advisory.id };
    const draft = await old.request('POST', '/staff/alert-advisories', body, old.author, 201);
    const path = `/staff/alert-advisories/${draft.advisory.id}`;
    const step = (as: Record<string, string>, action: string, version: number, extra: object = { checks }) =>
      call('POST', `${path}/${action}`, as, { client_uuid: randomUUID(), expected_version: version, ...extra });
    return { old, content, draft, path, step };
  }

  it('both advisories show the link; publishing the new one leaves the old one live until its replace step', async () => {
    const { old, draft, path, step } = await pair();
    const oldId = old.bundle.advisory.id;
    const newId = draft.advisory.id;
    assert.equal(draft.advisory.replaces_id, oldId);
    assert.deepEqual(draft.replaces, [
      {
        id: oldId,
        version: old.bundle.advisory.version,
        title: old.content.title,
        state: 'Published',
        published_at: old.bundle.advisory.published_at,
        expires_at: old.content.expires_at,
        replaced: false,
      },
    ]);
    assert.deepEqual(draft.replaced_by, []);
    const before = (await call('GET', old.path, sa)).json();
    assert.deepEqual(
      before.replaced_by.map((l: { id: string; state: string; replaced: boolean }) => [l.id, l.state, l.replaced]),
      [[newId, 'Draft', false]],
    );

    // Whoever wrote it still can't approve it.
    let b = (await step(old.author, 'review', draft.advisory.version)).json();
    assert.notEqual((await step(old.author, 'approve', b.advisory.version)).statusCode, 200);
    b = (await step(sa, 'review', b.advisory.version)).json();
    b = (await step(sa, 'approve', b.advisory.version)).json();
    const published = await step(sa, 'publish', b.advisory.version, {});
    assert.equal(published.statusCode, 200, published.body);

    const live = (await call('GET', old.path, sa)).json().advisory;
    assert.equal(live.state, 'Published', 'publishing the new one does not end the old one');
    assert.equal(live.superseded_by, null);
    assert.equal(live.version, old.bundle.advisory.version);
    assert.equal((await call('GET', `/citizen/alert-advisories/${oldId}`, old.citizen)).json().state, 'current');

    // The link carries what the replace step needs.
    const link = published.json().replaces[0];
    const replaced = await call('POST', `/staff/alert-advisories/${link.id}/supersede`, sa, {
      client_uuid: randomUUID(),
      expected_version: link.version,
      reason: 'Synthetic newer version',
      replacement_id: newId,
    });
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.equal(replaced.json().advisory.state, 'Superseded');
    assert.deepEqual(
      replaced.json().replaced_by.map((l: { id: string; replaced: boolean }) => [l.id, l.replaced]),
      [[newId, true]],
    );
    const after = (await call('GET', path, sa)).json().replaces;
    assert.deepEqual(
      after.map((l: { id: string; state: string; replaced: boolean }) => [l.id, l.state, l.replaced]),
      [[oldId, 'Superseded', true]],
    );
  });

  it('an advisory replaced without the link written first still shows both ends', async () => {
    const old = await alertFixture(app, sa, 'Published', true);
    const next = await alertFixture(app, sa, 'Published', true, { title: 'Synthetic replacement advisory' });
    assert.equal(next.bundle.advisory.replaces_id, null);
    assert.deepEqual(next.bundle.replaces, []);
    await old.request('POST', old.path + '/supersede', {
      client_uuid: randomUUID(),
      expected_version: old.bundle.advisory.version,
      reason: 'Synthetic newer version',
      replacement_id: next.bundle.advisory.id,
    });
    const links = (await call('GET', next.path, sa)).json().replaces;
    assert.deepEqual(
      links.map((l: { id: string; replaced: boolean }) => [l.id, l.replaced]),
      [[old.bundle.advisory.id, true]],
    );
  });

  it('the link can be changed on a draft, keeps its approval, and is locked once published', async () => {
    const { old, content, draft, path, step } = await pair();
    let b = (await step(sa, 'review', draft.advisory.version)).json();
    b = (await step(sa, 'approve', b.advisory.version)).json();
    const edit = (version: number, extra: object) =>
      call('PATCH', path, old.author, { client_uuid: randomUUID(), expected_version: version, content, ...extra });
    const same = await edit(b.advisory.version, {});
    assert.equal(same.statusCode, 200, same.body);
    assert.equal(same.json().advisory.replaces_id, old.bundle.advisory.id, 'left out, the link stays');
    assert.equal(same.json().advisory.version, b.advisory.version);
    const cleared = await edit(b.advisory.version, { replaces_id: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().advisory.replaces_id, null);
    assert.deepEqual(cleared.json().replaces, []);
    assert.equal(cleared.json().advisory.state, 'Approved');
    const published = (await step(sa, 'publish', cleared.json().advisory.version, {})).json();
    const locked = await edit(published.advisory.version, { replaces_id: old.bundle.advisory.id });
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.json().error.code, 'ADVISORY_CONTENT_LOCKED');
  });

  it('refuses itself, another office’s, a never published and an unknown advisory', async () => {
    const { old, content, draft, path } = await pair();
    const make = (extra: object, as = old.author) =>
      call('POST', '/staff/alert-advisories', as, { client_uuid: randomUUID(), content, ...extra });
    const refused = (r: Awaited<ReturnType<typeof make>>, reason: string) => {
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'INVALID_REPLACED_ADVISORY');
      assert.deepEqual(r.json().error.details, { field: 'replaces_id', reason });
    };
    refused(await make({ replaces_id: draft.advisory.id }), 'NEVER_PUBLISHED');
    refused(
      await call('PATCH', path, old.author, {
        client_uuid: randomUUID(),
        expected_version: draft.advisory.version,
        content,
        replaces_id: draft.advisory.id,
      }),
      'SAME_ADVISORY',
    );
    const other = (await app.deps.store.repo(C.offices).all()).find((o) => o.id !== old.office.id)!;
    refused(await make({ content: { ...content, office_id: other.id }, replaces_id: old.bundle.advisory.id }, sa), 'OTHER_OFFICE');
    assert.equal((await make({ replaces_id: randomUUID() })).statusCode, 404);
  });

  it('someone limited to one barangay sees that a town-wide advisory replaces theirs, not what it says', async () => {
    const { old, draft, step } = await pair();
    const barangay = (await app.deps.store.repo(C.barangays).require(old.account.barangay_id)).name;
    await old.request('PUT', '/staff/users/viewer/grants', {
      scope: [barangay],
      tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View'] } } },
    });
    await old.request('PUT', '/staff/alert-office-access/viewer', { expected_version: 0, office_ids: [old.office.id] });
    const viewer = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('GET', `/staff/alert-advisories/${draft.advisory.id}`, viewer)).statusCode, 403);
    const before = await call('GET', old.path, viewer);
    assert.equal(before.statusCode, 200, before.body);
    assert.deepEqual(before.json().replaced_by, [], 'a draft outside their barangay is not mentioned');
    assert.equal((await call('GET', old.path, sa)).json().replaced_by[0].id, draft.advisory.id, 'its own office sees the draft');
    let b = (await step(sa, 'review', draft.advisory.version)).json();
    b = (await step(sa, 'approve', b.advisory.version)).json();
    const published = await step(sa, 'publish', b.advisory.version, {});
    assert.equal(published.statusCode, 200, published.body);
    const seen = await call('GET', old.path, viewer);
    assert.equal(seen.statusCode, 200, seen.body);
    const [link] = seen.json().replaced_by;
    assert.equal(link.id, draft.advisory.id);
    assert.equal(link.title, null);
    assert.equal(link.expires_at, null);
  });
});
