// BE-10: request chat between residents and the office staff who can open the request ($S/chat/CONTRACT.md).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C, type RequestRow } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { chatState } from '../../src/modules/request-chat/service.ts';
import { nextOpening, withinHours } from '../../src/modules/request-chat/settings.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H, withRequiredFiles } from '../request-helpers.ts';

const MSWDO = 'Municipal Social Welfare and Development Office';
const DAY = 86_400_000;
type Msg = {
  id: string;
  from: string;
  author_label: string;
  body: string | null;
  photo: { file_id: string; url: string; width?: number } | null;
  client_uuid: string | null;
};

describe('request chat (BE-10)', () => {
  // Tuesday 10 Nov 2026, 9:00 in Manila.
  const clock = new ManualClock('2026-11-10T01:00:00.000Z');
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let perlita: H;
  let sa: H;
  let mswdo2: H;
  let tawad1: H;
  let viewer: H;
  let aid: string; // Medical AICS, Tawad: MSWDO Staff 2 works it
  let doc: string; // Certificate of Indigency, Tawad: MSWDO Staff 2 has View only; the Tawad secretary works it
  let far: string; // Medical AICS, Matanglad: outside MSWDO Staff 2's barangays
  const tick = (ms = 1000) => clock.advance(ms);
  const say = (h: H, id: string, body: Record<string, unknown>, side: 'citizen' | 'staff' = 'citizen') => {
    tick();
    return call('POST', `/${side}/requests/${id}/chat/messages`, h, { client_uuid: randomUUID(), ...body });
  };
  const thread = (h: H, id: string, side: 'citizen' | 'staff' = 'citizen') => call('GET', `/${side}/requests/${id}/chat`, h);
  const file = async (h: H, body: Record<string, unknown>) => {
    tick();
    const r = await call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), ...body }));
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  };
  /** Sessions last an hour: sign everyone in again after the clock jumps. */
  const resign = async () => {
    ben.h = bearer(await signIn(app, ben.email, 'Sample-Pass1'));
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
  };
  const notices = async (userId: string) => {
    await app.deps.background.drain();
    return (await app.deps.store.repo(C.notifications).all({ user_id: userId })).filter((n) => n.kind === 'request.chat_message');
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    ben = await verifiedCitizen(app, { first: 'Chato', last: 'Usap', mobile: '09171239001', barangay: 'Tawad' });
    perlita = bearer(await signIn(app, PERLITA));
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    aid = await file(ben.h, { service_key: 'tulong_medical' });
    doc = await file(ben.h, { service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } });
    far = await file(perlita, { service_key: 'tulong_medical' });
  });
  after(() => app.close());

  it('lists every request of the resident, with no message yet, newest first', async () => {
    const res = await call('GET', '/citizen/request-chats', ben.h);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.deepEqual(
      body.items.map((i: { request_id: string }) => i.request_id),
      [doc, aid],
    );
    assert.equal(body.unread_total, 0);
    const item = body.items[1];
    assert.equal(item.kind, 'tulong');
    assert.equal(item.office_name, MSWDO);
    assert.equal(item.status, 'Submitted');
    assert.match(item.reference, /^TUL-2026-\d{4}$/);
    assert.equal(item.last_message, null);
    assert.equal(item.unread_count, 0);
    assert.deepEqual(item.state, { open: true, closes_at: null, closed_reason: null });
    const empty = (await thread(ben.h, aid)).json();
    assert.deepEqual([empty.messages, empty.staff_read_up_to, empty.has_more], [[], null, false]);
    assert.equal(empty.request.reference, item.reference);
    // By reference too, as the other request routes; another resident's request does not exist for me.
    assert.equal((await thread(ben.h, item.reference)).statusCode, 200);
    assert.equal((await thread(perlita, aid)).statusCode, 404);
    assert.equal((await call('GET', '/citizen/request-chats', sa)).statusCode, 403);
  });

  it('posts a message once per client_uuid, and the chat moves to the top of both lists', async () => {
    const client_uuid = randomUUID();
    tick();
    const first = await call('POST', `/citizen/requests/${aid}/chat/messages`, ben.h, {
      client_uuid,
      body: '  Good morning po. Kailan po ako pwedeng pumunta?  ',
    });
    assert.equal(first.statusCode, 201, first.body);
    const m = first.json() as Msg;
    assert.equal(m.from, 'resident');
    assert.equal(m.body, 'Good morning po. Kailan po ako pwedeng pumunta?');
    assert.equal(m.author_label, 'Chato Usap');
    assert.equal(m.client_uuid, client_uuid);
    const again = await call('POST', `/citizen/requests/${aid}/chat/messages`, ben.h, { client_uuid, body: 'something else' });
    assert.equal(again.statusCode, 200);
    assert.equal(again.json().id, m.id);
    assert.equal((await app.deps.store.repo(C.requestChatMessages).all({ request_id: aid })).length, 1, 'never a duplicate');
    const list = (await call('GET', '/citizen/request-chats', ben.h)).json();
    assert.equal(list.items[0].request_id, aid);
    assert.deepEqual(list.items[0].last_message, {
      from: 'resident',
      body_preview: m.body,
      has_photo: false,
      at: list.items[0].last_message.at,
    });
    assert.equal(list.items[0].unread_count, 0, 'my own message is read');
    const staffList = (await call('GET', '/staff/request-chats', mswdo2)).json();
    const row = staffList.items.find((i: { request_id: string }) => i.request_id === aid);
    assert.equal(row.unread_count, 1);
    assert.equal(row.applicant_label, 'Chato Usap');
    assert.equal(row.barangay, 'Tawad');
    assert.equal(row.can_reply, true);
    assert.equal(staffList.unread_total, 1);
    assert.ok(
      !staffList.items.some((i: { request_id: string }) => i.request_id === doc),
      'a chat without a message is not in the staff list',
    );
  });

  it('answers how many are unread without a name and without a line in the audit log (26 Dec 2026)', async () => {
    const logged = () => app.deps.store.repo(C.auditLog).count({ action: 'request_chat.list' });
    const n = await logged();
    const count = await call('GET', '/staff/request-chats?filter=unread&count_only=1', mswdo2);
    assert.equal(count.statusCode, 200, count.body);
    assert.deepEqual(count.json(), { items: [], unread_total: 1 });
    assert.equal(await logged(), n);
    const list = (await call('GET', '/staff/request-chats?filter=unread', mswdo2)).json();
    assert.equal(list.unread_total, 1);
    assert.equal(list.items.length, 1);
    assert.equal(await logged(), n + 1, 'the list shows a name, so it leaves its line');
  });

  it('refuses an empty or too long message with VALIDATION_FAILED naming the body', async () => {
    for (const body of [{}, { body: '' }, { body: '    ' }, { body: 'x'.repeat(2001) }]) {
      const res = await say(ben.h, aid, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      const e = res.json().error;
      assert.equal(e.code, 'VALIDATION_FAILED');
      assert.equal(e.details[0].path, '/body');
      assert.equal(e.details[0].field, 'body');
    }
    assert.equal((await say(ben.h, aid, { body: 'y'.repeat(2000) })).statusCode, 201, 'exactly 2000 characters is fine');
    const staffLong = await say(mswdo2, aid, { body: 'z'.repeat(2001) }, 'staff');
    assert.equal(staffLong.json().error.code, 'VALIDATION_FAILED');
  });

  it("sends photos both ways; each side can open the other side's photo", async () => {
    const mine = await uploadAs(app, ben.h, 'chat_photo');
    const res = await say(ben.h, aid, { file_id: mine });
    assert.equal(res.statusCode, 201, res.body);
    const m = res.json() as Msg;
    assert.equal(m.body, null);
    assert.equal(m.photo!.file_id, mine);
    assert.equal(m.photo!.width, 32);
    assert.match(m.photo!.url, /\/api\/v1\/files\/[0-9a-f-]+\/raw\?exp=\d+&sig=/);
    assert.equal((await call('GET', `/files/${mine}/url`, mswdo2)).statusCode, 200, 'staff who can open the request open the photo');
    assert.equal((await call('GET', `/files/${mine}/url`, perlita)).statusCode, 403);
    // A requirement upload is not a chat photo, and a photo is used once.
    const req = await uploadAs(app, ben.h, 'requirement');
    assert.equal((await say(ben.h, aid, { file_id: req, body: 'my ID' })).json().error.code, 'FILE_INVALID');
    assert.equal((await say(ben.h, doc, { file_id: mine })).json().error.code, 'FILE_IN_USE');
    const theirs = await uploadAs(app, mswdo2, 'chat_photo');
    const reply = await say(mswdo2, aid, { file_id: theirs, body: 'This is the form to bring.' }, 'staff');
    assert.equal(reply.statusCode, 201, reply.body);
    assert.equal(reply.json().photo.file_id, theirs);
    assert.equal((await call('GET', `/files/${theirs}/url`, ben.h)).statusCode, 200, 'the resident opens the photo staff sent');
    const preview = (await call('GET', '/citizen/request-chats', ben.h)).json().items[0].last_message;
    assert.deepEqual([preview.from, preview.has_photo, preview.body_preview], ['staff', true, 'This is the form to bring.']);
  });

  it('keeps read markers both ways and counts what is unread', async () => {
    const staffSide = (await thread(mswdo2, aid, 'staff')).json();
    const msgs = staffSide.messages as Msg[];
    assert.equal(staffSide.can_reply, true);
    const lastResident = msgs.filter((x) => x.from === 'resident').at(-1)!;
    const reply = (await say(mswdo2, aid, { body: 'Salamat. You may come on Thursday morning.' }, 'staff')).json() as Msg;
    assert.equal(reply.from, 'staff');
    assert.equal(reply.author_label, 'MSWDO staff', 'the role title, never a personal name');
    let mine = (await call('GET', '/citizen/request-chats', ben.h)).json();
    assert.equal(mine.items[0].unread_count, 2, 'the photo reply and this one');
    assert.equal(mine.unread_total, 2);
    // The staff side read up to its own last message; the resident has not read the replies yet.
    let r = (await thread(ben.h, aid)).json();
    assert.equal(r.staff_read_up_to, reply.id);
    assert.equal((await thread(mswdo2, aid, 'staff')).json().resident_read_up_to, lastResident.id);
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: 'not-a-message' })).statusCode, 400);
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: reply.id })).statusCode, 204);
    mine = (await call('GET', '/citizen/request-chats', ben.h)).json();
    assert.equal(mine.items[0].unread_count, 0);
    assert.equal((await thread(mswdo2, aid, 'staff')).json().resident_read_up_to, reply.id);
    // A marker never moves back.
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: lastResident.id })).statusCode, 204);
    assert.equal((await thread(mswdo2, aid, 'staff')).json().resident_read_up_to, reply.id);
    // The resident writes twice; the office reads the first: one is still unread.
    const a = (await say(ben.h, aid, { body: 'Thursday po, noted.' })).json() as Msg;
    const b = (await say(ben.h, aid, { body: 'Anong oras po?' })).json() as Msg;
    assert.equal((await call('GET', '/staff/request-chats?filter=unread', mswdo2)).json().items[0].unread_count, 2);
    assert.equal((await call('POST', `/staff/requests/${aid}/chat/read`, mswdo2, { up_to: a.id })).statusCode, 204);
    assert.equal((await call('GET', '/staff/request-chats', mswdo2)).json().items[0].unread_count, 1);
    // A View-only reader does not clear the office's unread count.
    assert.equal((await call('POST', `/staff/requests/${aid}/chat/read`, viewer, { up_to: b.id })).statusCode, 204);
    assert.equal((await call('GET', '/staff/request-chats', mswdo2)).json().items[0].unread_count, 1);
    assert.equal((await call('POST', `/staff/requests/${aid}/chat/read`, mswdo2, { up_to: b.id })).statusCode, 204);
    assert.equal((await call('GET', '/staff/request-chats?filter=unread', mswdo2)).json().items.length, 0);
    r = (await thread(ben.h, aid)).json();
    assert.equal(r.staff_read_up_to, b.id);
    // `after`: only the newer messages.
    const later = (await call('GET', `/citizen/requests/${aid}/chat?after=${a.id}`, ben.h)).json();
    assert.deepEqual(
      later.messages.map((x: Msg) => x.id),
      [b.id],
    );
    assert.equal((await call('GET', `/citizen/requests/${aid}/chat?after=nope`, ben.h)).json().error.details[0].field, 'after');
  });

  it('lets only staff who can open the request read it, and only those who work it reply', async () => {
    // Other office: the Tawad secretary has no Tulong access.
    assert.equal((await thread(tawad1, aid, 'staff')).json().error.code, 'NO_ACCESS');
    assert.equal((await say(tawad1, aid, { body: 'Hello from the barangay.' }, 'staff')).json().error.code, 'NO_ACCESS');
    // Other barangay: Matanglad is outside MSWDO Staff 2's barangays.
    assert.equal((await say(perlita, far, { body: 'Hello po from Matanglad.' })).statusCode, 201);
    assert.equal((await thread(mswdo2, far, 'staff')).json().error.code, 'OUT_OF_SCOPE');
    assert.equal((await say(mswdo2, far, { body: 'Hello.' }, 'staff')).json().error.code, 'OUT_OF_SCOPE');
    assert.ok(!(await call('GET', '/staff/request-chats', mswdo2)).json().items.some((i: { request_id: string }) => i.request_id === far));
    assert.equal((await thread(mswdo2, randomUUID(), 'staff')).statusCode, 404);
    // View only (the auditor everywhere; MSWDO Staff 2 no longer holds Indigency since portal 7799c6d): reads, cannot reply.
    assert.equal((await say(ben.h, doc, { body: 'Para saan po ang Indigency?' })).statusCode, 201);
    const viewOnly = await thread(viewer, doc, 'staff');
    assert.equal(viewOnly.statusCode, 200);
    assert.equal(viewOnly.json().can_reply, false);
    assert.equal((await say(viewer, doc, { body: 'For your medical assistance.' }, 'staff')).json().error.code, 'MISSING_ACTION');
    assert.equal((await thread(mswdo2, doc, 'staff')).statusCode, 403, 'no View on the item: MSWDO Staff 2 cannot open it');
    assert.equal((await say(viewer, aid, { body: 'Auditor here.' }, 'staff')).json().error.code, 'MISSING_ACTION');
    const auditorList = (await call('GET', '/staff/request-chats', viewer)).json().items;
    assert.ok(auditorList.every((i: { can_reply: boolean }) => i.can_reply === false));
    assert.ok([aid, doc, far].every((id) => auditorList.some((i: { request_id: string }) => i.request_id === id)));
    // The barangay office works its own document.
    const ok = await say(tawad1, doc, { body: 'Para sa medical assistance po.' }, 'staff');
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().author_label, 'Barangay Secretary');
    const tawadList = (await call('GET', '/staff/request-chats', tawad1)).json().items.map((i: { request_id: string }) => i.request_id);
    assert.deepEqual(tawadList, [doc]);
    assert.deepEqual(
      (await call('GET', '/staff/request-chats?kind=tulong', sa))
        .json()
        .items.map((i: { request_id: string }) => i.request_id)
        .sort(),
      [aid, far].sort(),
    );
    assert.deepEqual(
      (await call('GET', `/staff/request-chats?kind=dokyu&office=${encodeURIComponent(MSWDO)}`, sa))
        .json()
        .items.map((i: { request_id: string }) => i.request_id),
      [doc],
    );
    assert.deepEqual((await call('GET', '/staff/request-chats?office=Barangay%20Hall', sa)).json().items, []);
    assert.equal((await call('GET', '/staff/request-chats', ben.h)).statusCode, 403);
  });

  it('refuses a full ID number in staff text', async () => {
    const res = await say(mswdo2, aid, { body: 'Your PhilSys number 1234-5678-9012-3456 is on file.' }, 'staff');
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'FULL_ID_NOT_ALLOWED');
    assert.equal(res.json().error.details.field, 'body');
  });

  it('tells the resident in the inbox, one notice per two minutes of staff messages, with the chat deep link', async () => {
    const seen = new Set((await notices(ben.userId)).map((x) => x.id));
    const fresh = async () => (await notices(ben.userId)).filter((x) => !seen.has(x.id));
    clock.set('2026-11-10T03:00:00.000Z'); // Tuesday 11:00, the start of a two-minute window
    await resign();
    await say(mswdo2, aid, { body: 'Please bring a valid ID too.' }, 'staff');
    await say(mswdo2, aid, { body: 'And the original hospital bill.' }, 'staff');
    const now = await fresh();
    assert.equal(now.length, 1, 'two messages within two minutes share one notice');
    const n = now[0]!;
    assert.equal(n.category, 'requests');
    assert.equal(n.title, `Message from ${MSWDO}`);
    assert.equal(n.body, 'Please bring a valid ID too.');
    assert.equal(n.deep_link, `milagros://requests/${aid}/chat`);
    const row = (await app.deps.store.repo(C.requests).get(aid))!;
    assert.deepEqual(n.data, { request_id: aid, reference: row.reference_no, service: row.kind });
    // A photo alone reads "Sent a photo"; messages after the window get their own notice.
    tick(3 * 60_000);
    await say(mswdo2, aid, { file_id: await uploadAs(app, mswdo2, 'chat_photo') }, 'staff');
    const last = await fresh();
    assert.equal(last.length, 2);
    assert.ok(last.some((x) => x.body === 'Sent a photo'));
    // The resident's own messages never notify the resident; the push is queued like other request notices.
    const pushes = await app.deps.store.repo(C.deliveryLog).all({ notification_id: n.id });
    assert.equal(pushes.length, 1);
    const audit = await app.deps.store.repo(C.auditLog).all({ entity: 'request', entity_id: aid });
    assert.ok(audit.filter((x) => x.action === 'request.chat_message').length >= 8, 'every post is audited (both sides)');
  });

  it('reading the chat marks its inbox notices up to that message read, and only those', async () => {
    assert.equal((await call('POST', '/citizen/notifications/read-all', ben.h, {})).statusCode, 200);
    clock.set('2026-11-10T04:00:00.000Z'); // Tuesday 12:00, office hours
    await resign();
    const first = (await say(mswdo2, aid, { body: 'Your papers are complete.' }, 'staff')).json() as Msg;
    // A chat notice that cannot be traced to its message: read when written before the next office message.
    const untraced = await app.deps.store.repo(C.notifications).insert({
      user_id: ben.userId,
      category: 'requests',
      kind: 'request.chat_message',
      level: 'info',
      title: 'Synthetic chat notice',
      body: '',
      deep_link: null,
      data: { request_id: aid },
      event_id: null,
      read_at: null,
    });
    tick(3 * 60_000);
    const second = (await say(mswdo2, aid, { body: 'You may claim on Friday.' }, 'staff')).json() as Msg;
    const other = (await say(tawad1, doc, { body: 'Your Indigency is being prepared.' }, 'staff')).json() as Msg;
    const plain = await app.deps.store.repo(C.notifications).insert({
      user_id: ben.userId,
      category: 'account',
      kind: 'account.welcome',
      level: 'info',
      title: 'Synthetic notice',
      body: 'Not about a chat.',
      deep_link: null,
      data: { request_id: aid },
      event_id: null,
      read_at: null,
    });
    const unread = async () => (await app.deps.store.repo(C.notifications).all({ user_id: ben.userId })).filter((n) => !n.read_at);
    const chatNotice = async (requestId: string) =>
      (await notices(ben.userId)).filter((n) => n.data['request_id'] === requestId && n.id !== untraced.id);
    assert.equal((await chatNotice(aid)).filter((n) => !n.read_at).length, 2);
    assert.equal((await chatNotice(doc)).filter((n) => !n.read_at).length, 1);
    let bell = (await call('GET', '/citizen/notifications', ben.h)).json().unread;
    assert.equal(bell.all, 5);
    // Staff reading their side changes no resident notice.
    assert.equal((await call('POST', `/staff/requests/${aid}/chat/read`, mswdo2, { up_to: second.id })).statusCode, 204);
    assert.equal((await unread()).length, 5);
    // Up to the first reply: its notice is read; the newer reply's, the other chat's and the non-chat notice stay unread.
    tick();
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: first.id })).statusCode, 204);
    const left = new Set((await unread()).map((n) => n.id));
    const otherNotice = (await chatNotice(doc)).find((n) => n.body === other.body)!;
    const n1 = (await chatNotice(aid)).find((n) => n.body === first.body);
    const n2 = (await chatNotice(aid)).find((n) => n.body === second.body);
    assert.equal(left.has(n1!.id), false);
    assert.equal(
      (await app.deps.store.repo(C.notifications).get(n1!.id))!.read_at,
      clock.now().toISOString(),
      'read like POST /citizen/notifications/{id}/read',
    );
    assert.equal(left.has(n2!.id), true, 'a notice for a message newer than up_to stays unread');
    assert.equal(left.has(otherNotice.id), true, "another request's chat notice stays unread");
    assert.equal(left.has(plain.id), true, 'a notice of another kind stays unread');
    assert.equal(left.has(untraced.id), false, 'written before the next office message');
    bell = (await call('GET', '/citizen/notifications', ben.h)).json().unread;
    assert.deepEqual([bell.all, bell.requests, bell.account], [3, 2, 1]);
    // Up to the newest: the second reply's notice too. Reading again changes nothing.
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: second.id })).statusCode, 204);
    assert.deepEqual((await unread()).map((n) => n.id).sort(), [otherNotice.id, plain.id].sort());
    assert.equal((await call('POST', `/citizen/requests/${aid}/chat/read`, ben.h, { up_to: second.id })).statusCode, 204);
    assert.equal((await unread()).length, 2);
    // The other chat's notice goes when that chat is read.
    assert.equal((await call('POST', `/citizen/requests/${doc}/chat/read`, ben.h, { up_to: other.id })).statusCode, 204);
    assert.deepEqual(
      (await unread()).map((n) => n.id),
      [plain.id],
    );
  });

  it('manages quick replies per office with versions and a cap of 30', async () => {
    const empty = (await call('GET', `/staff/chat-quick-replies?office=${encodeURIComponent(MSWDO)}`, mswdo2)).json();
    assert.deepEqual(empty, { items: [], offices: [{ office: MSWDO, can_edit: true }] });
    // Since 25 Dec 2026 MSWDO staff no longer work the Civil Registrar's two documents (BE-12 reversed), so they no longer
    // use that office's quick replies: only their own.
    assert.deepEqual((await call('GET', '/staff/chat-quick-replies', mswdo2)).json().offices, [{ office: MSWDO, can_edit: true }]);
    // Certificate of Indigency is an MSWDO document worked at the barangay: the Tawad secretary uses the office's quick
    // replies but does not edit them (the office's own LGU-handled services decide who edits).
    const tawadOffices = (await call('GET', '/staff/chat-quick-replies', tawad1)).json().offices as Array<{
      office: string;
      can_edit: boolean;
    }>;
    assert.deepEqual(
      tawadOffices.find((o) => o.office === MSWDO),
      { office: MSWDO, can_edit: false },
    );
    assert.deepEqual(
      tawadOffices.find((o) => o.office === 'Barangay Hall'),
      { office: 'Barangay Hall', can_edit: true },
    );
    const c = await call('POST', '/staff/chat-quick-replies', mswdo2, {
      office: MSWDO,
      title: 'Office hours',
      body: 'Our office is open Monday to Friday.',
    });
    assert.equal(c.statusCode, 201, c.body);
    const q = c.json();
    assert.deepEqual([q.office, q.title, q.version], [MSWDO, 'Office hours', 1]);
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', viewer, { office: MSWDO, title: 'X', body: 'Y' })).json().error.code,
      'MISSING_ACTION',
    );
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', tawad1, { office: MSWDO, title: 'X', body: 'Y' })).json().error.code,
      'MISSING_ACTION',
    );
    assert.equal((await call('GET', '/staff/chat-quick-replies?office=Barangay%20Hall', mswdo2)).json().error.code, 'NO_ACCESS');
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', mswdo2, { office: 'Nowhere Office', title: 'X', body: 'Y' })).statusCode,
      404,
    );
    assert.equal(
      (await call('POST', '/staff/chat-quick-replies', mswdo2, { office: MSWDO, title: '  ', body: 'Y' })).json().error.details[0].field,
      'title',
    );
    const stale = await call('PATCH', `/staff/chat-quick-replies/${q.id}`, mswdo2, { title: 'Hours', expected_version: 7 });
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const p = await call('PATCH', `/staff/chat-quick-replies/${q.id}`, mswdo2, { title: 'Hours', expected_version: 1 });
    assert.equal(p.statusCode, 200, p.body);
    assert.deepEqual([p.json().title, p.json().version], ['Hours', 2]);
    const same = await call('PATCH', `/staff/chat-quick-replies/${q.id}`, mswdo2, { title: 'Hours', expected_version: 2 });
    assert.deepEqual([same.statusCode, same.json().version], [200, 2]);
    assert.equal(
      (await call('DELETE', `/staff/chat-quick-replies/${q.id}?expected_version=1`, mswdo2)).json().error.code,
      'VERSION_CONFLICT',
    );
    assert.equal((await call('DELETE', `/staff/chat-quick-replies/${q.id}?expected_version=2`, mswdo2)).statusCode, 204);
    assert.equal(
      (await call('PATCH', `/staff/chat-quick-replies/${q.id}`, mswdo2, { title: 'Gone', expected_version: 2 })).statusCode,
      404,
    );
    for (let i = 0; i < 30; i++) {
      const r = await call('POST', '/staff/chat-quick-replies', mswdo2, {
        office: MSWDO,
        title: `Reply ${String(i).padStart(2, '0')}`,
        body: 'Sample reply text.',
      });
      assert.equal(r.statusCode, 201, r.body);
    }
    const full = await call('POST', '/staff/chat-quick-replies', mswdo2, {
      office: MSWDO,
      title: 'One too many',
      body: 'Sample reply text.',
    });
    assert.equal(full.statusCode, 409);
    assert.equal(full.json().error.code, 'QUICK_REPLY_LIMIT');
    assert.equal((await call('GET', `/staff/chat-quick-replies?office=${encodeURIComponent(MSWDO)}`, mswdo2)).json().items.length, 30);
  });

  it('serves sample office hours until someone saves the settings, then auto-replies once per chat per Manila day', async () => {
    const url = `/staff/chat-settings?office=${encodeURIComponent(MSWDO)}`;
    const d = (await call('GET', url, mswdo2)).json();
    assert.equal(d.office, MSWDO);
    assert.equal(d.version, 0);
    assert.equal(d.auto_reply.sample, true);
    assert.equal(d.auto_reply.enabled, false);
    assert.deepEqual(d.auto_reply.hours, {
      tz: 'Asia/Manila',
      days: [1, 2, 3, 4, 5].map((day) => ({ day, open: '08:00', close: '17:00' })),
    });
    assert.equal((await call('GET', url, bearer(await signIn(app, staff('editor1'))))).json().error.code, 'NO_ACCESS');
    assert.equal((await call('GET', url, tawad1)).statusCode, 200, 'read by those who use the office chats');
    assert.equal(
      (await call('GET', '/staff/chat-settings', sa)).json().error.details[0].field,
      'office',
      'the Super Admin sees every office: name one',
    );
    const autos = async () => (await app.deps.store.repo(C.requestChatMessages).all({ request_id: aid })).filter((m) => m.from === 'auto');
    // Off by default: nothing after hours.
    clock.set('2026-11-10T14:00:00.000Z'); // Tuesday 22:00
    await resign();
    assert.equal((await say(ben.h, aid, { body: 'Gabi na po, sorry.' })).statusCode, 201);
    assert.equal((await autos()).length, 0);
    const bad = await call('PUT', '/staff/chat-settings', mswdo2, {
      ...d,
      auto_reply: { ...d.auto_reply, hours: { tz: 'Asia/Manila', days: [{ day: 1, open: '17:00', close: '08:00' }] } },
      expected_version: 0,
    });
    assert.equal(bad.json().error.code, 'VALIDATION_FAILED');
    assert.equal((await call('PUT', '/staff/chat-settings', viewer, { ...d, expected_version: 0 })).json().error.code, 'MISSING_ACTION');
    assert.equal((await call('PUT', '/staff/chat-settings', tawad1, { ...d, expected_version: 0 })).json().error.code, 'MISSING_ACTION');
    const saved = await call('PUT', '/staff/chat-settings', mswdo2, {
      office: MSWDO,
      auto_reply: { ...d.auto_reply, enabled: true },
      expected_version: 0,
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual([saved.json().version, saved.json().auto_reply.sample, saved.json().auto_reply.enabled], [1, false, true]);
    assert.equal(
      (
        await call('PUT', '/staff/chat-settings', mswdo2, {
          office: MSWDO,
          auto_reply: { ...d.auto_reply, enabled: true },
          expected_version: 0,
        })
      ).json().error.code,
      'VERSION_CONFLICT',
    );
    assert.equal((await call('GET', url, viewer)).json().auto_reply.sample, false);
    // Outside hours: one automatic reply, saying when staff will answer.
    tick(60_000);
    const res = await say(ben.h, aid, { body: 'Hello po ulit.' });
    assert.equal(res.statusCode, 201);
    let auto = await autos();
    assert.equal(auto.length, 1);
    assert.equal(auto[0]!.author_label, 'Automatic reply');
    assert.match(auto[0]!.body!, /when it opens: tomorrow at 8:00 AM\.$/);
    const r = (await thread(ben.h, aid)).json();
    assert.equal(r.messages.at(-1).from, 'auto');
    assert.equal((await call('GET', '/citizen/request-chats', ben.h)).json().items[0].unread_count >= 1, true);
    assert.ok((await notices(ben.userId)).some((x) => x.title === `Automatic reply from ${MSWDO}` && x.body === auto[0]!.body));
    // Same Manila day: no second one. Next day before 8:00: one more. Inside hours: none.
    await say(ben.h, aid, { body: 'Isa pa po.' });
    assert.equal((await autos()).length, 1);
    clock.set('2026-11-10T22:30:00.000Z'); // Wednesday 6:30
    await resign();
    await say(ben.h, aid, { body: 'Good morning po.' });
    auto = await autos();
    assert.equal(auto.length, 2);
    assert.match(auto[1]!.body!, /today at 8:00 AM\.$/);
    clock.set('2026-11-11T02:00:00.000Z'); // Wednesday 10:00
    clock.advance(DAY); // Thursday 10:00, a new day inside hours
    await resign();
    await say(ben.h, aid, { body: 'Nandito na po ako.' });
    assert.equal((await autos()).length, 2);
    // Turned off again: none after hours.
    const v = (await call('GET', url, mswdo2)).json();
    assert.equal(
      (
        await call('PUT', '/staff/chat-settings', mswdo2, {
          office: MSWDO,
          auto_reply: { ...v.auto_reply, enabled: false },
          expected_version: v.version,
        })
      ).statusCode,
      200,
    );
    clock.set('2026-11-12T13:00:00.000Z'); // Thursday 21:00
    await resign();
    await say(ben.h, aid, { body: 'Salamat po!' });
    assert.equal((await autos()).length, 2);
  });
});

