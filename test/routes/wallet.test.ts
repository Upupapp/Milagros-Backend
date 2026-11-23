import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { AesGcmCipher } from '../../src/adapters/crypto/aes-gcm.ts';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, verifiedCitizen, type H } from '../request-helpers.ts';

describe('Government ID wallet and signature (Sprint 20)', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-10-04T01:00:00.000Z');
  let call: ReturnType<typeof caller>;
  let sa: H;
  let tawad1: H;
  let viewer: H;
  let lito: Awaited<ReturnType<typeof verifiedCitizen>>;
  let ana: Awaited<ReturnType<typeof verifiedCitizen>>;

  before(async () => {
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    tawad1 = bearer(await signIn(app, staff('tawad1')));
    viewer = bearer(await signIn(app, staff('viewer')));
    lito = await verifiedCitizen(app, { first: 'Lito', last: 'Wallet', mobile: '09175552020', barangay: 'Tawad' });
    ana = await verifiedCitizen(app, { first: 'Ana', last: 'Wallet', mobile: '09175552021', barangay: 'Bacolod' });
  });
  after(() => app.close());

  it('the cipher round-trips and refuses tampering', () => {
    const c = new AesGcmCipher('x'.repeat(40));
    const sealed = c.encrypt('1234-5678-9012');
    assert.notEqual(sealed, '1234-5678-9012');
    assert.equal(c.decrypt(sealed), '1234-5678-9012');
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    assert.throws(() => c.decrypt(parts.join('.')));
    assert.throws(() => new AesGcmCipher('y'.repeat(40)).decrypt(sealed));
  });

  it('add: number sealed at rest with last4; one per type; first is primary; photos attach; owner sees the full number', async () => {
    const front = await uploadAs(app, lito.h, 'wallet_front');
    const back = await uploadAs(app, lito.h, 'wallet_back');
    const add = await call('POST', '/citizen/wallet', lito.h, {
      type_key: 'philsys',
      id_number: '1234-5678-9012-3456',
      name_on_id: 'LITO WALLET',
      front_file_id: front,
      back_file_id: back,
    });
    assert.equal(add.statusCode, 201, add.body);
    assert.deepEqual(
      [add.json().idNumber, add.json().last4, add.json().primary, add.json().verified, add.json().typeKey],
      ['1234567890123456', '3456', true, false, 'philsys'],
    );
    const row = await app.deps.store.repo(C.walletIds).get(add.json().id);
    assert.ok(!JSON.stringify(row).includes('1234567890123456'), 'the number is never stored in clear');
    assert.equal(
      (await call('POST', '/citizen/wallet', lito.h, { type_key: 'philsys', id_number: '99998888', name_on_id: 'LITO' })).json().error.code,
      'WALLET_TYPE_EXISTS',
    );
    assert.equal(
      (await call('POST', '/citizen/wallet', lito.h, { type_key: 'library_card', id_number: '99998888', name_on_id: 'LITO' })).json().error
        .code,
      'UNKNOWN_ID_TYPE',
    );
    assert.equal(
      (await call('POST', '/citizen/wallet', lito.h, { type_key: 'tin', id_number: '!!', name_on_id: 'LITO' })).json().error.code,
      'ID_NUMBER_INVALID',
    );
    const tin = await call('POST', '/citizen/wallet', lito.h, {
      type_key: 'tin',
      id_number: '123-456-789',
      name_on_id: 'LITO WALLET',
      expires_on: '2026-11-01',
      primary: true,
    });
    assert.equal(tin.json().primary, true);
    const list = (await call('GET', '/citizen/wallet', lito.h)).json().items;
    assert.deepEqual(
      list.map((w: { typeKey: string; primary: boolean }) => [w.typeKey, w.primary]),
      [
        ['tin', true],
        ['philsys', false],
      ],
    );
    // Someone else's photo cannot be attached.
    const anas = await uploadAs(app, ana.h, 'wallet_front');
    assert.equal(
      (
        await call('POST', '/citizen/wallet', lito.h, { type_key: 'sss', id_number: '3412345678', name_on_id: 'LITO', front_file_id: anas })
      ).json().error.code,
      'FILE_INVALID',
    );
  });

  it('edit replaces photos (old file deleted); remove deletes its files and promotes the next primary', async () => {
    const [tin, philsys] = (await call('GET', '/citizen/wallet', lito.h)).json().items;
    const oldFront = philsys.front_file_id as string;
    const newFront = await uploadAs(app, lito.h, 'wallet_front');
    const ed = await call('PATCH', `/citizen/wallet/${philsys.id}`, lito.h, { front_file_id: newFront, id_number: '9999 8888 7777 6666' });
    assert.equal(ed.statusCode, 200, ed.body);
    assert.deepEqual([ed.json().front_file_id, ed.json().last4], [newFront, '6666']);
    assert.ok((await app.deps.store.repo(C.files).get(oldFront))!.deleted_at);
    const rm = await call('DELETE', `/citizen/wallet/${philsys.id}`, lito.h);
    assert.deepEqual([rm.json().deleted, rm.json().files_deleted], [true, 2]);
    assert.ok((await app.deps.store.repo(C.files).get(newFront))!.deleted_at);
    assert.equal((await call('DELETE', `/citizen/wallet/${philsys.id}`, lito.h)).statusCode, 404);
    assert.equal((await call('DELETE', `/citizen/wallet/${tin.id}`, ana.h)).statusCode, 404);
    await call('POST', '/citizen/wallet', lito.h, { type_key: 'umid', id_number: '0111-2222222-3', name_on_id: 'LITO WALLET' });
    await call('DELETE', `/citizen/wallet/${tin.id}`, lito.h);
    const left = (await call('GET', '/citizen/wallet', lito.h)).json().items;
    assert.deepEqual(
      left.map((w: { typeKey: string; primary: boolean }) => [w.typeKey, w.primary]),
      [['umid', true]],
    );
  });

  it('signature: strokes or a PNG; replacing a PNG deletes the old file; delete', async () => {
    assert.equal((await call('PUT', '/citizen/signature', lito.h, {})).json().error.code, 'SIGNATURE_INVALID');
    assert.equal((await call('PUT', '/citizen/signature', lito.h, { strokes: [[[0.1, 2]]] })).json().error.code, 'SIGNATURE_INVALID');
    const png = await uploadAs(app, lito.h, 'signature');
    assert.equal((await call('PUT', '/citizen/signature', lito.h, { file_id: png })).json().file_id, png);
    const s = await call('PUT', '/citizen/signature', lito.h, {
      strokes: [
        [
          [0.1, 0.2],
          [0.3, 0.4],
        ],
      ],
    });
    assert.deepEqual(s.json().strokes, [
      [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
    ]);
    assert.ok((await app.deps.store.repo(C.files).get(png))!.deleted_at);
    assert.deepEqual((await call('GET', '/citizen/signature', lito.h)).json().strokes, [
      [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
    ]);
    assert.equal((await call('DELETE', '/citizen/signature', lito.h)).json().deleted, true);
    assert.equal((await call('GET', '/citizen/signature', lito.h)).json().strokes, null);
  });

  it('staff stats: masked numbers only, scoped by barangay, per-type View', async () => {
    await call('POST', '/citizen/wallet', ana.h, {
      type_key: 'umid',
      id_number: '0333-4444444-5',
      name_on_id: 'ANA WALLET',
      expires_on: '2026-10-01',
    });
    const stats = await call('GET', '/staff/wallet-types/umid', sa);
    assert.equal(stats.statusCode, 200, stats.body);
    assert.equal(stats.json().count, 2);
    assert.equal(stats.json().expired, 1);
    assert.ok(stats.json().holders.every((h: { number: string }) => /^•••• \w{4}$/.test(h.number)));
    assert.ok(!stats.body.includes('03334444445') && !stats.body.includes('01112222222'));
    assert.equal((await call('GET', '/staff/wallet-types/umid', tawad1)).statusCode, 403); // no Government ID wallet sub
    const v = await call('GET', '/staff/wallet-types', viewer);
    assert.equal(v.json().items.find((x: { type_key: string }) => x.type_key === 'umid').count, 2);
    assert.equal((await call('GET', '/staff/wallet-types/nope', sa)).statusCode, 404);
  });

  it('manual issue of a Resident ID: verified residents without a card only', async () => {
    const existing = await call('POST', '/staff/resident-ids/issue', sa, { resident_id: lito.residentNo });
    assert.equal(existing.json().error.code, 'ALREADY_ISSUED');
    await app.deps.store.run(async (tx) => {
      const row = await tx.repo(C.residentIds).findOne({ number: ana.residentNo });
      await tx.repo(C.residentIds).delete(row!.id);
    });
    const issued = await call('POST', '/staff/resident-ids/issue', sa, { resident_id: ana.residentNo });
    assert.equal(issued.statusCode, 201, issued.body);
    assert.equal(issued.json().number, ana.residentNo);
  });
});
