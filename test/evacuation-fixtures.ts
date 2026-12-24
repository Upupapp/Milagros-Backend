import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C, type EvacuationRow } from '../src/data/collections.ts';
import { AppError } from '../src/lib/errors.ts';
import type { Clock } from '../src/ports/clock.ts';
import { defineCollection, type Row, type RowData } from '../src/ports/repository.ts';
import type { EvacuationAuthority } from '../src/ports/evacuation-authority.ts';
import { assertInScope, loadPerson } from '../src/modules/access/service.ts';
import { canonicalFamily } from '../src/modules/evacuees/identity.ts';
import { bearer, PERLITA, signIn } from './helpers.ts';
import { caller } from './request-helpers.ts';

interface TestCentre extends Row {
  office_id: string;
  barangay_id: string;
  room_id: string;
  capacity: number;
  present: number;
  reserved: number;
  accessible: boolean;
  expires_at: string;
}
export const syntheticCentres = defineCollection<TestCentre>('test_only_evacuation_centres');
/** Test fixture only; intentionally outside src/. Cannot be enabled in non-test createDeps. */
export class SyntheticEvacuationAuthority implements EvacuationAuthority {
  readonly kind = 'test_only' as const;
  failAfterWrite = false;
  constructor(private clock: Clock) {}
  async assertScope(tx: Parameters<EvacuationAuthority['assertScope']>[0], input: Parameters<EvacuationAuthority['assertScope']>[1]) {
    if (!input.placements.length) return;
    const actual = await tx.repo(C.staffProfiles).findOne({ user_id: input.actor_user_id });
    const profile = await tx.repo(C.staffProfiles).findOne({ person_id: input.acting_person_id });
    if (!actual || !profile || (actual.person_id !== profile.person_id && !actual.super_admin))
      throw new AppError(403, 'TEST_CENTRE_SCOPE', 'Current acting authority required');
    const person = await loadPerson(tx, profile);
    const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: person.id });
    for (const id of new Set(input.placements.map((p) => p.centre_id))) {
      const centre = await tx.repo(syntheticCentres).require(id);
      const bar = await tx.repo(C.barangays).require(centre.barangay_id);
      assertInScope(person, 'sakuna', bar.name);
      if (!person.superAdmin && !acl?.office_ids.includes(centre.office_id))
        throw new AppError(403, 'TEST_CENTRE_SCOPE', 'Current historical centre office authority required');
    }
  }
  async apply(tx: Parameters<EvacuationAuthority['apply']>[0], input: Parameters<EvacuationAuthority['apply']>[1]) {
    const profile = await tx.repo(C.staffProfiles).findOne({ user_id: input.actor_user_id });
    if (!profile || profile.person_id !== input.acting_person_id)
      throw new AppError(403, 'TEST_ACTUAL_ACTOR', 'Test authority requires actual actor');
    const person = await loadPerson(tx, profile);
    const acl = await tx.repo(C.evacuationAccess).findOne({ person_id: person.id });
    const needs = await tx.repo(C.vulnerability).findOne({ family_id: input.family_id });
    if ((needs?.dependency_revision ?? 0) !== input.needs_revision) throw new AppError(409, 'TEST_NEEDS_STALE', 'Current needs required');
    const requiresAccessible = needs?.members.some((m) => m.mobility.status === 'required') ?? false;
    for (const id of new Set(input.destinations.map((d) => d.centre_id))) {
      const centre = await tx.repo(syntheticCentres).require(id);
      const bar = await tx.repo(C.barangays).require(centre.barangay_id);
      assertInScope(person, 'sakuna', bar.name);
      if (!person.superAdmin && !acl?.office_ids.includes(centre.office_id))
        throw new AppError(403, 'TEST_CENTRE_SCOPE', 'Test centre office not assigned');
      if (input.centre_versions[id] !== centre.version)
        throw new AppError(409, 'TEST_CENTRE_VERSION', 'Current synthetic centre version required');
      const deltas = input.deltas.filter((d) => d.placement.centre_id === id);
      if (input.destinations.some((d) => d.centre_id === id && d.room_id !== centre.room_id))
        throw new AppError(409, 'TEST_ROOM', 'Unknown synthetic room');
      const positive = deltas.some((d) => d.present > 0 || d.reserved > 0);
      if (positive && (Date.parse(centre.expires_at) <= this.clock.now().getTime() || (requiresAccessible && !centre.accessible)))
        throw new AppError(409, 'TEST_READINESS', 'Synthetic readiness/accessibility unavailable');
      const present = centre.present + deltas.reduce((n, d) => n + d.present, 0);
      const reserved = centre.reserved + deltas.reduce((n, d) => n + d.reserved, 0);
      if (present < 0 || reserved < 0 || (positive && present + reserved > centre.capacity))
        throw new AppError(409, 'TEST_CAPACITY', 'Synthetic counter limit');
      if (deltas.length) await tx.repo(syntheticCentres).update(id, { present, reserved }, centre.version);
    }
    if (this.failAfterWrite) throw new AppError(409, 'TEST_ROLLBACK', 'Synthetic fault after counter writes');
  }
}
/** A stored row's own fields, to insert as another row. */
export function dataOf<T extends Row>(row: T): RowData<T> {
  const data = structuredClone(row) as Record<string, unknown>;
  for (const k of ['id', 'version', 'created_at', 'updated_at']) delete data[k];
  return data as RowData<T>;
}
/**
 * `n` more families registered as evacuees, copied from a registered one and inserted directly, so a test can have
 * hundreds quickly. Each is a whole household record of one person with no app sign-in. Synthetic names only.
 */
