import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, notesFor, staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';

describe('sakuna (Sprint 21)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let nicanor: H;
  let perlita: H;
  let sa: H;
  let tawad1: H;
  let viewer: H;
  let editor: H;
  let tawadIr = '';
  let matangladIr = '';

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    nicanor = bearer(await signIn(app, NICANOR));
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    editor = bearer(await signIn(app, staff('editor1')));
  });
  after(async () => app.close());

  it('lets an Unverified resident report an incident, idempotently, with a photo and location', async () => {
    const photo = await uploadAs(app, nicanor, 'incident_photo');
    const body = {
      client_uuid: randomUUID(),
      type: 'Flooding',
      barangay: 'Tawad',
      landmark: 'Near the chapel',
      description: 'Knee-deep water on the main road',
      lat: 12.3,
      lng: 123.5,
      photo_file_id: photo,
      severity: 'high',
    };
    const r = await call('POST', '/citizen/incidents', nicanor, body);
    assert.equal(r.statusCode, 201, r.body);
    const dto = r.json();
    assert.match(dto.ref, /^IR-\d{4}-\d{4}$/);
    assert.equal(dto.type_key, 'flood');
    assert.equal(dto.status, 'New');
    assert.equal(dto.status_label, 'Submitted');
    assert.equal(dto.sitio, 'Near the chapel');
    assert.equal(dto.office, 'MDRRMO');
    tawadIr = dto.ref;
    const again = await call('POST', '/citizen/incidents', nicanor, body);
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().ref, dto.ref);
    // The photo is re-scoped to the report's barangay so Tawad staff can open it.
    const f = (await app.deps.store.repo(C.files).get(photo))!;
    assert.equal(f.barangay, 'Tawad');
    assert.deepEqual(f.attached_to, { entity: 'incident', entity_id: dto.id });
    assert.equal((await call('GET', `/files/${photo}`, tawad1)).statusCode, 200);

    const mine = await call('GET', '/citizen/incidents', nicanor);
    assert.equal(mine.json().items.length, 1);
    // Barangay defaults to the reporter's.
    const p = await call('POST', '/citizen/incidents', perlita, {
      client_uuid: randomUUID(),
      type: 'fire',
      description: 'Grass fire behind the school',
    });
    assert.equal(p.statusCode, 201, p.body);
    assert.equal(p.json().barangay, 'Matanglad');
    matangladIr = p.json().ref;
  });

  it('validates incident input and needs a resident account', async () => {
    const base = { client_uuid: randomUUID(), type: 'flood', description: 'Water rising fast near the river' };
    assert.equal((await call('POST', '/citizen/incidents', nicanor, { ...base, type: 'tsunami' })).statusCode, 400);
    assert.equal(
      (await call('POST', '/citizen/incidents', nicanor, { ...base, client_uuid: randomUUID(), description: 'short' })).statusCode,
      400,
    );
    assert.equal(
      (await call('POST', '/citizen/incidents', nicanor, { ...base, client_uuid: randomUUID(), barangay: 'Atlantis' })).statusCode,
      400,
    );
    assert.equal((await call('GET', '/citizen/incidents')).statusCode, 401);
    assert.equal((await call('POST', '/citizen/incidents', sa, base)).statusCode, 403);
  });

  it('scopes the staff queue to the barangays of the staff member', async () => {
    const list = await call('GET', '/staff/incidents', tawad1);
    assert.equal(list.statusCode, 200, list.body);
    const refs = list.json().items.map((i: { ref: string }) => i.ref);
    assert.ok(refs.includes(tawadIr));
    assert.ok(!refs.includes(matangladIr));
    assert.equal(list.json().counts.New, 1);
    assert.equal(list.json().items[0].reporter_name, 'Nicanor Sarmiento');
    assert.equal((await call('GET', `/staff/incidents/${matangladIr}`, tawad1)).json().error.code, 'OUT_OF_SCOPE');
    const all = await call('GET', '/staff/incidents?type=fire', sa);
    assert.deepEqual(
      all.json().items.map((i: { ref: string }) => i.ref),
      [matangladIr],
    );
    // 2 Jan 2027: the person who sent it by any of their names, in any order; the report's own words as they are written.
    for (const [q, refs] of [
      ['Sarmiento, Nicanor', [tawadIr]],
      ['main road', [tawadIr]],
      [tawadIr.toLowerCase(), [tawadIr]],
      ['road main', []],
    ] as [string, string[]][])
      assert.deepEqual(
        (await call('GET', `/staff/incidents?q=${encodeURIComponent(q)}`, sa)).json().items.map((i: { ref: string }) => i.ref),
        refs,
        q,
      );
    assert.equal((await call('GET', '/staff/incidents', editor)).statusCode, 403);
  });

  it('moves New → Acknowledged → Closed with Respond, notifies the reporter and audits', async () => {
    assert.equal((await call('POST', `/staff/incidents/${tawadIr}/transition`, viewer, { to: 'Acknowledged' })).statusCode, 403);
    assert.equal(
      (await call('POST', `/staff/incidents/${tawadIr}/transition`, tawad1, { to: 'Closed' })).json().error.code,
      'REMARKS_REQUIRED',
    );
    const ack = await call('POST', `/staff/incidents/${tawadIr}/transition`, tawad1, { to: 'Acknowledged' });
    assert.equal(ack.statusCode, 200, ack.body);
    assert.equal(ack.json().status, 'Acknowledged');
    assert.equal(
      (await call('POST', `/staff/incidents/${tawadIr}/transition`, tawad1, { to: 'Acknowledged' })).json().error.code,
      'INVALID_TRANSITION',
    );
    const closed = await call('POST', `/staff/incidents/${tawadIr}/transition`, tawad1, {
      to: 'Closed',
      remarks: 'Road cleared by the barangay',
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().history.length, 3);
    const userId = (await app.deps.store.repo(C.incidents).findOne({ ref: tawadIr }))!.user_id;
    const kinds = await notesFor(app, userId);
    assert.equal(kinds.filter((k) => k === 'incident.status_changed').length, 2);
    const audits = await app.deps.store.repo(C.auditLog).all({ action: 'incident.transition' });
    assert.ok(audits.length >= 2);
    const mine = (await call('GET', '/citizen/incidents', nicanor)).json().items[0];
    assert.equal(mine.status_label, 'Closed');
  });

  it('shows only LGU-sourced hotlines that have a number', async () => {
    const pub = await call('GET', '/hotlines');
    assert.equal(pub.statusCode, 200);
    assert.deepEqual(
      pub.json().items.map((h: { number: string }) => h.number),
      ['911'],
    );
    const staffList = (await call('GET', '/staff/hotlines', viewer)).json().items;
    assert.equal(staffList.length, 3);
    assert.equal(
      (await call('POST', '/staff/hotlines', sa, { name: 'Rescue', office: 'MDRRMO', number: '0917 000 0000', source: '' })).json().error
        .code,
      'SOURCE_REQUIRED',
    );
    assert.equal(
      (await call('POST', '/staff/hotlines', sa, { name: 'Rescue', office: 'MDRRMO', source: 'LGU memo 2026-14', shown: true })).statusCode,
      400,
    );
    assert.equal(
      (await call('POST', '/staff/hotlines', viewer, { name: 'Rescue', office: 'MDRRMO', source: 'LGU memo 2026-14' })).statusCode,
      403,
    );
    const mdrrmo = staffList.find((h: { name: string }) => h.name === 'MDRRMO Milagros');
    const upd = await call('PATCH', `/staff/hotlines/${mdrrmo.id}`, sa, {
      number: '(056) 000-0000',
      shown: true,
      source: 'LGU memo 2026-14 (test number)',
    });
    assert.equal(upd.statusCode, 200, upd.body);
    assert.equal((await call('GET', '/hotlines')).json().items.length, 2);
    const nine = staffList.find((h: { number: string | null }) => h.number === '911');
    assert.equal((await call('DELETE', `/staff/hotlines/${nine.id}`, sa)).json().error.code, 'PROTECTED');
    const made = await call('POST', '/staff/hotlines', sa, {
      name: 'Coast Guard',
      office: 'PCG Masbate',
      number: '0917 000 0001',
      source: 'LGU memo 2026-14',
    });
    assert.equal(made.statusCode, 201, made.body);
    assert.equal((await call('DELETE', `/staff/hotlines/${made.json().id}`, sa)).statusCode, 200);
  });

  it('lists the sample evacuation centres and lets responders update occupancy', async () => {
    const pub = (await call('GET', '/evacuation-centres')).json().items;
    assert.equal(pub.length, 3);
    assert.ok(pub.every((c: { is_sample: boolean }) => c.is_sample));
    assert.equal((await call('GET', '/evacuation-centres?barangay=tawad')).json().items.length, 1);
    const tawadCentre = pub.find((c: { barangay: string }) => c.barangay === 'Tawad');
    assert.equal((await call('PATCH', `/staff/evacuation-centres/${tawadCentre.id}`, sa, { current_occupancy: 999 })).statusCode, 400);
    const occ = await call('PATCH', `/staff/evacuation-centres/${tawadCentre.id}`, sa, { current_occupancy: 40, status: 'Open' });
    assert.equal(occ.statusCode, 200, occ.body);
    assert.equal(occ.json().available, 140);
    assert.equal(occ.json().is_sample, true);
    const renamed = await call('PATCH', `/staff/evacuation-centres/${tawadCentre.id}`, sa, { contact_number: '0917 000 0002' });
    assert.equal(renamed.json().is_sample, false);
    assert.equal((await call('DELETE', `/staff/evacuation-centres/${tawadCentre.id}`, sa)).json().error.code, 'CENTRE_OCCUPIED');
    assert.equal((await call('PATCH', `/staff/evacuation-centres/${tawadCentre.id}`, tawad1, { current_occupancy: 10 })).statusCode, 403);
    const made = await call('POST', '/staff/evacuation-centres', sa, { name: 'Matanglad Gym', barangay: 'Matanglad', total_capacity: 200 });
    assert.equal(made.statusCode, 201, made.body);
    assert.equal(
      (await call('POST', '/staff/evacuation-centres', sa, { name: 'Matanglad Gym', barangay: 'Matanglad', total_capacity: 50 }))
        .statusCode,
      409,
    );
    assert.equal((await call('DELETE', `/staff/evacuation-centres/${made.json().id}`, sa)).statusCode, 200);
  });

  it('never refuses an older report over the phone position: one that is not a position is left out', async () => {
    const send = async (position: object) => {
      const body = { client_uuid: randomUUID(), type: 'flood', description: 'Water rising fast near the river', ...position };
      const r = await call('POST', '/citizen/incidents', nicanor, body);
      assert.equal(r.statusCode, 201, `${JSON.stringify(position)}: ${r.body}`);
      const saved = (await app.deps.store.repo(C.incidents).findOne({ ref: r.json().ref }))!;
      return [saved.lat, saved.lng];
    };
    for (const position of [{ lat: 12.1 }, { lng: 123.5 }, { lat: 91, lng: 123.5 }, { lat: 12.1, lng: 500 }, { lat: null, lng: null }])
      assert.deepEqual(await send(position), [null, null], JSON.stringify(position));
    assert.deepEqual(await send({ lat: 12.1, lng: 123.5 }), [12.1, 123.5]);
  });

  it('publishes older advisories to their barangay audience without a notice residents cannot open (QA-04 H6)', async () => {
    const tawadResident = await verifiedCitizen(app, { first: 'Lorna', last: 'Advisory', mobile: '09175552101', barangay: 'Tawad' });
    const draft = await call('POST', '/staff/advisories', sa, {
      title: 'Flood watch',
      body: 'Rivers near Tawad are rising. Prepare to evacuate.',
      level: 'warning',
      audience_barangays: ['Tawad'],
    });
    assert.equal(draft.statusCode, 201, draft.body);
    const id = draft.json().id;
    assert.equal(draft.json().status, 'Draft');
    assert.equal((await call('GET', '/advisories')).json().items.length, 0);
    assert.equal((await call('POST', `/staff/advisories/${id}/publish`, viewer)).statusCode, 403);
    const pub = await call('POST', `/staff/advisories/${id}/publish`, sa);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal((await call('GET', '/advisories?barangay=Tawad')).json().items.length, 1);
    assert.equal((await call('GET', '/advisories?barangay=Matanglad')).json().items.length, 0);
    // The app opens advisory notices only for S04 advisories, so this route notifies nobody and records none.
    await app.deps.background.drain();
    assert.ok(!(await notesFor(app, tawadResident.userId)).includes('advisory.published'));
    const notices = await app.deps.store.repo(C.notifications).all({ user_id: tawadResident.userId });
    assert.ok(!notices.some((n) => String(n.deep_link ?? '').includes(id)), 'no notice links to the older advisory');
    assert.equal((await app.deps.store.repo(C.advisories).get(id))!.notified, 0);
    assert.equal((await call('PATCH', `/staff/advisories/${id}`, sa, { title: 'Changed' })).json().error.code, 'NOT_DRAFT');
    assert.equal((await call('POST', `/staff/advisories/${id}/archive`, sa)).statusCode, 200);
    assert.equal((await call('GET', '/advisories')).json().items.length, 0);
    // Expired advisories drop out of the public feed.
    const lgu = await call('POST', '/staff/advisories', sa, {
      title: 'Typhoon signal 1',
      body: 'Signal no. 1 over Masbate. Stay tuned.',
      expires_at: '2026-10-05T00:00:00.000Z',
    });
    await call('POST', `/staff/advisories/${lgu.json().id}/publish`, sa);
    assert.equal((await call('GET', '/advisories?barangay=Matanglad')).json().items.length, 1);
    clock.advance(2 * 86_400_000);
    assert.equal((await call('GET', '/advisories')).json().items.length, 0);
  });
});
