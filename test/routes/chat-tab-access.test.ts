// Owner, 23 Nov 2026: "make it so that officer accounts that do not have access with sakuna will have no access to sakuna
// chats too, and do the same for the dokyu and tulong". For each chat kind, a staff account without that tab (or without
// the sub function that opens it, or the item or barangay) gets nothing about those chats on any route; one with it does.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, bearer, buildDemoApp, signIn, reopenDokyu } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';
import { commandData } from '../command-fixtures.ts';

type Kind = 'dokyu' | 'tulong' | 'incident';
type Item = { request_id: string; kind: string; unread_count: number };
const MSWDO = 'Municipal Social Welfare and Development Office';
const MCR = 'Office of the Municipal Civil Registrar';

describe('chat access follows the tab (owner, 23 Nov 2026)', () => {
  const clock = new ManualClock('2026-11-10T01:00:00.000Z'); // Tuesday 9:00 in Manila
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, mswdo2: H, mdrrmo1: H, tawad1: H, treasurer1: H, viewer: H;
  let ben: Awaited<ReturnType<typeof verifiedCitizen>>;
  let perlita: H;
  let mdrrmo: string;
  /** Per kind: the chat's id, a resident message id, a resident photo, a staff route prefix. */
  const chat = {} as Record<Kind, { id: string; message: string; photo: string; base: string; citizen: string }>;
  const tick = () => clock.advance(1000);
  const post = (h: H, url: string, body: Record<string, unknown>) => {
    tick();
    return call('POST', url, h, { client_uuid: randomUUID(), ...body });
  };
  /** The staff chat list; its unread total counts only the rows it shows (no chat the person cannot open adds to the badge). */
  const list = async (h: H) => {
    const l = (await call('GET', '/staff/request-chats', h)).json() as { items: Item[]; unread_total: number };
    assert.equal(
      l.unread_total,
      l.items.reduce((n, i) => n + i.unread_count, 0),
    );
    return l;
  };

  /** Every staff route of one chat, as the person sees it: status codes, and whether the lists show it. */
  async function seen(h: H, kind: Kind) {
    const c = chat[kind];
    const l = await list(h);
    const filtered = (await call('GET', `/staff/request-chats?kind=${kind}`, h)).json().items as Item[];
    return {
      listed: l.items.some((i) => i.request_id === c.id) || filtered.some((i) => i.request_id === c.id),
      thread: (await call('GET', `${c.base}/chat`, h)).statusCode,
      read: (await call('POST', `${c.base}/chat/read`, h, { up_to: c.message })).statusCode,
      photo: (await call('GET', `/files/${c.photo}/url`, h)).statusCode,
    };
  }
  const none = { listed: false, thread: 403, read: 403, photo: 403 };
  const all = { listed: true, thread: 200, read: 204, photo: 200 };
  const sendStatus = async (h: H, kind: Kind) =>
    (await post(h, `${chat[kind].base}/chat/messages`, { body: 'Hello (sample).' })).statusCode;
  const offices = async (h: H) => ((await call('GET', '/staff/chat-quick-replies', h)).json().offices ?? []) as Array<{ office: string }>;
  const tools = async (h: H, office: string) => [
    (await call('GET', `/staff/chat-quick-replies?office=${encodeURIComponent(office)}`, h)).statusCode,
    (await call('GET', `/staff/chat-settings?office=${encodeURIComponent(office)}`, h)).statusCode,
    (await post(h, '/staff/chat-quick-replies', { office, title: 'Sample', body: 'Sample quick reply.' })).statusCode,
  ];
  const grantViewer = async (tabs: Record<string, unknown>, scope: 'lgu' | string[] = 'lgu') => {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, { scope, tabs });
    assert.equal(r.statusCode, 200, r.body);
    viewer = bearer(await signIn(app, staff('viewer')));
  };

  before(async () => {
    app = await buildDemoApp({}, { clock });
    await reopenDokyu(app);
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    mdrrmo1 = bearer(await signIn(app, staff('mdrrmo1')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    treasurer1 = bearer(await signIn(app, staff('treasurer1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    perlita = bearer(await signIn(app, PERLITA));
    mdrrmo = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.name;
    ben = await verifiedCitizen(app, { first: 'Tabi', last: 'Usap', mobile: '09171239031', barangay: 'Tawad' });
    const file = async (body: Record<string, unknown>) => {
      tick();
      const r = await call('POST', '/citizen/requests', ben.h, await withRequiredFiles(app, ben.h, { client_uuid: randomUUID(), ...body }));
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const ids: Record<Kind, string> = {
      tulong: await file({ service_key: 'tulong_medical' }),
      dokyu: await file({ service_key: 'dokyu_indigency', form_fields: { purpose: 'Medical Assistance' } }),
      incident: (
        await call('POST', '/citizen/command-reports', perlita, { client_uuid: randomUUID(), event_id: null, data: commandData() })
      ).json().id,
    };
    for (const kind of ['tulong', 'dokyu', 'incident'] as const) {
      const who = kind === 'incident' ? perlita : ben.h;
      const citizen = kind === 'incident' ? `/citizen/command-reports/${ids[kind]}` : `/citizen/requests/${ids[kind]}`;
      const base = kind === 'incident' ? `/staff/command-incidents/${ids[kind]}` : `/staff/requests/${ids[kind]}`;
      const photo = await uploadAs(app, who, 'chat_photo');
      assert.equal((await post(who, `${citizen}/chat/messages`, { file_id: photo })).statusCode, 201);
      const m = await post(who, `${citizen}/chat/messages`, { body: 'Good morning po (sample).' });
      assert.equal(m.statusCode, 201, m.body);
      chat[kind] = { id: ids[kind], message: m.json().id, photo, base, citizen };
    }
  });
  after(() => app.close());

  it('Sakuna: MSWDO staff (no Sakuna) and Dokyu/Tulong-only staff get nothing about incident chats; MDRRMO staff do', async () => {
    for (const h of [mswdo2, tawad1, treasurer1]) {
      assert.deepEqual(await seen(h, 'incident'), none);
      assert.equal(await sendStatus(h, 'incident'), 403);
      assert.ok(!(await offices(h)).some((o) => o.office === mdrrmo));
      assert.deepEqual(await tools(h, mdrrmo), [403, 403, 403]);
    }
    assert.deepEqual(await seen(mdrrmo1, 'incident'), all);
    assert.equal(await sendStatus(mdrrmo1, 'incident'), 201);
    assert.deepEqual(await offices(mdrrmo1), [{ office: mdrrmo, can_edit: true }]);
  });

  it('Sakuna: the Sakuna tab without Command & response opens no incident chat and no MDRRMO chat tools', async () => {
    // (Command & response is its own sub function: a grant of the item brings the sub function with it.)
    await grantViewer({ sakuna: { subs: ['incident-reports'], items: { 'Incident reports': ['View', 'Respond'] } } });
    const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    assert.equal(
      (
        await call('PUT', '/staff/command-office-access/viewer', sa, {
          expected_version: acl?.version ?? 0,
          office_ids: [(await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!.id],
        })
      ).statusCode,
      200,
    );
    assert.deepEqual(await seen(viewer, 'incident'), none);
    assert.equal(await sendStatus(viewer, 'incident'), 403);
    assert.deepEqual(await offices(viewer), []);
    assert.deepEqual(await tools(viewer, mdrrmo), [403, 403, 403]);
    // With Command & response: opens and replies.
    await grantViewer({ sakuna: { subs: ['command-and-response'], items: { 'Command & response': ['View', 'Respond'] } } });
    assert.deepEqual(await seen(viewer, 'incident'), all);
    assert.equal(await sendStatus(viewer, 'incident'), 201);
  });

  it('Dokyu: MDRRMO staff (no Dokyu) get no Dokyu chat or Dokyu-only office; the treasurer and MSWDO staff not one outside their items; the barangay office does', async () => {
    assert.deepEqual(await seen(mdrrmo1, 'dokyu'), none);
    assert.equal(await sendStatus(mdrrmo1, 'dokyu'), 403);
    assert.deepEqual(await tools(mdrrmo1, MCR), [403, 403, 403]);
    // Dokyu, but not this item (Certificate of Indigency): nothing about it either.
    for (const h of [treasurer1, mswdo2]) {
      assert.deepEqual(await seen(h, 'dokyu'), none);
      assert.equal(await sendStatus(h, 'dokyu'), 403);
    }
    assert.deepEqual(await seen(tawad1, 'dokyu'), all);
    assert.equal(await sendStatus(tawad1, 'dokyu'), 201);
  });

  it('Dokyu: the item without the queue or pickup sub function opens nothing; another barangay neither', async () => {
    await grantViewer({ dokyu: { subs: ['fees'], items: { Indigency: ['View', 'Process'] } } });
    assert.deepEqual(await seen(viewer, 'dokyu'), none);
    assert.equal(await sendStatus(viewer, 'dokyu'), 403);
    assert.ok(!(await offices(viewer)).some((o) => o.office === MSWDO));
    assert.deepEqual(await tools(viewer, MSWDO), [403, 403, 403]);
    await grantViewer({ dokyu: { subs: ['request-queue'], items: { Indigency: ['View', 'Process'] } } }, ['Bacolod']);
    assert.deepEqual(await seen(viewer, 'dokyu'), none, 'another barangay');
    await grantViewer({ dokyu: { subs: ['request-queue'], items: { Indigency: ['View', 'Process'] } } }, ['Tawad']);
    assert.deepEqual(await seen(viewer, 'dokyu'), all);
  });

  it('Tulong: MDRRMO staff, the barangay office and the treasurer (no Tulong) get no Tulong chat; MSWDO staff do', async () => {
    for (const h of [mdrrmo1, tawad1, treasurer1]) {
      assert.deepEqual(await seen(h, 'tulong'), none);
      assert.equal(await sendStatus(h, 'tulong'), 403);
    }
    assert.deepEqual(await seen(mswdo2, 'tulong'), all);
    assert.equal(await sendStatus(mswdo2, 'tulong'), 201);
  });

  it('photos: Tulong access does not open a Dokyu chat photo, nor another Tulong item', async () => {
    await grantViewer({ tulong: { subs: ['applications'], items: { 'Medical AICS': ['View'] } } });
    assert.equal((await call('GET', `/files/${chat.dokyu.photo}/url`, viewer)).statusCode, 403);
    assert.equal((await call('GET', `/files/${chat.tulong.photo}/url`, viewer)).statusCode, 200);
    await grantViewer({ tulong: { subs: ['applications'], items: { 'Burial AICS': ['View'] } } });
    assert.equal((await call('GET', `/files/${chat.tulong.photo}/url`, viewer)).statusCode, 403);
    await grantViewer({ dokyu: { subs: ['request-queue'], items: { Cedula: ['View'] } } });
    assert.equal((await call('GET', `/files/${chat.dokyu.photo}/url`, viewer)).statusCode, 403);
  });

  it('the Super Admin sees all three; viewing as someone follows that person', async () => {
    for (const kind of ['dokyu', 'tulong', 'incident'] as const) {
      const s = await seen(sa, kind);
      assert.deepEqual([s.listed, s.thread, s.read, s.photo], [true, 200, 204, 200], kind);
    }
    const as = (person: string) => ({ ...sa, 'x-view-as': person });
    for (const [person, kinds] of [
      ['mdrrmo1', { incident: true, dokyu: false, tulong: false }],
      ['mswdo2', { incident: false, dokyu: false, tulong: true }],
      ['tawad1', { incident: false, dokyu: true, tulong: false }],
    ] as const) {
      for (const kind of ['dokyu', 'tulong', 'incident'] as const) {
        const s = await seen(as(person), kind);
        assert.equal(s.listed, kinds[kind], `${person} ${kind} listed`);
        assert.equal(s.thread, kinds[kind] ? 200 : 403, `${person} ${kind} thread`);
        assert.equal(s.photo, kinds[kind] ? 200 : 403, `${person} ${kind} photo`);
      }
    }
  });

  it('staff get no inbox notice about chat messages (only the resident does)', async () => {
    await app.deps.background.drain();
    const staffUsers = new Set((await app.deps.store.repo(C.users).all({ kind: 'staff' })).map((u) => u.id));
    const chatNotices = (await app.deps.store.repo(C.notifications).all()).filter(
      (n) => n.kind === 'request.chat_message' || n.kind === 'command.chat_message',
    );
    assert.ok(chatNotices.length > 0);
    assert.ok(chatNotices.every((n) => !staffUsers.has(n.user_id)));
  });
});
