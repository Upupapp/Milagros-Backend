import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { manilaDate } from '../src/lib/time.ts';
import { physicalFixture } from './relief-physical-fixtures.ts';
import { verifiedCitizen } from './request-helpers.ts';

type Case = (c: { app: FastifyInstance }) => Promise<{ method: string; url: string; payload?: unknown; headers?: Record<string, string> }>;
let n = 0;
/** An operation of a disaster with a list of one family, added by hand; approved, and handed out from, when asked. */
async function setup(app: FastifyInstance, upTo: 'draft' | 'approved' | 'given' = 'draft') {
  const sequence = ++n,
    who = await verifiedCitizen(app, {
      first: 'ReliefList' + sequence,
      last: 'Audit',
      mobile: '0998668' + String(sequence).padStart(4, '0'),
      barangay: 'Matanglad',
    }),
    f = await physicalFixture(app, { email: who.email, stock: '20.000' }),
    family = (await f.okay('GET', '/citizen/relief-intake-context?contract=S07-INTAKE-1', f.citizen)).family.id as string,
    ok = async (path: string, body: unknown, by = f.reviewer) => {
      const r = await f.call('POST', path, by, body);
      assert.ok(r.statusCode < 300, r.body);
      return r.json();
    },
    disaster = await ok(
      '/staff/disasters',
      {
        client_uuid: randomUUID(),
        name: 'Relief list audit ' + sequence,
        hazard: 'typhoon',
        level: 'signal_2',
        state: 'active',
        started_on: manilaDate(app.deps.clock.now()),
      },
      f.sa,
    ),
    cycle = await app.deps.store.repo(C.reliefCycles).require(f.cycle.id);
  await app.deps.store.repo(C.reliefCycles).update(cycle.id, { event_id: disaster.id }, cycle.version);
  const lists = `/staff/relief-cycles/${f.cycle.id}/lists`,
    make = { client_uuid: randomUUID(), program_key: f.svc.key, sources: [] },
    empty = await ok(lists, make),
    add = { family_id: family, reason: 'Isolated by the flood' };
  const path = '/staff/relief-lists/' + empty.list.id;
  let page = await ok(path + '/families', add);
  const row = '/staff/relief-list-families/' + page.families[0].id;
  if (upTo !== 'draft') page = await ok(path + '/approve', { expected_version: page.list.version, families: 1 });
  const counter = await f.okay('GET', row, f.reviewer),
    handOut = { client_uuid: randomUUID(), lot_id: f.lot.id, receiver_member_id: counter.members[0].id };
  if (upTo === 'given') page = await ok(row + '/hand-out', handOut);
  return { ...f, who, lists, make, path, page, row, handOut, add };
}
/** Relief by list (S9): one row in the record of what staff did, for each press. */
export const reliefListAuditCases: Record<string, Case> = {
  'POST /staff/relief-cycles/{id}/lists': async ({ app }) => {
    const f = await setup(app);
    return { method: 'POST', url: f.lists, payload: { ...f.make, client_uuid: randomUUID() }, headers: f.reviewer };
  },
  'POST /staff/relief-lists/{id}/approve': async ({ app }) => {
    const f = await setup(app);
    return {
      method: 'POST',
      url: f.path + '/approve',
      payload: { expected_version: f.page.list.version, families: 1 },
      headers: f.reviewer,
    };
  },
  'POST /staff/relief-lists/{id}/discard': async ({ app }) => {
    const f = await setup(app);
    return { method: 'POST', url: f.path + '/discard', payload: { expected_version: f.page.list.version }, headers: f.reviewer };
  },
  'POST /staff/relief-lists/{id}/families': async ({ app }) => {
    const f = await setup(app, 'given'),
      next = await f.call('POST', f.lists, f.reviewer, { ...f.make, client_uuid: randomUUID() });
    assert.equal(next.statusCode, 201, next.body);
    return { method: 'POST', url: `/staff/relief-lists/${next.json().list.id}/families`, payload: f.add, headers: f.reviewer };
  },
  'POST /staff/relief-lists/{id}/find-by-id-card': async ({ app }) => {
    const f = await setup(app),
      user = (await app.deps.store.repo(C.users).findOne({ email: f.who.email }))!,
      account = (await app.deps.store.repo(C.residentAccounts).findOne({ user_id: user.id }))!,
      card = (await app.deps.store.repo(C.residentIds).findOne({ account_id: account.id }))!;
    app.config.ID_QR_APPROVED = true;
    return {
      method: 'POST',
      url: f.path + '/find-by-id-card',
      payload: {
        token: app.deps.idSigner.sign({
          v: 1,
          n: card.number,
          g: card.generation,
          exp: card.valid_until,
          iat: Math.floor(app.deps.clock.now().getTime() / 1000),
        }),
      },
      headers: f.reviewer,
    };
  },
  'POST /staff/relief-list-families/{id}/hand-out': async ({ app }) => {
    const f = await setup(app, 'approved');
    return { method: 'POST', url: f.row + '/hand-out', payload: f.handOut, headers: f.reviewer };
  },
  'POST /staff/relief-list-families/{id}/remove': async ({ app }) => {
    const f = await setup(app);
    return { method: 'POST', url: f.row + '/remove', payload: { expected_version: f.page.families[0].version }, headers: f.reviewer };
  },
  'POST /staff/relief-list-handouts/{id}/undo': async ({ app }) => {
    const f = await setup(app, 'given');
    return {
      method: 'POST',
      url: `/staff/relief-list-handouts/${f.page.families[0].handout.id}/undo`,
      payload: { reason: 'The wrong family was pressed' },
      headers: f.reviewer,
    };
  },
};
