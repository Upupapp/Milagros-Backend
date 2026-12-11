import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn, NICANOR } from '../helpers.ts';
import { evacuationFixture } from '../evacuation-fixtures.ts';

describe('S06-I independent display and reload reconciliation with unavailable authority', () => {
  let app: FastifyInstance;
  let f: Awaited<ReturnType<typeof evacuationFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp();
    f = await evacuationFixture(app);
  });
  afterEach(() => app.close());
  it('returns canonical minimal family/member and office names under evacuation grants only', async () => {
    const family = await app.deps.store.repo(C.families).require(f.identity.family_id);
    const head = await app.deps.store.repo(C.individuals).require(family.head_individual_id);
    const result = await f.call('GET', `/staff/evacuation-family-identities/${family.id}?office_id=${f.office.id}`, f.sa);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(
      result.json().display.members[0].name,
      [head.first_name, head.middle_name, head.last_name, head.suffix].filter(Boolean).join(' '),
    );
    assert.deepEqual(
      result.json().display.members.map((m: { member_id: string }) => m.member_id),
      result.json().member_ids,
    );
    assert.equal(result.body.includes('birthdate'), false);
    assert.equal(result.body.includes('owner_user_id'), false);
    const bundle = await f.call('GET', f.path, f.sa);
    assert.deepEqual(bundle.json().display, result.json().display);
    assert.deepEqual(bundle.json().office, { id: f.office.id, name: f.office.name });
    assert.equal(bundle.json().dependencies.admission, 'unavailable');
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal((await f.call('GET', '/staff/evacuation-offices', viewer)).statusCode, 403);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View', 'Register evacuees'] } } },
    });
    assert.deepEqual((await f.call('GET', '/staff/evacuation-offices', viewer)).json().items, []);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
      expected_version: 0,
      office_ids: [f.office.id],
      receiving_centre_ids: [],
    });
    const offices = await f.call('GET', '/staff/evacuation-offices?limit=1', viewer);
    assert.deepEqual(offices.json().items, [{ id: f.office.id, name: f.office.name }]);
    assert.equal(
      (await f.call('GET', `/staff/evacuation-family-identities/${family.id}?office_id=${f.office.id}`, viewer)).statusCode,
      200,
    );
    const picker = await f.call('GET', `/staff/evacuation-family-identities?office_id=${f.office.id}&limit=1`, viewer);
    assert.equal(picker.statusCode, 200, picker.body);
    assert.equal(picker.json().items.length, 1);
    assert.equal(picker.json().items[0].admission_authorized, false);
    assert.equal((await f.call('GET', `/staff/evacuation-family-identities?office_id=${randomUUID()}`, viewer)).statusCode, 403);
    const changed = await app.deps.store.repo(C.individuals).update(head.id, { first_name: 'Synthetic revised' });
    const fresh = await f.call('GET', f.path, viewer);
    assert.ok(fresh.json().display.members[0].name.startsWith(changed.first_name));
    assert.equal(fresh.json().private_needs, null);
  });
  it('owner decision 10 Dec 2026: a family with no resident app sign-in is listed and can be registered; a blocked one is left out', async () => {
    const picker = async () => {
      const items: Array<{ family_id: string; app_sign_in: boolean; identity: string }> = [];
      let unavailable = 0;
      let cursor: string | null = null;
      do {
        const r = await f.call(
          'GET',
          `/staff/evacuation-family-identities?office_id=${f.office.id}&limit=50${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`,
          f.sa,
        );
        assert.equal(r.statusCode, 200, r.body);
        items.push(...r.json().items);
        unavailable += r.json().unavailable;
        assert.equal(r.body.includes('owner_user_id'), false);
        cursor = r.json().next_cursor;
      } while (cursor);
      return { items, ids: items.map((i) => i.family_id), unavailable };
    };
    const other = bearer(await signIn(app, NICANOR));
    assert.equal((await f.call('GET', '/citizen/household', other)).statusCode, 200);
    const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email: NICANOR }))!;
    const family = (await app.deps.store.repo(C.families).findOne({ owner_account_id: account.id }))!;
    const before = await picker();
    assert.ok(before.ids.includes(family.id) && before.ids.includes(f.identity.family_id));
    assert.equal(before.items.find((i) => i.family_id === family.id)!.app_sign_in, true);
    // Added by staff at a desk, or imported: a resident account with no sign-in. Still in the household records.
    await app.deps.store.repo(C.residentAccounts).update(account.id, { user_id: null });
    const walkIn = await picker();
    const listed = walkIn.items.find((i) => i.family_id === family.id);
    assert.ok(listed, 'a family with no app sign-in stays in the picker');
    assert.equal(listed.app_sign_in, false);
    assert.equal(listed.identity, 'manual_confirmation_required');
    assert.equal(walkIn.unavailable, before.unavailable);
    const one = await f.call('GET', `/staff/evacuation-family-identities/${family.id}?office_id=${f.office.id}`, f.sa);
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(one.json().app_sign_in, false);
    const registered = await f.call('POST', '/staff/evacuation-families', f.sa, {
      client_uuid: randomUUID(),
      family_id: family.id,
      office_id: f.office.id,
    });
    assert.equal(registered.statusCode, 200, registered.body);
    assert.equal(registered.json().snapshot.owner_user_id, null);
    // A blocked account is still refused: left out of the picker and counted.
    await app.deps.store.repo(C.residentAccounts).update(account.id, { blocked: true });
    const blocked = await picker();
    assert.equal(blocked.ids.includes(family.id), false);
    assert.equal(blocked.unavailable, before.unavailable + 1);
    const refused = await f.call('GET', `/staff/evacuation-family-identities/${family.id}?office_id=${f.office.id}`, f.sa);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error.code, 'EVAC_ACCOUNT_BLOCKED');
  });
  it('E2E 11 Dec 2026: q finds a family by family, head or member name, ignoring case and accents, within a read budget per request', async () => {
    const search = (q: string, limit = 50, cursor?: string | null) =>
      f.call(
        'GET',
        `/staff/evacuation-family-identities?office_id=${f.office.id}&limit=${limit}&q=${encodeURIComponent(q)}` +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        f.sa,
      );
    /** Every match, following next_cursor; the size of each page. */
    const walk = async (q: string, limit = 50) => {
      const ids: string[] = [];
      const pages: number[] = [];
      let cursor: string | null = null;
      do {
        const r = await search(q, limit, cursor);
        assert.equal(r.statusCode, 200, r.body);
        assert.ok(r.json().items.length <= limit);
        pages.push(r.json().items.length);
        ids.push(...r.json().items.map((i: { family_id: string }) => i.family_id));
        cursor = r.json().next_cursor;
      } while (cursor);
      return { ids, pages };
    };
    const store = app.deps.store;
    const own = await store.repo(C.families).require(f.identity.family_id);
    const head = await store.repo(C.individuals).require(own.head_individual_id);
    await store.repo(C.individuals).update(head.id, { first_name: 'Zoë' });
    const member = (await store.repo(C.familyMembers).find({ where: { family_id: own.id } }))[0]!;
    assert.ok(member, 'the demo family has a member');
    await store.repo(C.familyMembers).update(member.id, { full_name: 'Synthetic Peñaranda' });
    const other = bearer(await signIn(app, NICANOR));
    assert.equal((await f.call('GET', '/citizen/household', other)).statusCode, 200);
    const account = (await store.repo(C.residentAccounts).findOne({ email: NICANOR }))!;
    const second = (await store.repo(C.families).findOne({ owner_account_id: account.id }))!;
    await store.repo(C.families).update(second.id, { family_name: 'Synthetic Zamora' });

    assert.deepEqual((await walk('ZOE')).ids, [own.id], "the head's name, without the accent and in capitals");
    assert.deepEqual((await walk(`${head.last_name}, zoë`)).ids, [own.id], 'the head as "Last, First"');
    assert.deepEqual((await walk('penaranda')).ids, [own.id], "a member's name");
    assert.deepEqual((await walk('zamora')).ids, [second.id], 'the family name');
    assert.deepEqual((await walk('no such synthetic name')).ids, []);
    const short = await search('z');
    assert.equal(short.statusCode, 400);
    assert.equal(short.json().error.code, 'VALIDATION_FAILED');
    const blank = await search('  ');
    assert.equal(blank.statusCode, 200, 'an empty search is the plain picker');
    assert.ok(blank.json().items.length >= 2);

    // More matches than the page has room for: the next page starts right after the last one returned.
    await store.repo(C.families).update(own.id, { family_name: 'Synthetic Zamora-Cruz' });
    const both = [own.id, second.id].sort();
    const one = await walk('ZAMORA', 1);
    assert.deepEqual(one.ids.sort(), both);
    assert.ok(one.pages.every((n) => n <= 1));

    // The read budget: with 250 more families that do not match, one request reads at most 200 and says where to go on.
    for (let i = 0; i < 250; i++)
      await store.repo(C.families).insert({
        owner_account_id: randomUUID(),
        household_id: randomUUID(),
        barangay: own.barangay,
        barangay_id: own.barangay_id,
        family_name: `Synthetic Filler ${i}`,
        head_individual_id: randomUUID(),
        source: 'test',
      });
    const first = await search('zamora');
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(
      first
        .json()
        .items.map((i: { family_id: string }) => i.family_id)
        .sort(),
      both,
    );
    assert.ok(first.json().next_cursor, 'more families to read');
    const all = await walk('zamora');
    assert.deepEqual(all.ids.sort(), both);
    assert.ok(all.pages.length >= 2 && all.pages.slice(1).every((n) => n === 0), 'later pages read the fillers and find none');
    // Fillers are never resolved as identities: they are not counted as unavailable.
    assert.equal(first.json().unavailable, 0);
  });
  it('recovers staff receipt without retaining private payload and returns immutable version beside current follow-up', async () => {
    const uuid = randomUUID();
    const response = await f.call('POST', f.path + '/assistance', f.sa, {
      client_uuid: uuid,
      expected_version: 1,
      fields: {
        kind: 'Synthetic assistance',
        provider: 'Synthetic provider',
        occurred_at: app.deps.clock.now().toISOString(),
        follow_up: 'Synthetic follow-up',
        citizen_summary: 'Synthetic safe summary',
        private_note: 'Synthetic private note',
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    const saved = response.json();
    const completeUuid = randomUUID();
    const completed = await f.call('POST', `/staff/evacuation-assistance/${saved.id}/complete`, f.sa, {
      client_uuid: completeUuid,
      expected_version: 1,
      source: 'Synthetic completion',
    });
    assert.equal(completed.statusCode, 200, completed.body);
    const before = await app.deps.store.repo(C.evacuationCommands).count();
    const receipt = await f.call('GET', '/staff/evacuation-assistance-commands/' + uuid, f.sa);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.equal(receipt.json().result_id, saved.id);
    assert.equal(receipt.json().result_version, 1);
    assert.deepEqual(Object.keys(receipt.json()).sort(), [
      'aggregate_id',
      'client_uuid',
      'kind',
      'result_id',
      'result_version',
      'server_time',
    ]);
    assert.equal((await f.call('GET', '/staff/evacuation-assistance-commands/' + completeUuid, f.sa)).json().result_version, 2);
    assert.equal((await f.call('GET', f.path + '/assistance', f.sa)).json().items[0].version, 2);
    assert.equal(await app.deps.store.repo(C.evacuationCommands).count(), before);
    const other = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['evacuee-monitoring'], items: { 'Evacuee monitoring': ['View', 'Record evacuee assistance'] } } },
    });
    assert.equal((await f.call('GET', '/staff/evacuation-assistance-commands/' + uuid, other)).statusCode, 404);
    assert.equal((await f.call('GET', '/staff/evacuation-assistance-commands/' + randomUUID(), f.sa)).statusCode, 404);
    // Even an owned receipt cannot bypass current and historical placement scope.
    const row = await app.deps.store.repo(C.evacuationFamilies).require(f.id);
    await app.deps.store.repo(C.evacuationFamilies).update(row.id, {
      state: {
        stays: [{ member_id: f.identity.member_ids[0]!, family_id: f.identity.family_id, state: 'present', placement: f.place(f.a) }],
        transfers: [],
      },
    });
    assert.equal((await f.call('GET', '/staff/evacuation-assistance-commands/' + uuid, f.sa)).statusCode, 503);
  });
  it('persists each preparatory draft purpose with null placement without physical effects or confirmation', async () => {
    for (const purpose of ['arrival', 'departure', 'receipt'] as const) {
      const fields = {
        purpose,
        member_ids: f.identity.member_ids,
        placement: null,
        transfer_id: null,
        destination: 'Synthetic preparation only',
        follow_up: 'Synthetic preparation',
      };
      const body = { client_uuid: randomUUID(), expected_version: 1, fields };
      const created = await f.call('POST', f.path + '/drafts', f.sa, body);
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.json().confirmation, null);
      assert.equal(created.json().placement, null);
      assert.deepEqual((await f.call('POST', f.path + '/drafts', f.sa, body)).json(), created.json());
      const read = await f.call('GET', '/staff/evacuation-drafts/' + created.json().id, f.sa);
      assert.equal(read.statusCode, 200, read.body);
      const edited = await f.call('PUT', '/staff/evacuation-drafts/' + created.json().id, f.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        fields: { ...fields, follow_up: 'Synthetic edited preparation' },
      });
      assert.equal(edited.statusCode, 200, edited.body);
      assert.equal(edited.json().selection_revision, 2);
      assert.equal(edited.json().confirmation, null);
    }
    assert.equal((await f.current()).version, 1);
    assert.deepEqual((await f.current()).state, { stays: [], transfers: [] });
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
    assert.equal(await app.deps.store.repo(C.evacuationDrafts).count(), 3);
    assert.equal(app.deps.evacuationAuthority.kind, 'unavailable');
  });
  it('paginates own persisted requests and UUID receipts without exposing another family or staff fields', async () => {
    const uuids = [randomUUID(), randomUUID(), randomUUID()];
    const ids = [];
    for (const client_uuid of uuids) {
      const r = await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
        client_uuid,
        request: 'Synthetic request',
      });
      assert.equal(r.statusCode, 200, r.body);
      ids.push(r.json().id);
    }
    const page = await f.call('GET', '/citizen/own-evacuation/assistance-requests?limit=2', f.citizen);
    assert.equal(page.statusCode, 200, page.body);
    assert.equal(page.json().items.length, 2);
    assert.ok(page.json().next_cursor);
    const next = await f.call(
      'GET',
      '/citizen/own-evacuation/assistance-requests?limit=2&cursor=' + encodeURIComponent(page.json().next_cursor),
      f.citizen,
    );
    assert.deepEqual([...page.json().items, ...next.json().items].map((r: { id: string }) => r.id).sort(), ids.sort());
    assert.deepEqual(Object.keys(page.json().items[0]).sort(), ['created_at', 'id', 'request', 'state', 'version']);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/assistance-requests?cursor=bad', f.citizen)).statusCode, 400);
    const receipt = await f.call('GET', '/citizen/own-evacuation/assistance-commands/' + uuids[0], f.citizen);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.equal(receipt.json().kind, 'assistance_request');
    assert.equal(
      (
        await f.call('POST', '/citizen/own-evacuation/assistance-requests', f.citizen, {
          client_uuid: randomUUID(),
          request: 'Synthetic fourth',
        })
      ).statusCode,
      429,
    );
    const other = bearer(await signIn(app, NICANOR));
    await f.call('GET', '/citizen/household', other);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/assistance-commands/' + uuids[0], other)).statusCode, 404);
    assert.deepEqual((await f.call('GET', '/citizen/own-evacuation/assistance-requests', other)).json().items, []);
    const account = await app.deps.store
      .repo(C.residentAccounts)
      .require((await app.deps.store.repo(C.families).require(f.identity.family_id)).owner_account_id);
    await app.deps.store.repo(C.residentAccounts).update(account.id, { blocked: true });
    assert.equal((await f.call('GET', '/citizen/own-evacuation/assistance-commands/' + uuids[0], f.citizen)).statusCode, 403);
    assert.equal((await f.call('GET', '/citizen/own-evacuation/assistance-requests', f.citizen)).statusCode, 403);
  });
});
