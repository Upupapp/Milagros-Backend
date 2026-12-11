import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JwtError, signJwt, verifyJwt } from '../../src/lib/jwt.ts';
import { hashPassword, verifyPassword } from '../../src/lib/password.ts';
import { normalizeMobile } from '../../src/ports/auth.ts';
import { accessLevelOf, capabilitiesFor, hasCapability } from '../../src/modules/identity/access-level.ts';

const S = 'k'.repeat(40);

describe('jwt (HS256)', () => {
  it('round-trips claims', () => {
    const t = signJwt({ sub: 'u1', iat: 100, exp: 200, tv: 3 }, S);
    assert.equal(verifyJwt(t, S, 150).tv, 3);
  });
  it('rejects expiry, bad signature, alg:none and garbage', () => {
    const t = signJwt({ sub: 'u1', iat: 100, exp: 200 }, S);
    assert.throws(
      () => verifyJwt(t, S, 200),
      (e: JwtError) => e.reason === 'expired',
    );
    assert.throws(
      () => verifyJwt(t, 'x'.repeat(40), 150),
      (e: JwtError) => e.reason === 'signature',
    );
    const [, p] = t.split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    assert.throws(() => verifyJwt(none, S, 150), JwtError);
    assert.throws(() => verifyJwt('a.b', S, 150), JwtError);
    const forged = t.replace(p!, Buffer.from(JSON.stringify({ sub: 'admin', iat: 100, exp: 999 })).toString('base64url'));
    assert.throws(
      () => verifyJwt(forged, S, 150),
      (e: JwtError) => e.reason === 'signature',
    );
  });
});

describe('password hashing', () => {
  it('verifies the right password only', async () => {
    const h = await hashPassword('demo');
    assert.equal(await verifyPassword('demo', h), true);
    assert.equal(await verifyPassword('Demo', h), false);
    assert.equal(await verifyPassword('demo', 'garbage'), false);
    assert.notEqual(await hashPassword('demo'), h, 'salted');
  });

  it('a hash made at another cost names it and verifies at that cost; the default stays untagged', async () => {
    assert.match(await hashPassword('demo'), /^scrypt\$[^$]+\$[^$]+$/, 'hashes in existing stores keep verifying');
    const cheap = await hashPassword('demo', 1024);
    assert.match(cheap, /^scrypt:1024\$/);
    assert.equal(await verifyPassword('demo', cheap), true);
    assert.equal(await verifyPassword('Demo', cheap), false);
    assert.equal(await verifyPassword('demo', cheap.replace('scrypt:1024$', 'scrypt$')), false, 'the cost is part of the hash');
    for (const bad of ['scrypt:1000', 'scrypt:512', 'scrypt:32768', 'scrypt:x']) {
      assert.equal(await verifyPassword('demo', cheap.replace('scrypt:1024', bad)), false, bad);
    }
    await assert.rejects(hashPassword('demo', 1000), /power of two/);
  });
});

describe('mobile normalisation', () => {
  it('accepts PH mobile formats', () => {
    for (const v of ['0919 000 9002', '09190009002', '+63 919 000 9002', '639190009002', '919-000-9002'])
      assert.equal(normalizeMobile(v), '09190009002', v);
    for (const v of ['12345', '0819 000 9002', '0919 000 900', 'abc']) assert.equal(normalizeMobile(v), null, v);
  });
});

describe('access level and capabilities (Alignment §4a)', () => {
  it('Approved and Verified are the same tier; everything else is Unverified', () => {
    assert.equal(accessLevelOf('Approved'), 'Verified');
    assert.equal(accessLevelOf('Verified'), 'Verified');
    for (const s of ['Unverified', 'Pending Review', 'Resubmitted', 'Rejected', 'Draft']) assert.equal(accessLevelOf(s), 'Unverified', s);
  });
  it('Unverified may report incidents but not file Dokyu/Tulong', () => {
    assert.deepEqual(capabilitiesFor('Unverified'), {
      dokyu: false,
      tulong: false,
      sakuna_incident: true,
      community_post: true,
      satisfaction_survey: true,
    });
    assert.deepEqual(capabilitiesFor('Verified'), {
      dokyu: true,
      tulong: true,
      sakuna_incident: true,
      community_post: true,
      satisfaction_survey: true,
    });
    assert.equal(hasCapability('Rejected', 'sakuna_incident'), true);
    assert.equal(hasCapability('Pending Review', 'dokyu'), false);
  });
});
