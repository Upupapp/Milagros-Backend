// Incident report chat (owner, 23 Nov 2026): the request chat (BE-10) for Sakuna incident reports residents file in the app.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { DEMO_INCIDENT_REF, seedDemoIncidentChat } from '../../src/seed/demo-chats.ts';
import { NICANOR, PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';
import { commandData, commandFixture } from '../command-fixtures.ts';

const DAY = 86_400_000;
type Msg = {
  id: string;
  request_id: string;
  from: string;
  author_label: string;
  body: string | null;
  photo: { file_id: string; url: string } | null;
  client_uuid: string | null;
};
type Item = {
  request_id: string;
  kind: string;
  reference: string;
  type_name: string;
  status: string;
  office_name: string;
  unread_count: number;
  can_reply?: boolean;
  applicant_label?: string;
  barangay?: string;
  last_message: { from: string; body_preview: string | null; has_photo: boolean } | null;
};

describe('incident report chat (owner, 23 Nov 2026)', () => {
  // Tuesday 10 Nov 2026, 9:00 in Manila.
  const clock = new ManualClock('2026-11-10T01:00:00.000Z');
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let perlita: H, nicanor: H, sa: H, head: H, mdrrmo1: H, viewer: H, mswdo2: H;
  let mdrrmo: { id: string; name: string };
  let report: string; // Perlita's report (Matanglad, the MDRRMO office)
  let reportRef: string;
  let intake: string; // a hotline call staff entered: no resident account
  const tick = (ms = 1000) => clock.advance(ms);
  const say = (h: H, id: string, body: Record<string, unknown>, side: 'citizen' | 'staff' = 'citizen') => {
    tick();
    return call(
      'POST',
      side === 'citizen' ? `/citizen/command-reports/${id}/chat/messages` : `/staff/command-incidents/${id}/chat/messages`,
      h,
      { client_uuid: randomUUID(), ...body },
    );
  };
  const thread = (h: H, id: string, side: 'citizen' | 'staff' = 'citizen') =>
    call('GET', side === 'citizen' ? `/citizen/command-reports/${id}/chat` : `/staff/command-incidents/${id}/chat`, h);
  const readUpTo = (h: H, id: string, up_to: string, side: 'citizen' | 'staff' = 'citizen') =>
    call('POST', side === 'citizen' ? `/citizen/command-reports/${id}/chat/read` : `/staff/command-incidents/${id}/chat/read`, h, {
      up_to,
    });
  const items = async (h: H, path: string) => (await call('GET', path, h)).json().items as Item[];
  const grantViewer = async (actions: string[], scope: 'lgu' | string[] = 'lgu') => {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
    viewer = bearer(await signIn(app, staff('viewer')));
  };
  const resign = async () => {
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
    mdrrmo1 = bearer(await signIn(app, staff('mdrrmo1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
  };
  const notices = async (userId: string) => {
    await app.deps.background.drain();
    return (await app.deps.store.repo(C.notifications).all({ user_id: userId })).filter((n) => n.kind === 'command.chat_message');
  };
  const perlitaId = async () => (await app.deps.store.repo(C.users).findOne({ email: PERLITA }))!.id;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    await resign();
    mdrrmo = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const filed = await call('POST', '/citizen/command-reports', perlita, {
      client_uuid: randomUUID(),
      event_id: null,
      data: commandData(),
    });
    assert.equal(filed.statusCode, 201, filed.body);
    report = filed.json().id;
    reportRef = filed.json().ref;
    const barangay = (await app.deps.store.repo(C.commandCases).get(report))!.barangay_id;
    const staffIntake = await call('POST', '/staff/command-incidents', sa, {
      client_uuid: randomUUID(),
      event_id: null,
      data: commandData(),
      barangay_id: barangay,
      office_id: mdrrmo.id,
      reporter: 'Sample hotline caller',
      source: 'hotline',
    });
    assert.equal(staffIntake.statusCode, 201, staffIntake.body);
    intake = staffIntake.json().incident.id;
    // The viewer: View only on Command & response, assigned the MDRRMO office.
    await grantViewer(['View']);
    assert.equal(
      (await call('PUT', '/staff/command-office-access/viewer', sa, { expected_version: 0, office_ids: [mdrrmo.id] })).statusCode,
      200,
    );
  });
  after(() => app.close());

  it("lists the resident's incident reports with kind incident, and opens only their own", async () => {
    const res = await call('GET', '/citizen/request-chats', perlita);
    assert.equal(res.statusCode, 200, res.body);
    const item = (res.json().items as Item[]).find((i) => i.request_id === report)!;
    assert.deepEqual(
      { ...item, state: undefined },
      {
        request_id: report,
        reference: reportRef,
        type_name: 'Rescue',
        kind: 'incident',
        status: 'Submitted',
        office_name: mdrrmo.name,
        last_message: null,
        unread_count: 0,
        state: undefined,
      },
    );
    assert.deepEqual((res.json().items as Array<{ state: unknown }>).find((i) => (i as unknown as Item).request_id === report)!.state, {
      open: true,
      closes_at: null,
      closed_reason: null,
    });
    assert.match(reportRef, /^IR-/);
    const empty = await thread(perlita, report);
    assert.equal(empty.statusCode, 200, empty.body);
    assert.deepEqual(
      [empty.json().messages, empty.json().has_more, empty.json().staff_read_up_to, empty.json().request.kind],
      [[], false, null, 'incident'],
    );
    // Another resident's report: 403 as GET /citizen/command-reports/{id}; none at all: 404; staff on the resident route: 403.
    assert.equal((await thread(nicanor, report)).json().error.code, 'INCIDENT_NOT_OWNED');
    assert.equal((await say(nicanor, report, { body: 'Not mine.' })).json().error.code, 'INCIDENT_NOT_OWNED');
    assert.equal((await thread(perlita, randomUUID())).statusCode, 404);
    assert.equal((await thread(sa, report)).statusCode, 403);
    assert.ok(!(await items(nicanor, '/citizen/request-chats')).some((i) => i.request_id === report));
  });

  it('posts once per client_uuid in the request chat message shape; staff list it under kind incident', async () => {
    const client_uuid = randomUUID();
    tick();
    const first = await call('POST', `/citizen/command-reports/${report}/chat/messages`, perlita, {
      client_uuid,
      body: '  Good morning po. Is a team coming?  ',
    });
    assert.equal(first.statusCode, 201, first.body);
    const m = first.json() as Msg;
    assert.deepEqual(
      [m.request_id, m.from, m.body, m.author_label, m.client_uuid, m.photo],
      [report, 'resident', 'Good morning po. Is a team coming?', 'Perlita Quiambao', client_uuid, null],
    );
    const again = await call('POST', `/citizen/command-reports/${report}/chat/messages`, perlita, { client_uuid, body: 'something else' });
    assert.deepEqual([again.statusCode, again.json().id], [200, m.id]);
    assert.equal((await app.deps.store.repo(C.incidentChatMessages).all({ incident_id: report })).length, 1, 'never a duplicate');
    const mine = (await items(perlita, '/citizen/request-chats'))[0]!;
    assert.deepEqual([mine.request_id, mine.unread_count, mine.last_message!.body_preview], [report, 0, m.body]);
    const row = (await items(mdrrmo1, '/staff/request-chats')).find((i) => i.request_id === report)!;
    assert.deepEqual(
      [row.kind, row.unread_count, row.can_reply, row.applicant_label, row.barangay, row.office_name],
      ['incident', 1, true, 'Perlita Quiambao', 'Matanglad', mdrrmo.name],
    );
    assert.equal((await call('GET', '/staff/request-chats', mdrrmo1)).json().unread_total, 1);
    // The kind filter: only incident chats, or none of them.
    assert.deepEqual(
      (await items(sa, '/staff/request-chats?kind=incident')).map((i) => i.request_id),
      [report],
    );
    assert.ok(!(await items(sa, '/staff/request-chats?kind=tulong')).some((i) => i.kind === 'incident'));
    assert.deepEqual(
      (await items(sa, `/staff/request-chats?office=${encodeURIComponent(mdrrmo.name)}`)).map((i) => i.request_id),
      [report],
    );
    assert.equal((await call('GET', '/staff/request-chats?kind=sakuna', sa)).statusCode, 400);
  });

  it('refuses an empty or too long message, and a full ID number from staff', async () => {
    for (const body of [{}, { body: '   ' }, { body: 'x'.repeat(2001) }]) {
      const e = (await say(perlita, report, body)).json().error;
      assert.deepEqual([e.code, e.details[0].field], ['VALIDATION_FAILED', 'body'], JSON.stringify(body));
    }
    const id = await say(mdrrmo1, report, { body: 'Your PhilSys number 1234-5678-9012-3456 is on file.' }, 'staff');
    assert.equal(id.json().error.code, 'FULL_ID_NOT_ALLOWED');
  });

  it('sends photos both ways; only the resident and staff who can open the report open them', async () => {
    const mine = await uploadAs(app, perlita, 'chat_photo');
    const res = await say(perlita, report, { file_id: mine });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal((res.json() as Msg).photo!.file_id, mine);
    assert.equal((await call('GET', `/files/${mine}/url`, mdrrmo1)).statusCode, 200, 'MDRRMO staff who can open the report');
    assert.equal((await call('GET', `/files/${mine}/url`, nicanor)).statusCode, 403);
    assert.equal(
      (await call('GET', `/files/${mine}/url`, mswdo2)).statusCode,
      403,
      'Dokyu and Tulong staff do not open incident chat photos',
    );
    assert.equal((await say(perlita, report, { file_id: await uploadAs(app, perlita, 'requirement') })).json().error.code, 'FILE_INVALID');
    const theirs = await uploadAs(app, mdrrmo1, 'chat_photo');
    const reply = await say(mdrrmo1, report, { file_id: theirs, body: 'This is the evacuation route sign near you (sample).' }, 'staff');
    assert.equal(reply.statusCode, 201, reply.body);
    assert.equal((await call('GET', `/files/${theirs}/url`, perlita)).statusCode, 200, 'the resident opens the photo staff sent');
    const last = (await items(perlita, '/citizen/request-chats'))[0]!.last_message!;
    assert.deepEqual([last.from, last.has_photo], ['staff', true]);
  });

  it('keeps read markers both ways and counts what is unread', async () => {
    const reply = (await say(mdrrmo1, report, { body: 'A team will check the area this morning.' }, 'staff')).json() as Msg;
    assert.equal(reply.author_label, 'MDRRMO staff', 'the role title, never a personal name');
    let mine = await call('GET', '/citizen/request-chats', perlita);
    assert.equal((mine.json().items as Item[])[0]!.unread_count, 2);
    assert.equal(mine.json().unread_total, 2);
    assert.equal((await thread(perlita, report)).json().staff_read_up_to, reply.id);
    assert.equal((await readUpTo(perlita, report, 'not-a-message')).json().error.details[0].field, 'up_to');
    assert.equal((await readUpTo(perlita, report, reply.id)).statusCode, 204);
    mine = await call('GET', '/citizen/request-chats', perlita);
    assert.equal(mine.json().unread_total, 0);
    assert.equal((await thread(mdrrmo1, report, 'staff')).json().resident_read_up_to, reply.id);
    // The resident writes twice; the office reads the first: one is still unread.
    const a = (await say(perlita, report, { body: 'Salamat po.' })).json() as Msg;
    const b = (await say(perlita, report, { body: 'Nandito po kami sa bahay.' })).json() as Msg;
    assert.equal((await items(mdrrmo1, '/staff/request-chats?filter=unread')).find((i) => i.request_id === report)!.unread_count, 2);
    assert.equal((await readUpTo(mdrrmo1, report, a.id, 'staff')).statusCode, 204);
    assert.equal((await items(mdrrmo1, '/staff/request-chats')).find((i) => i.request_id === report)!.unread_count, 1);
    // A View-only reader does not clear the office's unread count.
    assert.equal((await readUpTo(viewer, report, b.id, 'staff')).statusCode, 204);
    assert.equal((await items(mdrrmo1, '/staff/request-chats')).find((i) => i.request_id === report)!.unread_count, 1);
    assert.equal((await readUpTo(head, report, b.id, 'staff')).statusCode, 204, 'the office shares one marker');
    assert.ok(!(await items(mdrrmo1, '/staff/request-chats?filter=unread')).some((i) => i.request_id === report));
    assert.deepEqual(
      (await call('GET', `/citizen/command-reports/${report}/chat?after=${a.id}`, perlita)).json().messages.map((x: Msg) => x.id),
      [b.id],
    );
  });

  it('lets staff who can open the report read it and those with Respond reply', async () => {
    // View only: reads, cannot reply.
    const viewOnly = await thread(viewer, report, 'staff');
    assert.equal(viewOnly.statusCode, 200, viewOnly.body);
    assert.equal(viewOnly.json().can_reply, false);
    assert.equal((await say(viewer, report, { body: 'Auditor here.' }, 'staff')).json().error.code, 'MISSING_ACTION');
    assert.ok((await items(viewer, '/staff/request-chats')).filter((i) => i.kind === 'incident').every((i) => i.can_reply === false));
    // No Command & response: no access, and not listed.
    assert.equal((await thread(mswdo2, report, 'staff')).statusCode, 403);
    assert.ok(!(await items(mswdo2, '/staff/request-chats')).some((i) => i.kind === 'incident'));
    // Respond, but another barangay, or no command office assignment.
    await grantViewer(['View', 'Respond'], ['Tawad']);
    assert.equal((await thread(viewer, report, 'staff')).json().error.code, 'OUT_OF_SCOPE');
    assert.equal((await say(viewer, report, { body: 'Hello.' }, 'staff')).json().error.code, 'OUT_OF_SCOPE');
    assert.ok(!(await items(viewer, '/staff/request-chats')).some((i) => i.kind === 'incident'));
    await grantViewer(['View', 'Respond']);
    const acl = (await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' }))!;
    assert.equal(
      (await call('PUT', '/staff/command-office-access/viewer', sa, { expected_version: acl.version, office_ids: [] })).statusCode,
      200,
    );
    assert.equal((await thread(viewer, report, 'staff')).json().error.code, 'COMMAND_OFFICE_OUT_OF_SCOPE');
    assert.ok(!(await items(viewer, '/staff/request-chats')).some((i) => i.kind === 'incident'));
    assert.equal(
      (await call('PUT', '/staff/command-office-access/viewer', sa, { expected_version: acl.version + 1, office_ids: [mdrrmo.id] }))
        .statusCode,
      200,
    );
    // Respond with the office: replies. The Super Admin reads and replies too.
    const ok = await say(viewer, report, { body: 'Noted, a team is on the way (sample).' }, 'staff');
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal((await thread(sa, report, 'staff')).json().can_reply, true);
    assert.equal((await say(sa, report, { body: 'Super Admin check (sample).' }, 'staff')).statusCode, 201);
    // A report staff entered for a hotline caller has nobody to chat with.
    assert.equal((await say(head, intake, { body: 'Hello?' }, 'staff')).json().error.code, 'NO_RESIDENT_ACCOUNT');
    assert.equal((await thread(head, intake, 'staff')).json().messages.length, 0);
    assert.equal((await thread(head, randomUUID(), 'staff')).statusCode, 404);
    assert.equal((await call('GET', '/staff/request-chats', perlita)).statusCode, 403);
  });

  it('tells the resident in the inbox, one notice per two minutes of staff messages, with the report chat deep link; reading clears them', async () => {
    const user = await perlitaId();
    assert.equal((await call('POST', '/citizen/notifications/read-all', perlita, {})).statusCode, 200);
    const seen = new Set((await notices(user)).map((x) => x.id));
    const fresh = async () => (await notices(user)).filter((x) => !seen.has(x.id));
    clock.set('2026-11-10T03:00:00.000Z'); // Tuesday 11:00, a new two-minute window
    await resign();
    const first = (await say(mdrrmo1, report, { body: 'The team is at the barangay hall.' }, 'staff')).json() as Msg;
    await say(head, report, { body: 'They will reach your purok next.' }, 'staff');
    const now = await fresh();
    assert.equal(now.length, 1, 'two messages within two minutes share one notice');
    const n = now[0]!;
    assert.deepEqual(
      [n.category, n.title, n.body, n.deep_link, n.level],
      ['requests', `Message from ${mdrrmo.name}`, first.body, `milagros://command-reports/${report}/chat`, 'info'],
    );
    assert.deepEqual(n.data, { case_id: report, ref: reportRef });
    assert.equal((await app.deps.store.repo(C.deliveryLog).all({ notification_id: n.id })).length, 1, 'and a push');
    tick(3 * 60_000);
    const second = (await say(mdrrmo1, report, { file_id: await uploadAs(app, mdrrmo1, 'chat_photo') }, 'staff')).json() as Msg;
    const both = await fresh();
    assert.equal(both.length, 2);
    assert.ok(both.some((x) => x.body === 'Sent a photo'));
    // The resident's own messages never notify; reading up to the first message reads its notice only.
    await say(perlita, report, { body: 'Salamat po!' });
    assert.equal((await fresh()).length, 2);
    assert.equal((await readUpTo(perlita, report, first.id)).statusCode, 204);
    const unread = async () => (await notices(user)).filter((x) => !x.read_at).map((x) => x.id);
    assert.deepEqual(
      await unread(),
      both.filter((x) => x.body === 'Sent a photo').map((x) => x.id),
    );
    assert.equal((await readUpTo(perlita, report, second.id)).statusCode, 204);
    assert.deepEqual(await unread(), []);
  });

  it('audits every post as command.chat_message without the message text', async () => {
    const audit = (await app.deps.store.repo(C.auditLog).all({ entity: 'command_incident', entity_id: report })).filter(
      (x) => x.action === 'command.chat_message',
    );
    const posts = (await app.deps.store.repo(C.incidentChatMessages).all({ incident_id: report })).filter((m) => m.from !== 'auto');
    assert.equal(audit.length, posts.length, 'one row per post, both sides');
    for (const a of audit) {
      assert.equal(a.before, null);
      assert.deepEqual(Object.keys(a.after as object).sort(), ['from', 'has_photo', 'message_id']);
    }
    // A replayed post and a read leave no row.
    const client_uuid = randomUUID();
    assert.equal(
      (await call('POST', `/staff/command-incidents/${report}/chat/messages`, mdrrmo1, { client_uuid, body: 'Once.' })).statusCode,
      201,
    );
    assert.equal(
      (await call('POST', `/staff/command-incidents/${report}/chat/messages`, mdrrmo1, { client_uuid, body: 'Once.' })).statusCode,
      200,
    );
    const after = (await app.deps.store.repo(C.auditLog).all({ entity: 'command_incident', entity_id: report })).filter(
      (x) => x.action === 'command.chat_message',
    );
    assert.equal(after.length, audit.length + 1);
  });

  it("shares the MDRRMO office's quick replies and after-hours automatic reply", async () => {
    const offices = (await call('GET', '/staff/chat-quick-replies', mdrrmo1)).json().offices;
    assert.deepEqual(offices, [{ office: mdrrmo.name, can_edit: true }]);
    await grantViewer(['View']);
    assert.deepEqual(
      (await call('GET', '/staff/chat-quick-replies', viewer)).json().offices.find((o: { office: string }) => o.office === mdrrmo.name),
      { office: mdrrmo.name, can_edit: false },
    );
    assert.equal(
      (await call('GET', `/staff/chat-quick-replies?office=${encodeURIComponent(mdrrmo.name)}`, mswdo2)).json().error.code,
      'NO_ACCESS',
    );
    const q = await call('POST', '/staff/chat-quick-replies', mdrrmo1, {
      office: mdrrmo.name,
      title: 'Team on the way',
      body: 'A response team is on the way to your area.',
    });
    assert.equal(q.statusCode, 201, q.body);
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', viewer, { office: mdrrmo.name, title: 'X', body: 'Y' })).json().error.code,
      'MISSING_ACTION',
    );
    const url = `/staff/chat-settings?office=${encodeURIComponent(mdrrmo.name)}`;
    const d = (await call('GET', url, mdrrmo1)).json();
    assert.deepEqual([d.version, d.auto_reply.enabled, d.auto_reply.sample], [0, false, true]);
    assert.equal(
      (await call('GET', '/staff/chat-settings', mdrrmo1)).json().office,
      mdrrmo.name,
      'the only office whose chats MDRRMO staff read',
    );
    const saved = await call('PUT', '/staff/chat-settings', mdrrmo1, {
      office: mdrrmo.name,
      auto_reply: { ...d.auto_reply, enabled: true },
      expected_version: 0,
    });
    assert.equal(saved.statusCode, 200, saved.body);
    clock.set('2026-11-10T14:00:00.000Z'); // Tuesday 22:00
    await resign();
    const user = await perlitaId();
    assert.equal((await say(perlita, report, { body: 'Gabi na po, may tubig pa rin.' })).statusCode, 201);
    const autos = (await app.deps.store.repo(C.incidentChatMessages).all({ incident_id: report })).filter((m) => m.from === 'auto');
    assert.equal(autos.length, 1);
    assert.match(autos[0]!.body!, /tomorrow at 8:00 AM\.$/);
    assert.ok((await notices(user)).some((n) => n.title === `Automatic reply from ${mdrrmo.name}` && n.body === autos[0]!.body));
    await say(perlita, report, { body: 'Isa pa po.' });
    assert.equal(
      (await app.deps.store.repo(C.incidentChatMessages).all({ incident_id: report })).filter((m) => m.from === 'auto').length,
      1,
      'once per Manila day',
    );
    const v = (await call('GET', url, mdrrmo1)).json();
    assert.equal(
      (
        await call('PUT', '/staff/chat-settings', mdrrmo1, {
          office: mdrrmo.name,
          auto_reply: { ...v.auto_reply, enabled: false },
          expected_version: v.version,
        })
      ).statusCode,
      200,
    );
  });
});

describe('incident report chat closing (owner, 23 Nov 2026)', () => {
  const clock = new ManualClock('2026-11-10T01:00:00.000Z');
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({}, { clock });
  });
  after(() => app.close());

  it('stays open 30 days after the report is closed, then reads only; reopening the report opens it again', async () => {
    const call = caller(app);
    let sa = bearer(await signIn(app, staff('sa')));
    const fixture = await commandFixture(app, sa, 'closed');
    let perlita = fixture.citizen;
    const closedId = fixture.own.id as string;
    const closedAt = clock.now().toISOString();
    const state = (await call('GET', `/citizen/command-reports/${closedId}/chat`, fixture.citizen)).json().state;
    assert.deepEqual(state, { open: true, closes_at: new Date(Date.parse(closedAt) + 30 * DAY).toISOString(), closed_reason: null });
    const sendTo = (h: H, side: 'citizen' | 'staff') =>
      call(
        'POST',
        side === 'citizen' ? `/citizen/command-reports/${closedId}/chat/messages` : `/staff/command-incidents/${closedId}/chat/messages`,
        h,
        { client_uuid: randomUUID(), body: 'A message.' },
      );
    const fresh = async () => {
      perlita = bearer(await signIn(app, PERLITA));
      sa = bearer(await signIn(app, staff('sa')));
    };
    clock.advance(29 * DAY);
    await fresh();
    assert.equal((await sendTo(perlita, 'citizen')).statusCode, 201);
    clock.advance(DAY + 1000);
    await fresh();
    for (const [h, side] of [
      [perlita, 'citizen'],
      [sa, 'staff'],
    ] as const) {
      const res = await sendTo(h, side);
      assert.deepEqual([res.statusCode, res.json().error.code], [409, 'CHAT_CLOSED']);
    }
    const closed = (await call('GET', `/citizen/command-reports/${closedId}/chat`, perlita)).json();
    assert.deepEqual(
      [closed.state.open, closed.state.closed_reason, closed.messages.length, closed.request.status],
      [false, 'request_closed', 1, 'Completed'],
    );
    assert.equal((await call('GET', `/staff/command-incidents/${closedId}/chat`, sa)).json().state.open, false);
    assert.equal(
      ((await call('GET', '/citizen/request-chats', perlita)).json().items as Array<{ request_id: string; state: { open: boolean } }>).find(
        (i) => i.request_id === closedId,
      )!.state.open,
      false,
    );
    // Reopened: open again.
    const reviewer = bearer(await signIn(app, staff('viewer')));
    const bundle = (await call('GET', `/staff/command-incidents/${closedId}`, sa)).json();
    const reopened = await call('POST', `/staff/command-incidents/${closedId}/review`, reviewer, {
      client_uuid: randomUUID(),
      expected_version: bundle.incident.version,
      decision: 'reopen',
      reason: 'Sample reopen',
      evidence_attested: false,
    });
    assert.equal(reopened.statusCode, 200, reopened.body);
    assert.deepEqual((await call('GET', `/citizen/command-reports/${closedId}/chat`, perlita)).json().state, {
      open: true,
      closes_at: null,
      closed_reason: null,
    });
    assert.equal((await sendTo(perlita, 'citizen')).statusCode, 201);
  });
});

