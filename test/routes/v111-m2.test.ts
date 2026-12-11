/**
 * v1.1.1 patch: Rhowel's M2 mobile fixes (profile casing, 413 for oversize files, shared sex enum, own verification
 * files, emergency contact versioning, optional sign-out body, session sweep) and Gaston's portal A2 asks
 * (duplicates/households paging, staff household writes, request more info, latest verification id, save history,
 * demo residents for E2E).
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C, SEX_VALUES } from '../../src/data/collections.ts';
import { OPTIONS } from '../../src/modules/residents/options.ts';
import { subSlug } from '../../src/modules/access/portal/nav.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { normalizeInputKeysDeep } from '../../src/plugins/input-keys.ts';
import { z } from 'zod';
import { NICANOR, PERLITA, bearer, buildDemoApp, multipart, signIn } from '../helpers.ts';

type H = Record<string, string>;
const staff = (id: string) => `${id}@milagros-admin.test`;
const DAY = 86_400_000;

describe('v1.1.1 (M2 mobile + A2 portal)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let sa: H;
  let tawad1: H;
  let mswdo2: H;
  let perlita: H;
  let nicanor: H;
  const call = (method: string, url: string, headers: H, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const png = (w = 64, h = 64) =>
    sharp({ create: { width: w, height: h, channels: 3, background: '#c93' } })
      .png()
      .toBuffer();
  async function upload(h: H, purpose: string, data?: Buffer) {
    const mp = multipart({ purpose }, { data: data ?? (await png()), contentType: 'image/png' });
    return app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload });
  }
  async function register(first: string, last: string, mobile: string, barangay: string) {
    const email = `${first}.${last}@example.com`.toLowerCase();
    const r = await call(
      'POST',
      '/citizen/register',
      {},
      {
        first_name: first,
        last_name: last,
        birthdate: '1991-02-03',
        sex: 'Prefer not',
        mobile,
        email,
        barangay,
        password: 'Sample-Pass1',
        terms_accepted: true,
      },
    );
    assert.equal(r.statusCode, 201, r.body);
    return bearer(await signIn(app, email, 'Sample-Pass1'));
  }
  async function submit(h: H) {
    const id_scan_file_id = (await upload(h, 'id_scan')).json().id as string;
    const selfie_file_id = (await upload(h, 'selfie')).json().id as string;
    const r = await call('POST', '/citizen/verification', h, { id_type: 'PhilSys', id_scan_file_id, selfie_file_id, terms_accepted: true });
    assert.equal(r.statusCode, 201, r.body);
    return { id_scan_file_id, selfie_file_id, submission: r.json().current.id as string };
  }

  before(async () => {
    app = await buildDemoApp({}, { clock }, (a) => {
      // A multipart file over the server-wide limit surfaces as this Fastify error outside a route's own handling.
      a.get('/api/v1/__test/too-large', async () => {
        throw Object.assign(new Error('too large'), { code: 'FST_REQ_FILE_TOO_LARGE', statusCode: 413 });
      });
    });
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    mswdo2 = bearer(await signIn(app, staff('mswdo2')));
    perlita = bearer(await signIn(app, PERLITA));
    nicanor = bearer(await signIn(app, NICANOR));
  });
  after(() => app.close());

  // ---------------------------------------------------------------- 1. profile casing
  it('1. profile PATCH: snake_case is the standard, camelCase is accepted, and snake_case wins when both are sent', async () => {
    const snake = await call('PATCH', '/citizen/profile', nicanor, {
      personal: { occupation: 'Boat builder', sitio_purok: 'Purok 5' },
      household: { number_of_rooms: 3 },
    });
    assert.equal(snake.statusCode, 200, snake.body);
    assert.equal(snake.json().profile.personal.occupation, 'Boat builder');
    assert.equal(snake.json().profile.personal.sitioPurok, 'Purok 5');
    assert.equal(snake.json().profile.household.numberOfRooms, 3);
    const camel = await call('PATCH', '/citizen/profile', nicanor, {
      personal: { occupation: 'Fisherman', isPWD: true },
      familyName: 'Sarmiento-Cruz',
    });
    assert.equal(camel.statusCode, 200, camel.body);
    assert.equal(camel.json().profile.personal.isPWD, true);
    assert.equal(camel.json().profile.familyName, 'Sarmiento-Cruz');
    const both = await call('PATCH', '/citizen/profile', nicanor, {
      personal: { occupation: 'camel loses', middleName: 'Camel' },
      familyName: 'Camel',
      family_name: 'Snake',
    });
    assert.equal(both.statusCode, 200, both.body);
    const both2 = await call('PATCH', '/citizen/profile', nicanor, {
      personal: { occupation: 'Snake wins', middleName: 'Camel', middle_name: 'Snake' },
    });
    assert.equal(both2.json().profile.personal.middleName, 'Snake');
    assert.equal(both2.json().profile.personal.occupation, 'Snake wins');
    assert.equal(both.json().profile.familyName, 'Snake');
    const order = await call('PATCH', '/citizen/profile', nicanor, { personal: { middle_name: 'Snake2', middleName: 'Camel2' } });
    assert.equal(order.json().profile.personal.middleName, 'Snake2');
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    const body = spec.components.schemas.ProfilePatchRequestInput ?? spec.components.schemas.ProfilePatchRequest;
    assert.ok(body, 'ProfilePatchRequest schema');
    assert.ok('family_name' in body.properties && 'emergency_contact' in body.properties);
  });

  // ---------------------------------------------------------------- 2. 413
  it('2. a file over the purpose limit is 413 FILE_TOO_LARGE with the limit; a wrong type stays 422', async () => {
    const big = Buffer.concat([await png(), Buffer.alloc(1024 * 1024 + 10)]);
    for (const inQuery of [true, false]) {
      const mp = multipart(inQuery ? {} : { purpose: 'signature' }, { data: big, contentType: 'image/png' });
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/files${inQuery ? '?purpose=signature' : ''}`,
        headers: { ...perlita, ...mp.headers },
        payload: mp.payload,
      });
      assert.equal(res.statusCode, 413, `inQuery=${inQuery}`);
      assert.equal(res.json().error.code, 'FILE_TOO_LARGE');
      assert.equal(res.json().error.details.max_bytes, 1024 * 1024);
      assert.equal(res.json().error.details.purpose, 'signature');
    }
    const pdf = Buffer.from('%PDF-1.4\n%synthetic\n');
    const wrong = await upload(perlita, 'selfie', pdf);
    assert.equal(wrong.statusCode, 422);
    assert.equal(wrong.json().error.code, 'FILE_TYPE_NOT_ALLOWED');
    const overflow = await app.inject({ method: 'GET', url: '/api/v1/__test/too-large' });
    assert.equal(overflow.statusCode, 413);
    assert.equal(overflow.json().error.code, 'FILE_TOO_LARGE');
    assert.ok(overflow.json().error.details.max_bytes >= 50 * 1024 * 1024);
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.ok(spec.paths['/api/v1/files'].post.responses['413']);
    assert.ok(spec.paths['/api/v1/files'].post.responses['422']);
  });

  // ---------------------------------------------------------------- 3. sex enum
  it('3. profile sex accepts the register values, including "Prefer not" (one shared enum)', async () => {
    assert.deepEqual([...OPTIONS.sex], [...SEX_VALUES]);
    assert.ok(SEX_VALUES.includes('Prefer not'));
    const r = await call('PATCH', '/citizen/profile', nicanor, { personal: { sex: 'Prefer not' } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().profile.personal.sex, 'Prefer not');
    assert.equal((await call('PATCH', '/citizen/profile', nicanor, { personal: { sex: 'Other' } })).statusCode, 400);
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    const reg = JSON.stringify(spec.paths['/api/v1/citizen/register'].post.requestBody);
    assert.ok(reg.includes('Prefer not') || JSON.stringify(spec.components.schemas).includes('Prefer not'));
    assert.equal((await call('PATCH', '/citizen/profile', nicanor, { personal: { sex: 'Male' } })).statusCode, 200);
  });

  // ---------------------------------------------------------------- 4. own verification files
  it('4. a resident can list and open their own verification files; other residents and out-of-scope staff cannot', async () => {
    const ana = await register('Ana', 'Mirasol', '09171239001', 'Jamorawon');
    const { id_scan_file_id, selfie_file_id } = await submit(ana);
    const list = await call('GET', '/citizen/verification/files', ana);
    assert.equal(list.statusCode, 200, list.body);
    const items = list.json().items as Array<{ kind: string; file_id: string; path: string; status: string }>;
    assert.deepEqual(items.map((i) => i.kind).sort(), ['id_scan', 'selfie']);
    assert.deepEqual(items.map((i) => i.file_id).sort(), [id_scan_file_id, selfie_file_id].sort());
    assert.equal(items[0]!.status, 'Pending Review');
    const raw = await app.inject({ method: 'GET', url: items[0]!.path });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers['content-type'], 'image/png');
    assert.equal((await call('GET', `/files/${id_scan_file_id}`, ana)).statusCode, 200);
    assert.equal((await call('GET', `/files/${id_scan_file_id}/url`, ana)).statusCode, 200);
    assert.equal((await call('GET', `/files/${id_scan_file_id}/url`, perlita)).statusCode, 403);
    assert.equal((await call('GET', `/files/${id_scan_file_id}/url`, tawad1)).statusCode, 403);
    assert.equal((await call('GET', `/files/${id_scan_file_id}/url`, sa)).statusCode, 200);
    assert.deepEqual((await call('GET', '/citizen/verification/files', perlita)).json().items, []);
  });

  // ---------------------------------------------------------------- 5. emergency contact version
  it('5. changing only the emergency contact bumps the profile version and ETag; a stale version is 409', async () => {
    const before = await call('GET', '/citizen/profile', perlita);
    const v0 = before.json().version as number;
    assert.equal(before.headers.etag, `"v${v0}"`);
    const r = await call('PATCH', '/citizen/profile', perlita, {
      emergency_contact: { name: 'Rogelio Escano', relationship: 'Brother', number: '09190009099' },
      expected_version: v0,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().version, v0 + 1);
    assert.equal(r.headers.etag, `"v${v0 + 1}"`);
    assert.deepEqual(r.json().changed, ['emergency_contact']);
    const stale = await call('PATCH', '/citizen/profile', perlita, { emergencyContact: null, expected_version: v0 });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
    const same = await call('PATCH', '/citizen/profile', perlita, {
      emergency_contact: { name: 'Rogelio Escano', relationship: 'Brother', number: '09190009099' },
    });
    assert.equal(same.json().version, v0 + 1, 'no change, no bump');
    assert.equal((await call('GET', '/citizen/profile', perlita)).headers.etag, `"v${v0 + 1}"`);
  });

  // ---------------------------------------------------------------- 6. sign-out body optional
  it('6. sign-out: requestBody is optional in OpenAPI; no body, {} and an empty JSON body all work', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    const rb = spec.paths['/api/v1/auth/sign-out'].post.requestBody;
    assert.equal(rb.required, false);
    assert.ok(rb.content['application/json'].schema.$ref, 'plain object schema');
    for (const variant of ['none', 'empty-json', 'object'] as const) {
      const token = await signIn(app, PERLITA);
      const headers: H = {
        ...bearer(token),
        ...(variant === 'empty-json' ? { 'content-type': 'application/json', 'content-length': '0' } : {}),
      };
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/sign-out',
        headers,
        ...(variant === 'object' ? { payload: {} } : {}),
      });
      assert.equal(res.statusCode, 200, `${variant}: ${res.body}`);
      assert.equal(res.json().signed_out, 'session');
    }
    perlita = bearer(await signIn(app, PERLITA));
  });

  // ---------------------------------------------------------------- 8. duplicates
  it('8. staff duplicates: barangay, q and cursor paging (default unchanged), scope-checked', async () => {
    const all = (await call('GET', '/staff/duplicates', sa)).json();
    assert.equal(all.next_cursor, null);
    assert.equal(all.items.length, all.total);
    assert.ok(all.total >= 3);
    const tawad = (await call('GET', '/staff/duplicates?barangay=Tawad', sa)).json();
    assert.ok(tawad.items.length >= 1 && tawad.items.every((d: { barangay: string }) => d.barangay === 'Tawad'));
    const q = (await call('GET', '/staff/duplicates?q=armando', sa)).json();
    assert.equal(q.total, 1);
    assert.equal(q.items[0].barangay, 'Bacolod');
    assert.equal((await call('GET', `/staff/duplicates?q=${q.items[0].ref}`, sa)).json().total, 1);
    const p1 = (await call('GET', '/staff/duplicates?limit=1', sa)).json();
    assert.equal(p1.items.length, 1);
    assert.ok(p1.next_cursor);
    assert.equal(p1.total, all.total);
    const p2 = (await call('GET', `/staff/duplicates?limit=1&cursor=${p1.next_cursor}`, sa)).json();
    assert.notEqual(p2.items[0].id, p1.items[0].id);
    assert.equal(p2.items[0].id, all.items[1].id);
    assert.equal((await call('GET', '/staff/duplicates?cursor=bogus', sa)).statusCode, 400);
    // Give Tawad's secretary the Duplicate accounts page: scope still limits it to Tawad.
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'tawad1' }))!;
    const grant = (await app.deps.store.repo(C.staffGrants).findOne({ staff_id: profile.id, tab: 'residents' }))!;
    await app.deps.store.repo(C.staffGrants).update(grant.id, {
      subs: [...grant.subs, subSlug('Duplicate accounts')],
      items: { ...grant.items, 'Duplicate accounts': ['View', 'Verify'] },
    });
    const mine = (await call('GET', '/staff/duplicates', tawad1)).json();
    assert.ok(mine.items.length >= 1 && mine.items.every((d: { barangay: string }) => d.barangay === 'Tawad'));
    const out = await call('GET', '/staff/duplicates?barangay=Bacolod', tawad1);
    assert.equal(out.statusCode, 403);
  });

  // ---------------------------------------------------------------- 9. households paging
  it('9. households list: cursor paging with the standard shape; MSWDO sees only Tawad and Bacolod', async () => {
    const all = (await call('GET', '/staff/households', sa)).json();
    assert.equal(all.next_cursor, null);
    assert.ok(all.total >= 3);
    const p1 = (await call('GET', '/staff/households?limit=1', sa)).json();
    assert.equal(p1.items[0].id, all.items[0].id);
    assert.ok(p1.next_cursor);
    const p2 = (await call('GET', `/staff/households?limit=1&cursor=${p1.next_cursor}`, sa)).json();
    assert.equal(p2.items[0].id, all.items[1].id);
    const m = (await call('GET', '/staff/households', mswdo2)).json();
    assert.ok(m.items.length >= 2);
    assert.ok(m.items.every((h: { barangay: string }) => ['Tawad', 'Bacolod'].includes(h.barangay)));
  });

  // ---------------------------------------------------------------- 10. staff household writes
  it('10. staff create/edit households and add/edit/link/unlink/remove members, with the citizen-side rules', async () => {
    const created = await call('POST', '/staff/households', sa, {
      head: 'MM-RES-2024-9103',
      family_name: 'Ramos',
      household: { housingType: 'Concrete', number_of_rooms: 2 },
    });
    assert.equal(created.statusCode, 201, created.body);
    const h = created.json();
    assert.equal(h.barangay, 'Tawad');
    assert.equal(h.info.housing_type, 'Concrete');
    assert.equal(h.info.number_of_rooms, 2);
    assert.equal((await call('POST', '/staff/households', sa, { head: 'MM-RES-2024-9103' })).json().error.code, 'HOUSEHOLD_EXISTS');
    assert.equal((await call('POST', '/staff/households', sa, { head: 'MM-RES-2024-9102' })).json().error.code, 'ALREADY_LINKED');
    // View-only staff (MSWDO) and out-of-scope staff cannot write.
    assert.equal((await call('PATCH', `/staff/households/${h.id}`, mswdo2, { household: { number_of_rooms: 4 } })).statusCode, 403);
    const edited = await call('PATCH', `/staff/households/${h.id}`, sa, {
      household: { number_of_rooms: 4, water_source: 'Deep Well' },
      expected_version: h.version,
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().info.number_of_rooms, 4);
    assert.ok(edited.json().version > h.version);
    const stale = await call('PATCH', `/staff/households/${h.id}`, sa, { household: { number_of_rooms: 5 }, expected_version: h.version });
    assert.equal(stale.statusCode, 409);
    // Members.
    const linked = await call('POST', `/staff/households/${h.id}/members`, sa, {
      relationship_to_head: 'Sibling',
      linked_account_id: 'MM-RES-2024-9103-DUP',
      expected_version: edited.json().version,
    });
    assert.equal(linked.statusCode, 201, linked.body);
    const member = linked.json().families[0].members.find((x: { linked_account_id: string | null }) => x.linked_account_id !== null);
    assert.equal(member.full_name, 'Jocelyn Ramos');
    assert.equal(member.birthdate, '1995-07-21');
    assert.equal(
      (
        await call('POST', `/staff/households/${h.id}/members`, sa, {
          relationship_to_head: 'Spouse',
          linked_account_id: 'MM-RES-2024-9102',
        })
      ).json().error.code,
      'ALREADY_LINKED',
    );
    assert.equal(
      (
        await call('POST', `/staff/households/${h.id}/members`, sa, {
          relationship_to_head: 'Spouse',
          linked_account_id: 'MM-RES-2024-9103',
        })
      ).json().error.code,
      'HEAD_CANNOT_BE_MEMBER',
    );
    assert.equal(
      (await call('POST', `/staff/households/${h.id}/members`, sa, { relationship_to_head: 'Head', full_name: 'X' })).statusCode,
      400,
    );
    assert.equal((await call('POST', `/staff/households/${h.id}/members`, sa, { relationship_to_head: 'Son' })).statusCode, 400);
    const kid = await call('POST', `/staff/households/${h.id}/members`, sa, {
      relationship_to_head: 'Daughter',
      full_name: 'Bea Ramos',
      birthdate: '2015-01-01',
    });
    assert.equal(kid.statusCode, 201);
    assert.equal(
      (
        await call('POST', `/staff/households/${h.id}/members`, sa, {
          relationship_to_head: 'Daughter',
          full_name: 'bea  ramos',
          birthdate: '2015-01-01',
        })
      ).json().error.code,
      'MEMBER_EXISTS',
    );
    assert.equal(
      (
        await call('POST', `/staff/households/${h.id}/members`, sa, {
          relationship_to_head: 'Son',
          full_name: 'Future',
          birthdate: '2999-01-01',
        })
      ).json().error.code,
      'INVALID_BIRTHDATE',
    );
    const unlink = await call('PATCH', `/staff/households/${h.id}/members/${member.id}`, sa, {
      linked_account_id: null,
      occupation: 'Vendor',
      expected_version: member.version,
    });
    assert.equal(unlink.statusCode, 200, unlink.body);
    const after = unlink.json().families[0].members.find((x: { id: string }) => x.id === member.id);
    assert.equal(after.linked_account_id, null);
    assert.equal(after.occupation, 'Vendor');
    assert.equal(
      (await call('PATCH', `/staff/households/${h.id}/members/${member.id}`, sa, { occupation: 'X', expected_version: member.version }))
        .statusCode,
      409,
    );
    const relink = await call('PATCH', `/staff/households/${h.id}/members/${member.id}`, sa, { linked_account_id: 'MM-RES-2024-9103-DUP' });
    assert.equal(relink.statusCode, 200, relink.body);
    const removed = await call('DELETE', `/staff/households/${h.id}/members/${member.id}`, sa);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(
      removed.json().families[0].members.some((x: { id: string }) => x.id === member.id),
      false,
    );
    assert.equal((await call('DELETE', `/staff/households/${h.id}/members/${member.id}`, sa)).statusCode, 404);
    // Audited, and in the head's profile history.
    const actions = (await app.deps.store.repo(C.auditLog).all({ entity: 'household', entity_id: h.id })).map((a) => a.action).sort();
    assert.deepEqual(
      [...new Set(actions)],
      ['household.create', 'household.member_add', 'household.member_remove', 'household.member_update', 'household.update'],
    );
    const detail = (await call('GET', '/staff/residents/MM-RES-2024-9103', sa)).json();
    assert.ok(detail.history.some((e: { field: string }) => e.field === 'family_member.added'));
    assert.equal(detail.householdId, h.id);
  });

  // ---------------------------------------------------------------- 11. request more info
  it('11. request more info: Rejected label + info_request, resident notified, answers → Resubmitted; audited', async () => {
    const ben = await register('Ben', 'Tolentino', '09171239002', 'Tawad');
    const benId = (await call('GET', '/auth/me', ben)).json().user.id as string;
    const { submission, id_scan_file_id } = await submit(ben);
    const asked = await call('POST', `/staff/verification/${submission}/decision`, tawad1, {
      decision: 'request_info',
      reason: 'The address could not be confirmed.',
      message: 'Please add your Sitio / Purok and a landmark.',
    });
    assert.equal(asked.statusCode, 200, asked.body);
    assert.equal(asked.json().submission.status, 'Rejected');
    assert.equal(asked.json().submission.info_request.message, 'Please add your Sitio / Purok and a landmark.');
    assert.equal(asked.json().resident.queue, 'Rejected');
    const askedRow = (await call('GET', `/staff/residents/${asked.json().resident.id}`, sa)).json();
    assert.equal(askedRow.latest_verification_status, 'Rejected');
    assert.equal(askedRow.info_requested, true);
    await app.deps.background.drain();
    const notes = await app.deps.store.repo(C.notifications).all({ user_id: benId });
    assert.ok(notes.some((n) => n.kind === 'verification.info_requested'));
    const v = (await call('GET', '/citizen/verification', ben)).json();
    assert.equal(v.can_respond, true);
    assert.equal(v.info_request.reason, 'The address could not be confirmed.');
    assert.equal(v.rejection.fixes, 'Please add your Sitio / Purok and a landmark.');
    const answered = await call('POST', '/citizen/verification/respond', ben, { message: 'Purok 4, near the chapel.' });
    assert.equal(answered.statusCode, 201, answered.body);
    assert.equal(answered.json().status, 'Resubmitted');
    assert.equal(answered.json().can_respond, false);
    assert.equal(answered.json().current.response.message, 'Purok 4, near the chapel.');
    assert.equal(answered.json().current.id_scan_file_id, id_scan_file_id, 'photos carried over');
    const queue = (await call('GET', '/staff/verification-queue', tawad1)).json();
    assert.ok(queue.items.some((r: { id: string; status: string }) => r.id === answered.json().current.id && r.status === 'Resubmitted'));
    // E2E 10 Dec 2026 (the review page read "Attempt 1 · Rejected"): the history keeps the info request as status Rejected
    // (no new status label) with `info_request` set, which is what tells it apart from a rejection.
    const review = (await call('GET', `/staff/verification/${answered.json().current.id}`, tawad1)).json();
    const first = review.history.find((h: { attempt: number }) => h.attempt === 1);
    assert.equal(first.status, 'Rejected');
    assert.equal(first.info_request.reason, 'The address could not be confirmed.');
    assert.equal(review.history.find((h: { attempt: number }) => h.attempt === 2).response.message, 'Purok 4, near the chapel.');
    assert.equal((await call('POST', '/citizen/verification/respond', ben, { message: 'again' })).json().error.code, 'NO_INFO_REQUEST');
    assert.equal((await call('POST', '/citizen/verification/respond', perlita, { message: 'x' })).statusCode, 409);
    const audit = await app.deps.store.repo(C.auditLog).all({ entity: 'verification_submission', entity_id: submission });
    assert.ok(audit.some((a) => a.action === 'verification.request_info'));
    // A View-only staff user cannot ask.
    assert.equal(
      (
        await call('POST', `/staff/verification/${answered.json().current.id}/decision`, mswdo2, {
          decision: 'request_info',
          reason: 'abc',
          message: 'abc',
        })
      ).statusCode,
      403,
    );
  });

  // ---------------------------------------------------------------- 12/13. detail + save reply
  it('12. resident detail has latest_verification_id (null if none); 13. the staff save reply carries the history', async () => {
    const d = (await call('GET', '/staff/residents/MM-RES-2024-9102', sa)).json();
    const subs = await app.deps.store.repo(C.verificationSubmissions).all({ account_id: d.id });
    assert.equal(d.latest_verification_id, subs.sort((a, b) => b.attempt - a.attempt)[0]!.id);
    await register('Cora', 'Nolasco', '09171239003', 'Tawad');
    const cora = (await call('GET', '/staff/residents?q=nolasco', sa)).json().items[0];
    assert.equal((await call('GET', `/staff/residents/${cora.id}`, sa)).json().latest_verification_id, null);
    const saved = await call('PATCH', `/staff/residents/${d.id}`, sa, { occupation: 'Carpenter', expected_version: d.version });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().occupation, 'Carpenter');
    assert.ok(saved.json().history.some((e: { field: string; new: unknown }) => e.field === 'occupation' && e.new === 'Carpenter'));
    const again = (await call('GET', `/staff/residents/${d.id}`, sa)).json();
    assert.deepEqual(saved.json().history, again.history);
  });

  // ---------------------------------------------------------------- 14. demo residents
  it('14. demo residents for portal E2E in Tawad and Bacolod (verified, pending, duplicate pair, household)', async () => {
    for (const brgy of ['Tawad', 'Bacolod']) {
      const rows = (await call('GET', `/staff/residents?barangay=${brgy}&limit=200`, sa)).json().items as Array<{
        status: string;
        queue: string;
        residentNo: string;
      }>;
      assert.ok(
        rows.some((r) => r.status === 'Verified'),
        `${brgy} verified`,
      );
      assert.ok(
        rows.some((r) => r.queue === 'Pending Review'),
        `${brgy} pending`,
      );
      const dups = (await call('GET', `/staff/duplicates?barangay=${brgy}`, sa)).json();
      assert.ok(dups.total >= 1, `${brgy} duplicate pair`);
      const hh = (await call('GET', `/staff/households?barangay=${brgy}`, sa)).json();
      assert.ok(
        hh.items.some((x: { members: number }) => x.members >= 3),
        `${brgy} household`,
      );
    }
    const villanueva = (await call('GET', '/staff/households/MM-RES-2024-9101', mswdo2)).json();
    assert.ok(villanueva.families[0].members.some((m: { linked_account_id: string | null }) => m.linked_account_id !== null));
    assert.ok(
      (await call('GET', '/staff/verification-queue', tawad1))
        .json()
        .items.some((r: { resident_no: string }) => r.resident_no === 'MM-RES-2024-9102'),
    );
    const emails = (await app.deps.store.repo(C.users).all({ kind: 'citizen' })).map((u) => u.email ?? '');
    assert.ok(
      emails.every((e) => e.endsWith('@example.com')),
      'synthetic emails only',
    );
  });

  // ---------------------------------------------------------------- 7. sweep (last: moves the clock)
  it('7. the session sweep prunes revocations and refresh tokens that can no longer matter (dev clock + dev trigger + daily job)', async () => {
    const s = (await call('POST', '/auth/sign-in', {}, { method: 'password', identifier: NICANOR, password: 'demo' })).json();
    const rotated = (await call('POST', '/auth/refresh', {}, { refresh_token: s.refresh_token })).json();
    assert.ok(rotated.refresh_token);
    assert.equal((await call('POST', '/auth/sign-out', bearer(rotated.token))).json().signed_out, 'session');
    const revocations = () => app.deps.store.repo(C.authRevocations).count();
    const tokens = () => app.deps.store.repo(C.mockRefreshTokens).count();
    const r0 = await revocations();
    const t0 = await tokens();
    assert.ok(r0 >= 1 && t0 >= 2);
    const now = await call('POST', '/dev/jobs/auth-sessions-sweep', {});
    assert.equal(now.statusCode, 200, now.body);
    assert.equal(now.json().revocations_pruned, 0, 'fresh revocations still matter');
    // Past the access-token lifetime the revocation can go (every token of the session has expired) ...
    clock.advance(2 * DAY);
    const mid = (await call('POST', '/dev/jobs/auth-sessions-sweep', {})).json();
    assert.ok(mid.revocations_pruned >= 1, JSON.stringify(mid));
    assert.equal(await app.deps.store.repo(C.authRevocations).get(s.session_id), null);
    assert.equal((await call('GET', '/auth/me', bearer(rotated.token))).statusCode, 401, 'the old access token stays dead (expired)');
    // ... but spent/revoked refresh tokens are kept for 7 days, so a replay is still recognised.
    assert.equal((await call('POST', '/auth/refresh', {}, { refresh_token: s.refresh_token })).json().error.code, 'REFRESH_REVOKED');
    clock.advance(40 * DAY);
    const later = (await call('POST', '/dev/jobs/auth-sessions-sweep', {})).json();
    assert.ok(later.refresh_tokens_pruned >= 2, JSON.stringify(later));
    assert.equal((await app.deps.store.repo(C.mockRefreshTokens).all({ session_id: s.session_id })).length, 0);
    // The daily job runs it too and records the run.
    await app.deps.store.run(async (tx) => {
      await tx.repo(C.authRevocations).insert({
        id: 'jti:sweep-test',
        auth_uid: null,
        reason: 'sign_out',
        expires_at: new Date(clock.now().getTime() - DAY).toISOString(),
      });
    });
    clock.advance(DAY + 60_000);
    await app.deps.background.drain();
    clock.advance(DAY);
    await app.deps.background.drain();
    assert.equal(await app.deps.store.repo(C.authRevocations).get('jti:sweep-test'), null);
    const setting = await app.deps.store.repo(C.systemSettings).findOne({ key: 'auth_sessions_sweep' });
    assert.ok(setting);
  });
});

describe('v1.1.1 nested camelCase → snake_case (plugins/input-keys.ts)', () => {
  const schema = z.object({
    family_name: z.string().optional(),
    personal: z.object({ first_name: z.string().optional(), is_pwd: z.boolean().optional() }).optional(),
    keepCamel: z.string().optional(),
  });
  it('renames nested keys the schema declares in snake_case; snake_case wins; camelCase-on-purpose keys stay', () => {
    assert.deepEqual(normalizeInputKeysDeep({ familyName: 'A', personal: { firstName: 'B', isPWD: true }, keepCamel: 'x' }, schema), {
      family_name: 'A',
      personal: { first_name: 'B', is_pwd: true },
      keepCamel: 'x',
    });
    const both = normalizeInputKeysDeep({ personal: { firstName: 'camel', first_name: 'snake' } }, schema) as {
      personal: Record<string, unknown>;
    };
    assert.equal(schema.parse(both).personal?.first_name, 'snake');
    const reversed = normalizeInputKeysDeep({ personal: { first_name: 'snake', firstName: 'camel' } }, schema);
    assert.equal(schema.parse(reversed).personal?.first_name, 'snake');
    assert.deepEqual(normalizeInputKeysDeep(null, schema), null);
    assert.deepEqual(normalizeInputKeysDeep({ personal: null }, schema), { personal: null });
  });
});