describe('request chat closing (BE-10)', () => {
  const clock = new ManualClock('2026-11-10T01:00:00.000Z');
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let sa: H;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    ben = await verifiedCitizen(app, { first: 'Sarado', last: 'Usap', mobile: '09171239002', barangay: 'Tawad' });
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  it('stays open 30 days after the request is released, then both sides can only read', async () => {
    const id = (
      await call(
        'POST',
        '/citizen/requests',
        ben.h,
        await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
      )
    ).json().id as string;
    const send = (h: H, side: 'citizen' | 'staff', body = 'A message.') =>
      call('POST', `/${side}/requests/${id}/chat/messages`, h, { client_uuid: randomUUID(), body });
    const first = await send(ben.h, 'citizen');
    assert.equal(first.statusCode, 201, first.body);
    const row = (await app.deps.store.repo(C.requests).get(id))!;
    const at = clock.now().toISOString();
    await app.deps.store.repo(C.requests).update(id, {
      status: 'Released',
      closed_at: at,
      status_history: [...row.status_history, { status: 'Released', at, remarks: null, actor: 'Sample officer', by_user_id: null }],
    });
    // Sessions expire long before: sign in again after each jump.
    const fresh = async () => {
      ben.h = bearer(await signIn(app, ben.email, 'Sample-Pass1'));
      sa = bearer(await signIn(app, staff('sa')));
    };
    clock.advance(29 * DAY);
    await fresh();
    assert.equal((await send(sa, 'staff')).statusCode, 201);
    const open = (await call('GET', `/citizen/requests/${id}/chat`, ben.h)).json().state;
    assert.deepEqual(open, { open: true, closes_at: new Date(Date.parse(at) + 30 * DAY).toISOString(), closed_reason: null });
    clock.advance(DAY + 1000);
    await fresh();
    for (const [h, side] of [
      [ben.h, 'citizen'],
      [sa, 'staff'],
    ] as const) {
      const res = await send(h, side);
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error.code, 'CHAT_CLOSED');
    }
    const closed = (await call('GET', `/citizen/requests/${id}/chat`, ben.h)).json();
    assert.deepEqual([closed.state.open, closed.state.closed_reason], [false, 'request_closed']);
    assert.equal(closed.messages.length, 2, 'still readable');
    assert.equal((await call('GET', `/staff/requests/${id}/chat`, sa)).json().state.open, false);
    assert.equal((await call('GET', '/citizen/request-chats', ben.h)).json().items[0].state.open, false);
  });

  it('counts a rejection as final only once it can no longer be appealed', () => {
    const t0 = '2026-11-10T01:00:00.000Z';
    const base = {
      status: 'Rejected',
      status_history: [{ status: 'Rejected', at: t0, remarks: null, actor: 'x', by_user_id: null }],
      rejected_at: t0,
      closed_at: t0,
      appeal: null,
      updated_at: t0,
    } as unknown as RequestRow;
    const at = (days: number) => new Date(Date.parse(t0) + days * DAY);
    // Appeal possible until 10 Dec (Manila); the chat stays open, then 30 more days: it closes at the start of 10 Jan (Manila).
    assert.equal(chatState(base, at(45)).open, true);
    assert.equal(chatState(base, at(1)).closes_at, '2027-01-09T16:00:00.000Z');
    assert.equal(chatState(base, at(61)).open, false);
    // An appeal waiting for a decision: the request reads Under Review, open.
    assert.deepEqual(chatState({ ...base, status: 'Under Review', appeal: { state: 'open' } } as unknown as RequestRow, at(200)), {
      open: true,
      closes_at: null,
      closed_reason: null,
    });
    // Appeal denied: final at the denial.
    const denied = { ...base, appeal: { state: 'denied' }, closed_at: at(10).toISOString() } as unknown as RequestRow;
    assert.equal(chatState(denied, at(39)).open, true);
    assert.deepEqual(chatState(denied, at(41)), { open: false, closes_at: at(40).toISOString(), closed_reason: 'request_closed' });
    // Cancelled and Completed close the same way; anything still being worked is open.
    for (const status of ['Cancelled', 'Completed'])
      assert.equal(chatState({ ...base, status, appeal: null } as unknown as RequestRow, at(31)).open, false);
    for (const status of ['Submitted', 'Under Verification', 'Approved', 'Mark to Release'])
      assert.equal(chatState({ ...base, status } as unknown as RequestRow, at(400)).open, true);
  });

  it('knows the office hours and the next opening in Manila time', () => {
    const days = [1, 2, 3, 4, 5].map((day) => ({ day, open: '08:00', close: '17:00' }));
    assert.equal(withinHours(days, new Date('2026-11-13T08:59:00.000Z')), true); // Friday 16:59
    assert.equal(withinHours(days, new Date('2026-11-13T09:00:00.000Z')), false); // Friday 17:00
    assert.equal(nextOpening(days, new Date('2026-11-13T09:00:00.000Z')), 'Monday at 8:00 AM');
    assert.equal(nextOpening([{ day: 6, open: '13:30', close: '15:00' }], new Date('2026-11-13T22:00:00.000Z')), 'today at 1:30 PM'); // Saturday 6:00
    assert.equal(nextOpening([], new Date('2026-11-13T22:00:00.000Z')), 'during office hours');
  });
});

