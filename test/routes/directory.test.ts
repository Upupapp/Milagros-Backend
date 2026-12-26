import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';

describe('directory and settings (Sprint 24)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let viewer: H;
  let editor: H;

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    viewer = bearer(await signIn(app, staff('viewer')));
    editor = bearer(await signIn(app, staff('editor1')));
  });
  after(async () => app.close());

  it('serves the public directory in the app OfficeEntry keys with an ETag', async () => {
    const r = await call('GET', '/directory');
    assert.equal(r.statusCode, 200, r.body);
    const d = r.json();
    assert.equal(d.offices.length, 7);
    const mswdo = d.offices.find((o: { id: string }) => o.id === 'mswdo');
    for (const k of ['id', 'name', 'subtitle', 'headName', 'headTitle', 'headPhoto', 'handlesHeading', 'handles', 'fiveDays'])
      assert.ok(k in mswdo, k);
    assert.equal(mswdo.hours, 'Mon–Fri · 8:00 AM – 5:00 PM');
    assert.equal(d.offices[0].hours, 'Mon–Thu · 7:00 AM – 6:00 PM');
    assert.equal(d.officials.length, 12);
    assert.equal(d.barangay_halls.length, 27);
    assert.equal(d.hours.standard.find((h: { day: string }) => h.day === 'Friday').closed, true);
    const again = await app.inject({ method: 'GET', url: '/api/v1/directory', headers: { 'if-none-match': r.headers.etag as string } });
    assert.equal(again.statusCode, 304);
  });

  it("reads the Mayor's and Vice Mayor's offices from Elected officials, for staff and residents (desk-X01)", async () => {
    type Item = Record<string, string> & { version: number };
    const officials = (await call('GET', '/staff/directory/officials', sa)).json().items as Item[];
    const officeOf = async (key: string) =>
      ((await call('GET', '/staff/directory/offices', sa)).json().items as Item[]).find((o) => o['key'] === key)!;
    const [mayor, vice] = [/^Municipal Mayor/, /Vice Mayor/].map((p) => officials.find((o) => p.test(o['position']!))!);
    const before = await officeOf('mayors-office');
    for (const [o, key, name, title] of [
      [mayor!, 'mayors-office', 'Hon. TEST Mayor', 'Municipal Mayor'],
      [vice!, 'vice-mayor', 'Hon. TEST Vice Mayor', 'Municipal Vice Mayor'],
    ] as const) {
      assert.equal((await call('PATCH', `/staff/directory/officials/${o['id']}`, sa, { name })).statusCode, 200);
      const staff = await officeOf(key);
      assert.equal(staff['head_name'], name);
      assert.equal(staff['subtitle'], `${name} · ${title}`);
      assert.equal((await call('GET', `/staff/directory/offices/${key}`, sa)).json().head_name, name);
      const pub = (await call('GET', '/directory')).json().offices.find((x: { id: string }) => x.id === key);
      assert.equal(pub.headName, name);
      assert.equal(pub.subtitle, `${name} · ${title}`);
    }
    // An edit of the office itself still saves, on the version staff read, and answers with the present head.
    const saved = await call('PATCH', '/staff/directory/offices/mayors-office', sa, {
      phone: '0917 000 0000',
      expected_version: before.version,
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().head_name, 'Hon. TEST Mayor');
    // With no official shown, the office keeps its own head.
    await call('PATCH', `/staff/directory/officials/${mayor!['id']}`, sa, { shown: false });
    assert.equal((await officeOf('mayors-office'))['head_name'], before['head_name']);
    for (const o of [mayor!, vice!]) await call('PATCH', `/staff/directory/officials/${o['id']}`, sa, { name: o['name'], shown: true });
  });

  it('lets directory editors change offices, officials, hours and halls', async () => {
    assert.equal((await call('PATCH', '/staff/directory/offices/treasurer', viewer, { phone: '0917 000 0000' })).statusCode, 403);
    assert.equal((await call('GET', '/staff/directory/offices', editor)).statusCode, 403);
    const photo = await uploadAs(app, sa, 'portrait');
    const t = await call('PATCH', '/staff/directory/offices/treasurer', sa, {
      head_name: 'Juan Dela Cruz',
      head_title: 'Municipal Treasurer',
      head_photo_file_id: photo,
    });
    assert.equal(t.statusCode, 200, t.body);
    const pub = (await call('GET', '/directory')).json().offices.find((o: { id: string }) => o.id === 'treasurer');
    assert.equal(pub.headName, 'Juan Dela Cruz');
    assert.equal((await app.inject({ method: 'GET', url: pub.headPhoto })).statusCode, 200);
    assert.equal((await call('POST', '/staff/directory/offices', sa, { key: 'treasurer', name: 'Dup' })).statusCode, 409);
    const n = await call('POST', '/staff/directory/offices', sa, {
      key: 'mpdo',
      name: 'Municipal Planning and Development Office',
      five_days: false,
    });
    assert.equal(n.statusCode, 201, n.body);
    assert.equal((await call('DELETE', `/staff/directory/offices/${n.json().id}`, sa)).statusCode, 200);
    assert.equal(
      (
        await call('POST', '/staff/directory/officials', sa, {
          name: 'Hon. New Member',
          position: 'Sangguniang Bayan Member',
          kind: 'sb_member',
          source: '',
        })
      ).statusCode,
      400,
    );
    const o = await call('POST', '/staff/directory/officials', sa, {
      name: 'Hon. New Member',
      position: 'Sangguniang Bayan Member',
      kind: 'sb_member',
      source: 'COMELEC proclamation 2025',
    });
    assert.equal(o.statusCode, 201, o.body);
    assert.equal((await call('PATCH', `/staff/directory/officials/${o.json().id}`, sa, { shown: false })).json().shown, false);
    assert.equal((await call('GET', '/directory')).json().officials.length, 12);
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day, i) => ({
      day,
      open: i < 5 ? '08:00' : null,
      close: i < 5 ? '17:00' : null,
    }));
    assert.equal(
      (
        await call('PUT', '/staff/directory/hours/standard', sa, {
          days: days.map((d) => (d.day === 'Monday' ? { ...d, close: '07:00' } : d)),
        })
      ).statusCode,
      400,
    );
    assert.equal((await call('PUT', '/staff/directory/hours/standard', sa, { days })).statusCode, 200);
    assert.equal((await call('GET', '/directory')).json().offices[0].hours, 'Mon–Fri · 8:00 AM – 5:00 PM');
    const h = await call('PATCH', '/staff/directory/halls/Tawad', sa, {
      address: 'Purok 1, Tawad',
      captain: 'Hon. Brgy. Captain',
      contact: '0917 000 1111',
    });
    assert.equal(h.statusCode, 200, h.body);
    assert.equal(
      (await call('GET', '/directory')).json().barangay_halls.find((x: { barangay: string }) => x.barangay === 'Tawad').address,
      'Purok 1, Tawad',
    );
    assert.equal((await call('PATCH', '/staff/directory/halls/Atlantis', sa, { address: 'x' })).statusCode, 404);
  });

  it('keeps barangays and status labels read-only and edits branding and retention', async () => {
    const b = (await call('GET', '/staff/settings/barangays', viewer)).json();
    assert.equal(b.items.length, 27);
    assert.equal(b.editable, false);
    assert.ok(b.items.find((x: { name: string }) => x.name === 'Tawad').scoped_staff >= 1);
    assert.equal((await call('GET', '/staff/settings/status-labels', viewer)).json().items.length, 17);
    assert.equal((await call('PUT', '/staff/settings/branding', viewer, { app_name: 'Milagros X' })).statusCode, 403);
    const br = await call('PUT', '/staff/settings/branding', sa, { primary_color: '#0F766E', brand_line: 'Bayan ng Milagros, Masbate' });
    assert.equal(br.statusCode, 200, br.body);
    assert.equal(br.json().seal_approved, false);
    assert.equal((await call('PUT', '/staff/settings/branding', sa, { primary_color: 'teal' })).statusCode, 400);
    const ac = (await call('GET', '/app-content')).json();
    assert.equal(ac.branding.primary_color, '#0F766E');
    assert.equal(ac.branding.seal_url, null);
    const ret = (await call('GET', '/staff/settings/retention', viewer)).json();
    assert.equal(ret.items.length, 7);
    assert.ok(ret.items.every((r: { status: string }) => r.status === 'To be set'));
    assert.equal(
      (await call('PUT', '/staff/settings/retention/payments', sa, { keep_days: 3650, action: 'archive', basis: '' })).json().error.code,
      'BASIS_REQUIRED',
    );
    assert.equal(
      (await call('PUT', '/staff/settings/retention/audit_log', sa, { keep_days: 3650, action: 'delete', basis: 'LGU memo 2026-20' }))
        .statusCode,
      400,
    );
    // Archive never did anything: an older portal can still send it, and it is saved as keep (26 Dec 2026).
    for (const keep_days of [null, 3650]) {
      const basis = 'COA: 10 years for financial records';
      const ok = await call('PUT', '/staff/settings/retention/payments', sa, { keep_days, action: 'archive', basis });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.deepEqual([ok.json().status, ok.json().action, ok.json().keep_days], ['Set', 'keep', null]);
    }
    assert.equal(
      (await call('PUT', '/staff/settings/retention/selfies', sa, { keep_days: 1, action: 'delete', basis: 'whatever' })).statusCode,
      404,
    );
  });

  it('counts per barangay the staff who can sign in, and apart from them the residents who use the app', async () => {
    const read = async () => {
      const page = (await call('GET', '/staff/settings/barangays', sa)).json();
      const { residents, residents_in_app, scoped_staff, evacuation_centers } = page.items.find(
        (b: { name: string }) => b.name === 'Tawad',
      );
      return { residents, residents_in_app, scoped_staff, evacuation_centers, whole_lgu_staff: page.whole_lgu_staff };
    };
    const first = await read();
    assert.ok(first.scoped_staff >= 1 && first.whole_lgu_staff >= 3, 'the Super Admin, the auditor and the content editor at least');

    // Staff who left don't count, wherever they worked.
    assert.equal((await call('PATCH', '/staff/users/tawad1', sa, { disabled: true })).statusCode, 200);
    assert.deepEqual(await read(), { ...first, scoped_staff: first.scoped_staff - 1 });
    assert.equal((await call('PATCH', '/staff/users/tawad1', sa, { disabled: false })).statusCode, 200);
    assert.equal((await call('PATCH', '/staff/users/viewer', sa, { disabled: true })).statusCode, 200);
    assert.deepEqual(await read(), { ...first, whole_lgu_staff: first.whole_lgu_staff - 1 });

    // Three more residents: one uses the app, one was imported from a list, one closed the account.
    const { store } = app.deps;
    const { id: _id, ...someone } = (await store.repo(C.residentAccounts).all())[0]!;
    for (const [user_id, blocked] of [
      ['synthetic-in-app', false],
      [null, false],
      ['synthetic-closed', true],
    ] as const)
      await store
        .repo(C.residentAccounts)
        .insert({ ...someone, user_id, blocked, barangay: 'Tawad', resident_no: `TST-${user_id ?? 'synthetic-imported'}` });
    // Two more centers: one of the portal's own list, and one of the app's sample rows.
    for (const managed_profile of [true, false])
      await store.repo(C.evacuationCentres).insert({
        managed_profile,
        name: `Synthetic center ${managed_profile}`,
        barangay: 'Tawad',
        total_capacity: 10,
        current_occupancy: 0,
        services: [],
        amenities: [],
        contact_number: null,
        status: 'Standby',
        lat: null,
        lng: null,
        is_sample: true,
      });
    assert.deepEqual(await read(), {
      residents: first.residents + 3,
      residents_in_app: first.residents_in_app + 1,
      scoped_staff: first.scoped_staff,
      evacuation_centers: first.evacuation_centers + 1,
      whole_lgu_staff: first.whole_lgu_staff - 1,
    });
  });
});