describe('incident report chat demo seed (owner, 23 Nov 2026)', () => {
  const clock = new ManualClock('2026-11-12T01:00:00.000Z');
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
  });
  after(() => app.close());

  it('seeds one sample report of the demo resident with a short MDRRMO conversation, once', async () => {
    const call = caller(app);
    const perlita = bearer(await signIn(app, PERLITA));
    const item = ((await call('GET', '/citizen/request-chats', perlita)).json().items as Item[]).find((i) => i.kind === 'incident')!;
    assert.deepEqual([item.reference, item.type_name, item.status, item.unread_count], [DEMO_INCIDENT_REF, 'Flooding', 'Submitted', 1]);
    const t = (await call('GET', `/citizen/command-reports/${item.request_id}/chat`, perlita)).json();
    assert.deepEqual(
      t.messages.map((m: Msg) => [m.from, m.author_label]),
      [
        ['resident', 'Perlita Quiambao'],
        ['staff', 'MDRRMO staff'],
      ],
    );
    const mdrrmo1 = bearer(await signIn(app, staff('mdrrmo1')));
    const staffItem = ((await call('GET', '/staff/request-chats?kind=incident', mdrrmo1)).json().items as Item[])[0]!;
    assert.deepEqual([staffItem.request_id, staffItem.unread_count, staffItem.can_reply], [item.request_id, 0, true]);
    assert.equal(await seedDemoIncidentChat(app.deps.store, clock), false, 'idempotent');
    await app.deps.background.drain();
    assert.equal(
      (await app.deps.store.repo(C.notifications).all()).filter((n) => n.kind === 'command.chat_message').length,
      0,
      'no inbox notice for sample messages',
    );
  });
});