describe('request chat demo seed (BE-10)', () => {
  const clock = new ManualClock('2026-11-12T01:00:00.000Z');
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
  });
  after(() => app.close());

  it('seeds a short sample conversation on two seeded requests, staff by role title, once', async () => {
    const call = caller(app);
    const perlita = bearer(await signIn(app, PERLITA));
    const list = (await call('GET', '/citizen/request-chats', perlita)).json();
    // Owner, 23 Nov 2026: the sample incident report's chat (seedDemoIncidentChat) is listed too, its reply newest.
    assert.equal(list.items.length, 7, 'every seeded request and the sample incident report are listed');
    assert.deepEqual(
      list.items.slice(0, 3).map((i: { reference: string }) => i.reference),
      ['IR-2026-0001', 'DOK-2026-0014', 'TUL-2026-0004'],
    );
    assert.deepEqual(
      list.items.slice(0, 3).map((i: { unread_count: number }) => i.unread_count),
      [1, 1, 0],
    );
    assert.equal(list.unread_total, 2);
    assert.ok(list.items.slice(3).every((i: { last_message: unknown }) => i.last_message === null));
    const tul = (await call('GET', `/citizen/requests/${list.items[2].request_id}/chat`, perlita)).json();
    assert.deepEqual(
      tul.messages.map((m: Msg) => [m.from, m.author_label]),
      [
        ['resident', 'Perlita Quiambao'],
        ['staff', 'MSWDO staff'],
        ['resident', 'Perlita Quiambao'],
      ],
    );
    assert.equal(tul.staff_read_up_to, tul.messages[2].id);
    const sa = bearer(await signIn(app, staff('sa')));
    assert.equal((await call('GET', '/staff/request-chats', sa)).json().items.length, 3, 'two request chats and the incident chat');
    assert.equal((await call('GET', '/staff/request-chats?kind=tulong', sa)).json().items.length, 1);
    const { seedDemoChats } = await import('../../src/seed/demo-chats.ts');
    assert.equal(await seedDemoChats(app.deps.store, clock), 0, 'idempotent');
    // No inbox notice is written for the sample messages.
    await app.deps.background.drain();
    assert.equal((await app.deps.store.repo(C.notifications).all()).filter((n) => n.kind === 'request.chat_message').length, 0);
  });
});
