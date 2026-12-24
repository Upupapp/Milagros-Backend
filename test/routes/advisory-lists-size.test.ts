// 25 Dec 2026: past 500 advisories, expired ones included, the staff list and every resident's list were refused, so a
// typhoon's advisories could not be read in the app. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';

it('lists every advisory past 500: the ones in effect now always reach the app, and the staff list is whole', async () => {
  const clock = new ManualClock('2026-10-22T00:00:00.000Z');
  const app = await buildDemoApp({}, { clock }),
    { store } = app.deps;
  try {
    const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const f = await alertFixture(app, sa, 'Published');
    const advisories = store.repo(C.alertAdvisories);
    const { id: first, version: _v, created_at: _c, updated_at: _u, ...published } = await advisories.require(f.bundle.advisory.id);
    /** Another published advisory like the first one, with this content instead. */
    const like = (content: Partial<typeof published.content>) => ({
      ...published,
      advisory_id: randomUUID(),
      content: { ...published.content, ...content },
    });
    const municipal = { audience: 'municipality_public' as const, community_ids: [] };
    const expired = { issued_at: '2026-10-01T00:00:00.000Z', expires_at: '2026-10-02T00:00:00.000Z' };
    await advisories.insertMany(Array.from({ length: 505 }, () => like({ ...municipal, ...expired })));
    // For a community that is neither this resident's nor one the staff list knows.
    await advisories.insertMany(Array.from({ length: 3 }, () => like({ community_ids: [randomUUID()] })));
    clock.advance(1000);
    const latest = (await advisories.insert(like({ ...municipal, level: 'danger' }))).id;

    /** Every page, as the app reads them: until no next page is given. */
    const pages = async (path: string, headers?: Record<string, string>) => {
      const rows: Array<{ id: string; state: string }> = [];
      let cursor: string | null = null;
      do {
        const next: string = cursor ? '&cursor=' + encodeURIComponent(cursor) : '';
        const r = await app.inject({ method: 'GET', url: `/api/v1${path}limit=50${next}`, ...(headers ? { headers } : {}) });
        assert.equal(r.statusCode, 200, r.body);
        const page = r.json() as { items: typeof rows; next_cursor: string | null };
        rows.push(...page.items);
        cursor = page.next_cursor;
      } while (cursor);
      assert.equal(new Set(rows.map((x) => x.id)).size, rows.length, 'nothing listed twice');
      return rows;
    };
    const current = (rows: Array<{ id: string; state: string }>) => rows.filter((x) => x.state === 'current').map((x) => x.id);

    const resident = await pages('/citizen/alert-feed?', f.citizen);
    assert.equal(resident.length, 507);
    assert.deepEqual(current(resident), [first, latest]);
    const guest = await pages('/public/alert-feed?');
    assert.equal(guest.length, 506);
    assert.deepEqual(current(guest), [latest]);

    assert.equal((await pages('/staff/alert-advisories?', sa)).length, 507);
    assert.deepEqual(
      (await pages('/staff/alert-advisories?level=danger&state=Published&', sa)).map((x) => x.id),
      [latest],
    );
    const overview = await f.request('GET', '/staff/command-overview');
    assert.equal(overview.advisory_coverage.data.current_published_advisories, 2);
    assert.equal(overview.advisory_coverage.data.current_municipality_public_advisories, 1);

    const { managed } = await f.request('GET', '/staff/sakuna-analytics/advisories');
    assert.equal(managed.status, 'available');
    assert.equal(managed.data.in_effect_now, 2);

    // The older advisories, with 501 already taken over by the new ones.
    const older = {
      title: 'Synthetic older advisory',
      body: 'Synthetic older message',
      level: 'info' as const,
      audience_barangays: [],
      status: 'Archived' as const,
      created_by: 'Synthetic author',
      published_at: null,
      published_by: null,
      expires_at: null,
      notified: 0,
    };
    await store.repo(C.advisories).insertMany(Array.from({ length: 501 }, () => ({ ...older, alert_managed: true })));
    clock.advance(1000);
    const waiting = await store.repo(C.advisories).insert(older);
    const legacy = await pages(`/staff/alert-legacy-advisories?office_id=${f.office.id}&`, sa);
    assert.equal(legacy.at(-1)?.id, waiting.id);
  } finally {
    await app.close();
  }
});
