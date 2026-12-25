import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { readinessFixture } from './readiness-fixtures.ts';
import { actions } from '../src/modules/centre-readiness/basis.ts';
import { PERLITA } from './helpers.ts';
import { CONTRACT, Outcome, Options } from '../src/modules/normal-arrival/schemas.ts';
import { CONTRACT as CHECKOUT, Options as CheckoutOptions, Outcome as CheckoutOutcome } from '../src/modules/normal-checkout/schemas.ts';
/** `subjectFamily`: a family without an app sign-in (an imported one) to check in, instead of the signed-in resident's own. */
export async function normalArrivalFixture(
  app: FastifyInstance,
  twoRooms = false,
  subjectEmail = PERLITA,
  subjectPassword = 'demo',
  subjectFamily?: string,
) {
  const f = await readinessFixture(app);
  let room2: string | undefined;
  if (twoRooms) {
    room2 = randomUUID();
    const inventory = {
      ...f.inventory,
      rooms: [...f.inventory.rooms, { ...f.inventory.rooms[0]!, id: room2, name: 'SYNTHETIC second room' }],
    };
    let r = await f.call('POST', f.configPath + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 3,
      profile_revision: 1,
      inventory,
    });
    assert.equal(r.statusCode, 200, r.body);
    r = await f.call('POST', f.configPath + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 4,
      profile_revision: 1,
      fields: f.fields,
    });
    assert.equal(r.statusCode, 200, r.body);
    f.material.evidence = [{ id: r.json().resource_id, version: 1 }];
    f.material.rooms.push({ ...f.material.rooms[0]!, room_id: room2 });
  }
  await f.save();
  await f.submit();
  await f.decide();
  async function login(identifier: string, password = 'demo') {
    const r = await f.call('POST', '/auth/sign-in', {}, { method: 'password', identifier, password });
    assert.equal(r.statusCode, 200, r.body);
    return { authorization: 'Bearer ' + r.json().token };
  }
  const citizen = await login(subjectEmail, subjectPassword),
    household = await f.call('GET', '/citizen/household', citizen);
  assert.equal(household.statusCode, 200, household.body);
  const familyId = subjectFamily ?? (household.json().family.familyId as string);
  let r = await f.call('GET', '/staff/families/' + familyId + '/vulnerability', f.sa);
  assert.equal(r.statusCode, 200, r.body);
  const needs = r.json().state;
  r = await f.call('PATCH', '/staff/families/' + familyId + '/vulnerability', f.sa, {
    expected_version: needs.version,
    members: needs.members.map((m: object) => ({
      ...m,
      medical: { status: 'none', help: '' },
      mobility: { status: 'none', help: '' },
      assisted: { status: 'none', help: '' },
    })),
    source: 'SYNTHETIC normal API known needs',
  });
  assert.equal(r.statusCode, 200, r.body);
  async function grantOps(
    list = ['View', 'Register evacuees', 'Manage evacuation', 'View evacuee needs'],
    scope: 'lgu' | string[] = 'lgu',
  ) {
    const out = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope,
      tabs: {
        sakuna: { subs: ['centre-readiness', 'evacuee-monitoring'], items: { 'Centre readiness': actions, 'Evacuee monitoring': list } },
      },
    });
    assert.equal(out.statusCode, 200, out.body);
  }
  await grantOps();
  const profile = await app.deps.store.repo(C.staffProfiles).findOne({ person_id: 'viewer' });
  assert.ok(profile);
  r = await f.call('PUT', '/staff/evacuation-office-access/' + profile.id, f.sa, {
    expected_version: (await app.deps.store.repo(C.evacuationAccess).findOne({ person_id: profile.person_id }))?.version ?? 0,
    office_ids: [f.office.id],
    receiving_centre_ids: [],
  });
  assert.equal(r.statusCode, 200, r.body);
  const operator = await login('viewer@milagros-admin.test'),
    root = '/staff/normal-arrival',
    key = () => ({ contract: CONTRACT, client_uuid: randomUUID(), attempt_id: randomUUID() }),
    registryBody = { ...key(), family_id: familyId, office_id: f.office.id };
  r = await f.call('POST', root + '/registry', operator, registryBody);
  assert.equal(r.statusCode, 200, r.body);
  const registered = Outcome.parse(r.json()),
    aggregateId = registered.original.aggregate_id,
    memberIds = registered.current.display.members.map((m) => m.member_id);
  async function current() {
    const out = await f.call('GET', root + '/aggregates/' + aggregateId, operator);
    assert.equal(out.statusCode, 200, out.body);
    return out.json() as ReturnType<typeof Outcome.parse>['current'];
  }
  async function selected(ids = [memberIds[0]!], centre: string = f.id, room: string = f.inventory.rooms[0]!.id) {
    const out = await f.call('GET', root + '/aggregates/' + aggregateId + '/options?member_ids=' + ids.join(',') + '&limit=20', operator);
    assert.equal(out.statusCode, 200, out.body);
    const value = Options.parse(out.json()),
      chosen = value.items.find((c) => c.centre_id === centre)?.rooms.find((r) => r.room_id === room);
    assert.ok(chosen?.selection, out.body);
    return chosen.selection;
  }
  async function draft(ids = [memberIds[0]!], centre: string = f.id, room: string = f.inventory.rooms[0]!.id) {
    const selection = await selected(ids, centre, room),
      body = {
        ...key(),
        aggregate_id: aggregateId,
        expected_version: selection.aggregate_version,
        draft_id: null,
        expected_draft_version: 0,
        selection,
      };
    const out = await f.call('POST', root + '/drafts', operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return { body, outcome: Outcome.parse(out.json()) };
  }
  async function confirm(d: Awaited<ReturnType<typeof draft>>) {
    const original = d.outcome.original,
      body = {
        ...key(),
        aggregate_id: aggregateId,
        draft_id: original.draft_id!,
        expected_draft_version: original.draft_version,
        selection_hash: original.selection_hash!,
        physical_confirmed: true as const,
        manual_source: 'SYNTHETIC actual staff in-person manual attestation',
      };
    const out = await f.call('POST', root + '/confirmations', operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return { body, outcome: Outcome.parse(out.json()) };
  }
  async function arrivalBody(c: Awaited<ReturnType<typeof confirm>>) {
    const o = c.outcome.original;
    return {
      ...key(),
      aggregate_id: aggregateId,
      expected_version: o.aggregate_version,
      draft_id: o.draft_id!,
      expected_draft_version: o.draft_version,
      confirmation_id: o.confirmation_id!,
      selection_hash: o.selection_hash!,
    };
  }
  async function arrive(ids = [memberIds[0]!], centre: string = f.id, room: string = f.inventory.rooms[0]!.id) {
    const d = await draft(ids, centre, room),
      c = await confirm(d),
      body = await arrivalBody(c),
      out = await f.call('POST', root + '/arrivals', operator, body);
    assert.equal(out.statusCode, 200, out.body);
    return { draft: d, confirmation: c, body, outcome: Outcome.parse(out.json()) };
  }
  /** Checks members out of the one room they are in, by the check-out page's own steps. */
  async function checkOut(ids: string[]) {
    const path = '/staff/normal-checkout',
      once = () => ({ contract: CHECKOUT, client_uuid: randomUUID(), attempt_id: randomUUID() }),
      unknown = { status: 'not_known_or_not_provided' as const, detail: null };
    let out = await f.call(
      'GET',
      path + '/families/' + aggregateId + '/source-options?contract=' + CHECKOUT + '&member_ids=' + ids.join(','),
      operator,
    );
    assert.equal(out.statusCode, 200, out.body);
    const { selection, aggregate_version } = CheckoutOptions.parse(out.json());
    assert.ok(selection, out.body);
    out = await f.call('POST', path + '/drafts', operator, {
      ...once(),
      aggregate_id: aggregateId,
      expected_version: aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection,
      departure: { reported_destination: unknown, follow_up_note: unknown },
    });
    assert.equal(out.statusCode, 200, out.body);
    const saved = CheckoutOutcome.parse(out.json()).original;
    out = await f.call('POST', path + '/confirmations', operator, {
      ...once(),
      aggregate_id: aggregateId,
      draft_id: saved.draft_id,
      expected_draft_version: saved.draft_version,
      selection_hash: saved.selection_hash,
      physical_confirmed: true,
      manual_source: 'SYNTHETIC departure seen by staff',
    });
    assert.equal(out.statusCode, 200, out.body);
    const seen = CheckoutOutcome.parse(out.json()).original;
    out = await f.call('POST', path + '/checkouts', operator, {
      ...once(),
      aggregate_id: aggregateId,
      expected_version: seen.aggregate_version,
      draft_id: seen.draft_id,
      expected_draft_version: seen.draft_version,
      confirmation_id: seen.confirmation_id,
      selection_hash: seen.selection_hash,
    });
    assert.equal(out.statusCode, 200, out.body);
    return CheckoutOutcome.parse(out.json());
  }
  /** Saves one more room in the center's setup, as staff do when a second building is opened. */
  async function addRoom() {
    const cfg = (await app.deps.store.repo(C.centreConfigurations).findOne({ centre_id: f.id }))!,
      room = { ...cfg.inventory.rooms[0]!, id: randomUUID(), name: 'SYNTHETIC added room' };
    const out = await f.call('POST', f.configPath + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cfg.version,
      profile_revision: cfg.profile_revision,
      inventory: { ...cfg.inventory, rooms: [...cfg.inventory.rooms, room] },
    });
    assert.equal(out.statusCode, 200, out.body);
  }
  /** Takes a member off the household, as staff do on the household page. */
  async function removeMember(id: string) {
    const out = await f.call('DELETE', '/staff/households/' + registered.current.aggregate.household_id + '/members/' + id, f.sa);
    assert.equal(out.statusCode, 200, out.body);
  }
  return {
    ...f,
    root,
    room2,
    citizen,
    operator,
    login,
    key,
    familyId,
    aggregateId,
    memberIds,
    registered,
    registryBody,
    grantOps,
    current,
    selected,
    draft,
    confirm,
    arrivalBody,
    arrive,
    checkOut,
    addRoom,
    removeMember,
  };
}
