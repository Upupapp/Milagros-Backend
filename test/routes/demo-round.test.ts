// Demo round: plain messages, categories for Balita writers (QA8-01) and the test-record cleanup. Synthetic data only.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { plainMessage } from '../../src/lib/plain-copy.ts';
import { readZip } from '../../src/lib/zip.ts';
import { findTestRecords, removeTestRecords } from '../../src/modules/content/demo-cleanup.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('demo round', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let editor: H, writer: H, perlita: H;
  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    // BE-13: the Publish holder is the Information office head (mio1); the sample editor1 holds no Publish since portal FE-21.
    editor = bearer(await signIn(app, staff('mio1')));
    perlita = bearer(await signIn(app, PERLITA));
    const sa = bearer(await signIn(app, staff('sa')));
    const cur = (await call('GET', '/staff/users/mswdo2', sa)).json().person;
    assert.equal(
      (
        await call('PUT', '/staff/users/mswdo2/grants', sa, {
          tabs: { ...cur.tabs, balita: { subs: ['balita-posts'], items: { 'Balita posts': ['View', 'Write'] } } },
        })
      ).statusCode,
      200,
    );
    writer = bearer(await signIn(app, staff('mswdo2')));
  });
  after(() => app.close());

  it('messages read as plain product language; the code stays', async () => {
    assert.equal(
      plainMessage(403, 'Exporting advisories needs Export reports on Advisories & alerts (Q-17)'),
      'Exporting advisories needs Export reports on Advisories & alerts',
    );
    assert.equal(plainMessage(403, 'Finish registration first (POST /api/v1/citizen/register)'), 'Finish registration first');
    assert.equal(
      plainMessage(409, 'The family changed. Reload it (QA9-01).'),
      'The family changed. Reload it.',
      'only the tag goes; the message stays',
    );
    assert.equal(plainMessage(400, 'Choose how to pay: GCash, Maya, Onsite'), 'Choose how to pay: GCash, Maya, Onsite');
    assert.equal(plainMessage(400, 'Sample: confirm with the office'), 'Sample: confirm with the office', 'honesty labels stay');
    const nf = await call('GET', '/staff/nowhere', editor);
    assert.deepEqual(
      [nf.statusCode, nf.json().error.code, nf.json().error.message],
      [404, 'NOT_FOUND', 'This page or action does not exist.'],
    );
    const e = await call('GET', '/staff/overview-exports/sakuna?format=pdf', writer);
    assert.ok(!/\(Q-\d+\)|QA\d|canonical|endpoint|API/.test(e.json().error.message), e.json().error.message);
  });

  it('QA9-03: no export file prints a raw key, true/false, a decision code or "Synthetic"', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const text = (b: Buffer) =>
      [...readZip(b)]
        .filter(([k]) => /^(xl\/worksheets|word\/document)/.test(k))
        .map(([, v]) => v.toString('utf8').replace(/<[^>]+>/g, ' '))
        .join(' ');
    const bad: string[] = [];
    for (const page of ['sakuna', 'dokyu', 'tulong', 'residents', 'payments']) {
      for (const format of ['xlsx', 'docx']) {
        const r = await call('GET', `/staff/overview-exports/${page}?format=${format}`, sa);
        assert.equal(r.statusCode, 200, `${page} ${format}`);
        const t = text(r.rawPayload).replace(/milagros-[a-z0-9-]+\.(xlsx|docx|pdf)/g, '');
        for (const m of t.matchAll(/\b[a-z]+_[a-z0-9_]+\b|\b(true|false)\b|\bQ-\d+|\bSynthetic\b|\([A-Z]+_[A-Z_]+\)/g))
          bad.push(`${page}.${format}: ${m[0]}`);
      }
    }
    // The Sakuna page exports (xlsx) and the Balita summary (xlsx, docx) too.
    const scan = (name: string, b: Buffer) => {
      for (const m of text(b)
        .replace(/milagros-[a-z0-9-]+\.(xlsx|docx|pdf)/g, '')
        .matchAll(/\b[a-z]+_[a-z0-9_]+\b|\b(true|false)\b|\bQ-\d+|\bSynthetic\b|\([A-Z]+_[A-Z_]+\)|\b[A-Z]+_[A-Z_]{3,}\b/g))
        bad.push(`${name}: ${m[0]}`);
    };
    for (const d of [
      'incident-register',
      'incident-analytics',
      'evacuation-centres',
      'centre-analytics',
      'advisories',
      'advisory-analytics',
    ]) {
      const r = await call('GET', `/staff/sakuna-exports/${d}?format=xlsx`, sa);
      if (r.statusCode === 200) scan(d, r.rawPayload);
    }
    for (const format of ['xlsx', 'docx']) {
      const r = await call('POST', '/staff/balita/export', editor, { format });
      assert.equal(r.statusCode, 200, r.body.slice(0, 200));
      scan(`balita.${format}`, r.rawPayload);
    }
    assert.deepEqual([...new Set(bad)], []);
  });

  it('Q-56: can_export on every overview equals what the export route allows', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const treasurer = bearer(await signIn(app, staff('treasurer1')));
    const pages: Array<[string, string]> = [
      ['/staff/service-analytics?kind=dokyu', 'dokyu'],
      ['/staff/service-analytics?kind=tulong', 'tulong'],
      ['/staff/payment-analytics', 'payments'],
      ['/staff/resident-analytics', 'residents'],
      ['/staff/sakuna-analytics/incidents', 'sakuna'],
      ['/staff/sakuna-analytics/evacuation-centres', 'sakuna'],
      ['/staff/sakuna-analytics/advisories', 'sakuna'],
      ['/staff/sakuna-analytics/summary', 'sakuna'],
    ];
    for (const who of [sa, treasurer, writer]) {
      for (const [path, page] of pages) {
        const r = await call('GET', path, who);
        if (r.statusCode !== 200) continue;
        const ex = await call('GET', `/staff/overview-exports/${page}?format=xlsx`, who);
        assert.equal(r.json().can_export, ex.statusCode === 200, `${path}: ${ex.statusCode}`);
      }
    }
    assert.equal((await call('GET', '/staff/payment-analytics', treasurer)).json().can_export, true);
    assert.equal((await call('GET', '/staff/service-analytics?kind=dokyu', treasurer)).json().can_export, false);
  });

  it('display names: Sample checkout and Sample arrival pages, the "Edit review source" action; keys unchanged', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const cat = (await call('GET', '/staff/access/catalog', sa)).json();
    const sakuna = cat.tabs.find((t: { key: string }) => t.key === 'sakuna');
    const subs = new Map(sakuna.subs.map((x: { slug: string; display_label: string }) => [x.slug, x.display_label]));
    assert.equal(subs.get('synthetic-checkout'), 'Sample checkout');
    assert.equal(subs.get('synthetic-arrival'), 'Sample arrival');
    const withLabel = cat.tabs.find((t: { actions: string[] }) => t.actions.includes('Edit review provenance'));
    assert.equal(withLabel.action_labels['Edit review provenance'], 'Edit review source');
    assert.equal(
      sakuna.subs.find((x: { slug: string }) => x.slug === 'synthetic-arrival').label,
      'Synthetic arrival',
      'the label stays the grant key',
    );
  });

  it('QA8-01: a Balita writer reads the categories (read only); editing them still needs Categories & tags', async () => {
    const r = await call('GET', '/staff/categories', writer);
    assert.equal(r.statusCode, 200, r.body);
    assert.ok(r.json().items.length > 0);
    assert.equal((await call('POST', '/staff/categories', writer, { name: 'Synthetic' })).statusCode, 403);
    const other = bearer(await signIn(app, staff('tawad1')));
    assert.equal((await call('GET', '/staff/categories', other)).statusCode, 403, 'no Balita writing and no categories page: no list');
  });

  it('the cleanup lists, then removes test records with an audit row each; samples and real posts stay', async () => {
    const make = async (title: string, body: string) => {
      const r = await call('POST', '/staff/posts', editor, { title, body });
      assert.equal(r.statusCode, 201, r.body);
      await call('POST', `/staff/posts/${r.json().id}/publish`, editor);
      return r.json().id as string;
    };
    const t1 = await make('TEST post please ignore', 'Checking the feed.');
    const t2 = await make('Road repair schedule', 'Side-by-side check of the portal and the app.');
    const keep = await make('Road repair schedule for Monday', 'Expect delays near the plaza.');
    const c1 = (await call('POST', `/posts/${keep}/comments`, perlita, { body: 'QA comment from the run' })).json().id as string;
    const c2 = (await call('POST', `/posts/${keep}/comments`, perlita, { body: 'Thank you for the notice!' })).json().id as string;
    await call('POST', `/posts/${t1}/comments`, perlita, { body: 'A comment on the test post' });
    const samples = (await app.deps.store.repo(C.posts).all()).filter((p) => p.is_sample).length;
    const found = await app.deps.store.run((tx) => findTestRecords(tx));
    assert.deepEqual(
      found.map((i) => [i.kind, i.id]).sort(),
      [
        ['comment', c1],
        ['post', t1],
        ['post', t2],
      ].sort(),
    );
    assert.equal(found.find((i) => i.id === t1)!.comments, 1);
    // A dry run is just the list: nothing changed yet.
    assert.ok(await app.deps.store.repo(C.posts).get(t1));
    assert.equal(await removeTestRecords(app.deps.store, found), 3);
    assert.equal(await app.deps.store.repo(C.posts).get(t1), null);
    assert.equal(await app.deps.store.repo(C.posts).get(t2), null);
    assert.ok(await app.deps.store.repo(C.posts).get(keep));
    assert.equal(await app.deps.store.repo(C.postComments).get(c1), null);
    assert.ok(await app.deps.store.repo(C.postComments).get(c2));
    assert.equal(await app.deps.store.repo(C.postComments).count({ post_id: t1 }), 0, 'its comments went with the post');
    assert.equal((await app.deps.store.repo(C.posts).all()).filter((p) => p.is_sample).length, samples, 'samples stay');
    const rows = (await app.deps.store.repo(C.auditLog).all()).filter((a) => a.action.startsWith('demo_cleanup.'));
    assert.deepEqual(rows.map((a) => a.action).sort(), [
      'demo_cleanup.comment_removed',
      'demo_cleanup.post_removed',
      'demo_cleanup.post_removed',
    ]);
    assert.equal((await app.deps.store.run((tx) => findTestRecords(tx))).length, 0, 'a second run finds nothing');
  });
});