export async function copyRegisteredFamilies(
  app: FastifyInstance,
  registrationId: string,
  n: number,
  change: { last_name?: string; barangay?: string; centre?: { centre_id: string; room_id: string } } = {},
) {
  return app.deps.store.run(async (tx) => {
    const source = await tx.repo(C.evacuationFamilies).require(registrationId),
      family = await tx.repo(C.families).require(source.family_id),
      household = await tx.repo(C.households).require(family.household_id),
      head = await tx.repo(C.individuals).require(family.head_individual_id),
      account = await tx.repo(C.residentAccounts).require(family.owner_account_id),
      place = change.barangay ? await tx.repo(C.barangays).findOne({ name: change.barangay }) : null,
      where = place ? { barangay: place.name, barangay_id: place.id } : {},
      last_name = change.last_name ?? 'Synthetic';
    const made: EvacuationRow[] = [];
    for (let i = 0; i < n; i++) {
      const owner = await tx.repo(C.residentAccounts).insert({
        ...dataOf(account),
        ...where,
        last_name,
        user_id: null,
        resident_no: `SYNTHETIC-${randomUUID()}`,
        email: null,
        mobile: null,
      });
      const person = await tx.repo(C.individuals).insert({
        ...dataOf(head),
        ...where,
        last_name,
        account_id: owner.id,
        user_id: null,
        email: null,
        mobile: null,
      });
      const home = await tx.repo(C.households).insert({ ...dataOf(household), ...where, owner_account_id: owner.id });
      const own = await tx.repo(C.families).insert({
        ...dataOf(family),
        ...where,
        owner_account_id: owner.id,
        household_id: home.id,
        head_individual_id: person.id,
        family_name: `${last_name} family`,
      });
      made.push(
        await tx.repo(C.evacuationFamilies).insert({
          family_id: own.id,
          household_id: home.id,
          owner_account_id: owner.id,
          owner_user_id: null,
          barangay_id: own.barangay_id,
          office_id: source.office_id,
          state: {
            stays: change.centre ? [{ member_id: person.id, family_id: own.id, placement: change.centre, state: 'present' }] : [],
            transfers: [],
          },
        }),
      );
    }
    return made;
  });
}
export async function evacuationFixture(app: FastifyInstance, email = PERLITA, password = email === PERLITA ? 'demo' : 'Sample-Pass1') {
  const call = caller(app);
  const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
  const citizen = bearer(await signIn(app, email, password));
  const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email }))!;
  const household = await call('GET', '/citizen/household', citizen);
  assert.equal(household.statusCode, 200, household.body);
  const familyId = household.json().family.familyId as string;
  const identity = await canonicalFamily(app.deps.store, familyId);
  const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!;
  const a = await app.deps.store.repo(syntheticCentres).insert({
    office_id: office.id,
    barangay_id: account.barangay_id,
    room_id: randomUUID(),
    capacity: 10,
    present: 0,
    reserved: 0,
    accessible: true,
    expires_at: new Date(app.deps.clock.now().getTime() + 3600000).toISOString(),
  });
  const b = await app.deps.store.repo(syntheticCentres).insert({
    office_id: office.id,
    barangay_id: account.barangay_id,
    room_id: randomUUID(),
    capacity: 10,
    present: 0,
    reserved: 0,
    accessible: true,
    expires_at: a.expires_at,
  });
  const registryBody = { client_uuid: randomUUID(), family_id: familyId, office_id: office.id };
  const registered = await call('POST', '/staff/evacuation-families', sa, registryBody);
  assert.equal(registered.statusCode, 200, registered.body);
  const id = registered.json().snapshot.id as string;
  const path = '/staff/evacuation-families/' + id;
  const current = async () => {
    const r = await call('GET', path, sa);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().aggregate;
  };
  const versions = async () => Object.fromEntries((await app.deps.store.repo(syntheticCentres).all()).map((c) => [c.id, c.version]));
  const place = (c: typeof a) => ({ centre_id: c.id, room_id: c.room_id });
  async function draft(
    purpose: 'arrival' | 'departure' | 'receipt',
    ids = identity.member_ids,
    placement: ReturnType<typeof place> | null = place(a),
    transferId: string | null = null,
    headers = sa,
  ) {
    const aggregate = await current();
    const fields = {
      purpose,
      member_ids: ids,
      placement,
      transfer_id: transferId,
      destination: 'Synthetic destination',
      follow_up: 'Synthetic follow-up',
    };
    const create = await call('POST', path + '/drafts', headers, {
      client_uuid: randomUUID(),
      expected_version: aggregate.version,
      fields,
    });
    assert.equal(create.statusCode, 200, create.body);
    const d = create.json();
    const confirm = await call('POST', `/staff/evacuation-drafts/${d.id}/confirm`, headers, {
      client_uuid: randomUUID(),
      expected_version: d.version,
      physical_confirmed: true,
      identity: { kind: 'manual', source: 'Synthetic actual-staff in-person test attestation' },
    });
    assert.equal(confirm.statusCode, 200, confirm.body);
    return confirm.json();
  }
  async function arriveAll() {
    const d = await draft('arrival');
    const row = await current();
    const r = await call('POST', path + '/arrive', sa, {
      client_uuid: randomUUID(),
      expected_version: row.version,
      draft_id: d.id,
      centre_versions: await versions(),
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  return {
    call,
    sa,
    citizen,
    identity,
    office,
    a,
    b,
    id,
    path,
    current,
    versions,
    place,
    draft,
    arriveAll,
    registryBody,
    registered: registered.json(),
  };
}
