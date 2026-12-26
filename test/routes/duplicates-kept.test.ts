// Duplicate accounts, 26 Dec 2026: what goes over to the account that is kept, and which one that is, when somebody has more
// than two records. Settled as the portal does it (it never sends `merge_requests: true`). Synthetic data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

const BORN = '1988-03-15'; // of everybody that verifiedCitizen signs up

describe('duplicate accounts: what goes over to the account that is kept', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;

  before(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-04T01:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  after(() => app.close());

  /** A record that staff add by hand: nobody signs in with it. */
  async function madeByStaff(firstName: string, lastName: string, barangay = 'Tawad') {
    const r = await call('POST', '/staff/residents', sa, { firstName, lastName, birthdate: BORN, sex: 'Female', barangay, classes: [] });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  }
  const accountOf = (id: string) => app.deps.store.repo(C.residentAccounts).require(id);
  /** The pair in which the first account is the one that is kept. */
  async function pairOf(a: string, b: string) {
    await app.deps.background.drain();
    const d = await app.deps.store.repo(C.duplicateCandidates).findOne({ a_account_id: a, b_account_id: b });
    assert.ok(d, 'the two records are a pair');
    return d;
  }
  const settle = (id: string, decision: 'same' | 'different') =>
    call('POST', `/staff/duplicates/${id}/resolve`, sa, { decision, merge_requests: false });
  /** Settles it and answers the new line in the pair's history. */
  async function settled(id: string, decision: 'same' | 'different') {
    const r = await settle(id, decision);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().history.at(-1).what as string;
  }

  /** The town's old list of help given, with one released medical assistance for this person. */
  async function importPastHelp(name: string, barangay: string) {
    const csv = `Name,Barangay,Birthdate,Assistance type,Date released,Status,Amount,Reference no.\n${name},${barangay},${BORN},Medical AICS,2024-03-15,Released,3000,SAMPLE-PAST-1\n`;
    const filename = 'past-help.csv';
    const p = (
      await call('POST', '/staff/imports/tulong_history/parse', sa, { filename, content_base64: Buffer.from(csv).toString('base64') })
    ).json();
    const start = await call('POST', '/staff/imports', sa, {
      client_uuid: randomUUID(),
      kind: 'tulong_history',
      filename,
      columns: p.columns,
      mapping: p.suggested_mapping,
    });
    assert.equal(start.statusCode, 201, start.body);
    const saved = await call('POST', `/staff/imports/${start.json().id}/rows`, sa, {
      rows: p.rows.map((values: string[], i: number) => ({ row_no: p.row_numbers[i], values })),
    });
    assert.equal(saved.json().items?.[0]?.outcome, 'linked', saved.body);
    return (await app.deps.store.repo(C.requests).findOne({ source_ref: 'SAMPLE-PAST-1' }))!;
  }

  it('past help on a record that staff made comes along with what was paid: the same help can’t be had twice', async () => {
    const record = await madeByStaff('Rogelia', 'Natanggap', 'Matanglad');
    const past = await importPastHelp('Rogelia Natanggap', 'Matanglad');
    assert.equal(past.applicant_account_id, record);
    const rogelia = await verifiedCitizen(app, { first: 'Rogelia', last: 'Natanggap', mobile: '09171240001', barangay: 'Tawad' });

    const what = await settled((await pairOf(rogelia.accountId, record)).id, 'same');
    assert.match(what, new RegExp(`: 1 past Tulong record.* joined ${rogelia.residentNo}\\.`));
    const theirs = (await call('GET', `/staff/residents/${rogelia.accountId}/requests`, sa)).json();
    assert.deepEqual([theirs.items.map((r: { id: string }) => r.id), theirs.released_centavos], [[past.id], 300000]);
    const moved = await app.deps.store.repo(C.requests).require(past.id);
    const payout = (await app.deps.store.repo(C.tulongPayouts).findOne({ request_id: past.id }))!;
    assert.deepEqual([moved.applicant_user_id, payout.account_id, payout.user_id], [rogelia.userId, rogelia.accountId, rogelia.userId]);
    assert.deepEqual([moved.barangay, payout.barangay], ['Matanglad', 'Matanglad'], 'it is counted where it was given');

    const again = await call(
      'POST',
      '/citizen/requests',
      rogelia.h,
      await withRequiredFiles(app, rogelia.h, { client_uuid: randomUUID(), service_key: 'tulong_medical' }),
    );
    assert.deepEqual([again.statusCode, again.json().error?.code], [409, 'TULONG_RECEIVED'], again.body);
  });
});
