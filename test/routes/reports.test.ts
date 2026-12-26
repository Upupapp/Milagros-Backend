import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { cellDateTime } from '../../src/lib/format-date.ts';
import { csvCell, toCsv } from '../../src/modules/reports/service.ts';
import { NICANOR, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';

describe('dashboard, work queue, search and exports (Sprint 27)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let viewer: H;
  let tawad1: H;
  let mswdo2: H;
  const drain = () => app.deps.background.drain();

  async function grant(id: string, tab: string, subs: string[], items: Record<string, string[]>) {
    const cur = (await call('GET', `/staff/users/${id}`, sa)).json().person;
    const res = await call('PUT', `/staff/users/${id}/grants`, sa, { tabs: { ...cur.tabs, [tab]: { subs, items } } });
    assert.equal(res.statusCode, 200, res.body);
    return bearer(await signIn(app, staff(id)));
  }
  async function download(h: H, fileId: string) {
    const u = await call('GET', `/files/${fileId}/url`, h);
    assert.equal(u.statusCode, 200, u.body);
    return (await app.inject({ method: 'GET', url: u.json().path })).body;
  }

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  });
  after(async () => app.close());

  it('shows scoped counts only for the tabs a person can open', async () => {
    // Every role opens the overview since 26 Dec 2026; without it the page is refused.
    tawad1 = await grant('tawad1', 'dashboard', ['my-work-queue'], { 'My work queue': ['View'] });
    assert.equal((await call('GET', '/staff/dashboard', tawad1)).statusCode, 403, 'My work queue only');
    const all = (await call('GET', '/staff/dashboard', sa)).json();
    assert.equal(all.figures, 'live');
    const v = (c: { cards: Array<{ tab: string; key: string; value: number }> }, tab: string, key: string) =>
      c.cards.find((x) => x.tab === tab && x.key === key)?.value;
    assert.equal(v(all, 'residents', 'registered'), (await app.deps.store.repo(C.residentAccounts).all()).length);
    for (const t of ['residents', 'dokyu', 'tulong', 'sakuna', 'payments', 'support'])
      assert.ok(
        all.cards.some((c: { tab: string }) => c.tab === t),
        t,
      );
    tawad1 = await grant('tawad1', 'dashboard', ['overview', 'my-work-queue'], { Overview: ['View'], 'My work queue': ['View'] });
    const t = (await call('GET', '/staff/dashboard', tawad1)).json();
    assert.deepEqual(t.scope, ['Tawad']);
    assert.equal(v(t, 'residents', 'registered'), (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Tawad' })).length);
    assert.equal(v(t, 'payments', 'pending'), undefined, 'no Payments tab, no payment cards');
  });

  it('lists only work this person can act on, oldest first', async () => {
    // A Tawad resident waiting for verification.
    const email = `queue.${randomUUID().slice(0, 8)}@example.com`;
    const reg = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: 'Queue',
        last_name: 'Tawadnon',
        birthdate: '1990-01-01',
        sex: 'Female',
        mobile: '09175552701',
        email,
        barangay: 'Tawad',
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    );
    assert.equal(reg.statusCode, 201, reg.body);
    const h = bearer(await signIn(app, email, 'Sample-Pass1'));
    assert.equal(
      (
        await call('POST', '/citizen/verification', h, {
          id_type: 'PhilSys',
          id_scan_file_id: await uploadAs(app, h, 'id_scan'),
          selfie_file_id: await uploadAs(app, h, 'selfie'),
          terms_accepted: true,
        })
      ).statusCode,
      201,
    );
    const q = (await call('GET', '/staff/work-queue', tawad1)).json();
    assert.ok(q.items.some((i: { kind: string; who: string }) => i.kind === 'verification' && i.who.includes('Tawadnon')));
    assert.ok(q.items.every((i: { barangay: string | null }) => i.barangay === 'Tawad'));
    const sorted = [...q.items].sort((a: { since: string }, b: { since: string }) => a.since.localeCompare(b.since));
    assert.deepEqual(
      q.items.map((i: { id: string }) => i.id),
      sorted.map((i: { id: string }) => i.id),
    );
    const m = (await call('GET', '/staff/work-queue', mswdo2)).json();
    assert.ok(!m.items.some((i: { kind: string }) => i.kind === 'verification'));
    assert.ok(
      m.items.every((i: { kind: string; barangay: string }) =>
        i.kind === 'tulong' || i.kind === 'dokyu' ? ['Tawad', 'Bacolod'].includes(i.barangay) : true,
      ),
    );
    assert.equal((await call('GET', '/staff/work-queue', viewer)).json().items.length, 0, 'View-only has nothing to act on');
  });

  it('searches only records the person can open, like the portal', async () => {
    const s = (await call('GET', '/staff/search?q=perlita', sa)).json();
    assert.equal(s.items[0].title, 'Perlita Quiambao');
    assert.ok(s.items[0].open.startsWith('MM-RES-'));
    assert.equal((await call('GET', '/staff/search?q=perlita', tawad1)).json().total, 0, 'Perlita lives in Matanglad');
    const r = (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Tawad' }))[0]!;
    const byRef = (await call('GET', `/staff/search?q=${encodeURIComponent(r.resident_no)}`, tawad1)).json();
    assert.equal(byRef.items[0].open, r.resident_no, 'a reference however it is typed');
    assert.ok(
      (await call('GET', '/staff/search?q=clearnace', sa)).json().items.some((i: { title: string }) => /Clearance/.test(i.title)),
      'a slip is forgiven',
    );
    const pages = (await call('GET', '/staff/search?q=broadcasts', tawad1)).json();
    assert.equal(pages.total, 0, 'pages of tabs tawad1 cannot open are hidden');
    assert.equal((await call('GET', '/staff/search?q=boreal', sa)).json().did_you_mean, 'burial');
    assert.equal((await call('GET', '/staff/search', sa)).statusCode, 400);
  });

  it('exports CSV through a job, scoped, audited and readable only by the requester', async () => {
    assert.equal((await call('POST', '/staff/exports', viewer, { dataset: 'residents' })).statusCode, 403, 'View is not Export');
    const nic = bearer(await signIn(app, NICANOR));
    await call('POST', '/citizen/problem-reports', nic, {
      client_uuid: randomUUID(),
      category: 'Other',
      text: '=HYPERLINK("http://evil.example","click me")',
    });
    const e = await call('POST', '/staff/exports', sa, { dataset: 'residents', barangay: 'Tawad' });
    assert.equal(e.statusCode, 202, e.body);
    assert.equal(e.json().status, 'Queued');
    await drain();
    const done = (await call('GET', `/staff/exports/${e.json().id}`, sa)).json();
    assert.equal(done.status, 'Ready');
    assert.equal(done.rows, (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Tawad' })).length);
    const csv = await download(sa, done.file_id);
    assert.ok(csv.replace(/^\uFEFF/, '').startsWith('resident_no,name,barangay,status,sex,registered_at'));
    // Standards batch 1: a time cell is "YYYY-MM-DD HH:mm" in Manila time, the form the SitRep CSV uses.
    const firstAccount = (await app.deps.store.repo(C.residentAccounts).all({ barangay: 'Tawad' })).find((a) => a.resident_no)!;
    const registered = csv
      .split('\r\n')
      .find((l) => l.startsWith(`${firstAccount.resident_no},`))!
      .split(',')
      .at(-1);
    assert.equal(registered, cellDateTime(firstAccount.created_at));
    assert.match(registered!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    assert.equal((await call('GET', `/files/${done.file_id}`, viewer)).statusCode, 403);
    assert.equal((await call('GET', `/staff/exports/${e.json().id}`, viewer)).statusCode, 404);
    const audit = await app.deps.store.repo(C.auditLog).all({ action: 'export.create' });
    assert.ok(audit.some((a) => a.entity_id === e.json().id));

    const p = await call('POST', '/staff/exports', sa, { dataset: 'problem_reports' });
    await drain();
    const pcsv = await download(sa, (await call('GET', `/staff/exports/${p.json().id}`, sa)).json().file_id);
    assert.ok(pcsv.includes(`"'=HYPERLINK(""http://evil.example"",""click me"")"`), 'formula neutralised');

    mswdo2 = await grant('mswdo2', 'dashboard', ['my-work-queue', 'reports-and-exports'], {
      'My work queue': ['View'],
      'Reports & exports': ['View', 'Export'],
    });
    assert.equal((await call('POST', '/staff/exports', mswdo2, { dataset: 'payments' })).json().error.code, 'NO_ACCESS');
    assert.equal(
      (await call('POST', '/staff/exports', mswdo2, { dataset: 'requests', barangay: 'Matanglad' })).json().error.code,
      'OUT_OF_SCOPE',
    );
    const mr = await call('POST', '/staff/exports', mswdo2, { dataset: 'requests' });
    assert.equal(mr.statusCode, 202, mr.body);
    await drain();
    const rows = (await download(mswdo2, (await call('GET', `/staff/exports/${mr.json().id}`, mswdo2)).json().file_id))
      .trim()
      .split('\r\n')
      .slice(1);
    for (const line of rows) assert.ok(/,(Tawad|Bacolod),/.test(line), line);
    assert.equal((await call('GET', '/staff/exports', mswdo2)).json().items.length, 1);
  });

  it('writes RFC 4180 cells', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('+639171234567'), "'+639171234567");
    assert.equal(csvCell(null), '');
    assert.equal(toCsv(['a'], [[1]]), '\uFEFFa\r\n1\r\n');
  });
});
