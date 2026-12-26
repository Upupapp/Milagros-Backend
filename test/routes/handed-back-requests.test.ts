// Administration, 26 Dec 2026 (U5, P28): what somebody had started goes back to their colleagues when they can't work on it
// any more: the account turned off or deleted, or the program, the barangay or the role taken away. Before, such a request
// stayed in their name: it was in nobody's My work queue, and only the Super Admin could take it over.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, buildTestApp, signIn } from '../helpers.ts';
import { caller, staff, verifiedCitizen, withRequiredFiles, type H } from '../request-helpers.ts';

const MEDICAL = 'Medical AICS';
const BURIAL = 'Burial AICS';

describe('requests in the name of somebody who left or lost the access', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H, colleague: H;
  let medicalTawad: string, burialTawad: string, medicalBacolod: string, burialBacolod: string;

  /** A member of the MSWDO who works on these programs, without approving. */
  const member = async (name: string, items: string[]) => {
    const email = `${name.toLowerCase().replaceAll(' ', '.')}@milagros-admin.test`;
    const made = await call('POST', '/staff/users', sa, { name, email });
    assert.equal(made.statusCode, 201, made.body);
    const id = made.json().person.id as string;
    const tabs = (programs: string[]) => ({
      tulong: { subs: ['applications'], items: Object.fromEntries(programs.map((p) => [p, ['View', 'Process']])) },
      dashboard: { subs: ['my-work-queue'], items: { 'My work queue': ['View'] } },
    });
    const access = async (body: { scope?: 'lgu' | string[]; programs: string[] }) => {
      const r = await call('PUT', `/staff/users/${id}/grants`, sa, {
        ...(body.scope ? { scope: body.scope } : {}),
        tabs: tabs(body.programs),
      });
      assert.equal(r.statusCode, 200, r.body);
    };
    await access({ scope: 'lgu', programs: items });
    return { id, name, h: bearer(await signIn(app, email)) as H, access };
  };
  const claim = async (h: H, ...ids: string[]) => {
    for (const id of ids) {
      const r = await call('POST', `/staff/requests/${id}/claim`, h, {});
      assert.equal(r.statusCode, 200, r.body);
    }
  };
  const heldBy = async (id: string) => (await call('GET', `/staff/requests/${id}`, sa)).json().claimed_by_name as string | null;
  const inMyWork = async (h: H) => {
    const r = await call('GET', '/staff/work-queue', h);
    assert.equal(r.statusCode, 200, r.body);
    return r.json().items.map((i: { id: string }) => i.id) as string[];
  };
  /** The last change in the request's history in the audit log. Looking at a request writes a line too, which isn't one. */
  const lastLine = async (id: string) => {
    const row = (await app.deps.store.repo(C.auditLog).all({ entity_id: id })).filter((r) => r.action !== 'request.read').at(-1)!;
    return [row.action, row.actor_name, row.before, row.after];
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    const file = async (h: H, service_key: string) => {
      const r = await call('POST', '/citizen/requests', h, await withRequiredFiles(app, h, { client_uuid: randomUUID(), service_key }));
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const ana = await verifiedCitizen(app, { first: 'Ana', last: 'Sample', mobile: '09171230001', barangay: 'Tawad' });
    const ben = await verifiedCitizen(app, { first: 'Ben', last: 'Sample', mobile: '09171230002', barangay: 'Bacolod' });
    medicalTawad = await file(ana.h, 'tulong_medical');
    burialTawad = await file(ana.h, 'tulong_burial');
    medicalBacolod = await file(ben.h, 'tulong_medical');
    burialBacolod = await file(ben.h, 'tulong_burial');
    colleague = (await member('MSWDO Staff 11', [MEDICAL, BURIAL])).h;
  });
  after(() => app.close());

  it('turned off: what they had started is in a colleague’s My work queue again and can be claimed', async () => {
    const leaver = await member('MSWDO Staff 12', [MEDICAL, BURIAL]);
    for (const id of [medicalTawad, burialTawad, burialBacolod]) {
      const r = await call('POST', `/staff/requests/${id}/transition`, leaver.h, { to: 'Under Verification' });
      assert.equal(r.statusCode, 200, r.body);
    }
    // One of them is finished before they leave: it keeps saying who worked on it.
    const closed = await call('POST', `/staff/requests/${burialBacolod}/transition`, sa, {
      to: 'Rejected',
      reason: 'The death certificate is not in the family name.',
      guidance: 'Ask the Civil Registrar for the right copy.',
    });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.ok(!(await inMyWork(colleague)).some((id) => id === medicalTawad || id === burialTawad));
    assert.equal((await call('POST', `/staff/requests/${medicalTawad}/claim`, colleague, {})).json().error.code, 'ALREADY_CLAIMED');

    const off = await call('PATCH', `/staff/users/${leaver.id}`, sa, { disabled: true });
    assert.equal(off.statusCode, 200, off.body);

    const mine = await inMyWork(colleague);
    assert.ok(mine.includes(medicalTawad) && mine.includes(burialTawad), 'both are waiting for a colleague');
    for (const id of [medicalTawad, burialTawad]) {
      assert.equal(await heldBy(id), null);
      assert.deepEqual(await lastLine(id), [
        'request.unclaim',
        'Super Admin',
        { claimed_by: leaver.name },
        { claimed_by: null, because: 'account_off' },
      ]);
    }
    assert.equal(await heldBy(burialBacolod), leaver.name);
    await claim(colleague, medicalTawad);
    assert.equal((await call('POST', `/staff/requests/${medicalTawad}/unclaim`, colleague, {})).statusCode, 200);
  });

  it('deleted: the same', async () => {
    const leaver = await member('MSWDO Staff 13', [MEDICAL]);
    await claim(leaver.h, medicalTawad, medicalBacolod);
    assert.equal((await call('DELETE', `/staff/users/${leaver.id}`, sa)).statusCode, 204);
    for (const id of [medicalTawad, medicalBacolod]) {
      assert.equal(await heldBy(id), null);
      assert.deepEqual((await lastLine(id)).at(-1), { claimed_by: null, because: 'account_off' });
    }
  });

  it('a program, a barangay or the role taken away: only what they can’t work on any more goes back', async () => {
    const m = await member('MSWDO Staff 14', [MEDICAL, BURIAL]);
    await claim(m.h, medicalTawad, burialTawad, medicalBacolod);
    const held = async () => {
      const out = [];
      for (const id of [medicalTawad, burialTawad, medicalBacolod]) if ((await heldBy(id)) === m.name) out.push(id);
      return out;
    };
    await m.access({ programs: [MEDICAL, 'Food AICS'] });
    assert.deepEqual(await held(), [medicalTawad, medicalBacolod]);
    assert.deepEqual((await lastLine(burialTawad)).at(-1), { claimed_by: null, because: 'access_changed' });
    // Food AICS is taken away: nothing in their name was about that.
    await m.access({ programs: [MEDICAL] });
    assert.deepEqual(await held(), [medicalTawad, medicalBacolod]);
    await m.access({ scope: ['Bacolod', 'Jamorawon'], programs: [MEDICAL] });
    assert.deepEqual(await held(), [medicalBacolod]);
    // Another role, without that program.
    const role = await call('POST', `/staff/users/${m.id}/apply-role`, sa, { role_key: 'information-staff' });
    assert.equal(role.statusCode, 200, role.body);
    assert.deepEqual(await held(), []);
    assert.ok((await inMyWork(colleague)).includes(medicalBacolod));
  });

  it('taken off a program in its own Staff step: the same', async () => {
    const m = await member('MSWDO Staff 15', []);
    const publish = async (staffStep: { personId: string; actions: string[] }[]) => {
      const saved = await call('PUT', '/staff/services/tulong_medical/draft', sa, { definition: { staff: staffStep } });
      assert.equal(saved.statusCode, 200, saved.body);
      const out = await call('POST', '/staff/services/tulong_medical/publish', sa);
      assert.equal(out.statusCode, 200, out.body);
    };
    // The step names what they do; looking comes with it.
    await publish([{ personId: m.id, actions: ['Process'] }]);
    await claim(m.h, medicalTawad);
    await publish([{ personId: m.id, actions: ['Process', 'Approve'] }]);
    assert.equal(await heldBy(medicalTawad), m.name);
    await publish([{ personId: m.id, actions: ['Approve'] }]);
    assert.equal(await heldBy(medicalTawad), null);
  });

  it('at start: a request left in such a name before this rule goes back to the list too, once', async () => {
    const gone = await member('MSWDO Staff 16', [MEDICAL]);
    const here = await member('MSWDO Staff 17', [MEDICAL]);
    await claim(here.h, medicalBacolod);
    assert.equal((await call('PATCH', `/staff/users/${gone.id}`, sa, { disabled: true })).statusCode, 200);
    const profile = (await app.deps.store.repo(C.staffProfiles).findOne({ person_id: gone.id }))!;
    const left = { claimed_by_user_id: profile.user_id, claimed_by_name: gone.name };
    await app.deps.store.repo(C.requests).update(medicalTawad, left);
    const start = async () => (await buildTestApp({}, { store: app.deps.store })).close();
    await start();
    assert.equal(await heldBy(medicalTawad), null);
    assert.equal(await heldBy(medicalBacolod), here.name);
    assert.deepEqual(await lastLine(medicalTawad), [
      'request.unclaim',
      'system',
      { claimed_by: gone.name },
      { claimed_by: null, because: 'account_off' },
    ]);
    const lines = await app.deps.store.repo(C.auditLog).count({ action: 'request.unclaim' });
    await start();
    assert.equal(await app.deps.store.repo(C.auditLog).count({ action: 'request.unclaim' }), lines);
  });
});
