// W11 (26 Dec 2026): a staff member changes their own password. Sample staff and made-up passwords only.
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { C } from '../../src/data/collections.ts';
import { LOG_REDACT_PATHS } from '../../src/lib/log-redaction.ts';
import { AuthError } from '../../src/ports/auth.ts';
import { PERLITA, bearer, buildDemoApp, buildTestApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const NEW = 'Sample-Pass2';
const URL = '/staff/me/password';
const body = { current_password: 'demo', new_password: NEW };

describe('W11 POST /staff/me/password', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  const session = async (password = 'demo', id = 'editor1') => {
    const r = await call('POST', '/auth/sign-in', {}, { method: 'password', identifier: staff(id), password });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { token: string; refresh_token: string; session_id: string };
  };
  const code = async (h: Record<string, string>, b: unknown) => {
    const r = await call('POST', URL, h, b);
    return [r.statusCode, r.json().error.code, r.json().error.message];
  };
  const audits = () => app.deps.store.repo(C.auditLog).find({ where: { action: 'staff_user.password_change' } });

  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
  });
  afterEach(() => app.close());

  it('changes it, keeps this session and signs the other ones out; only the new password works', async () => {
    const here = await session();
    const phone = await session();
    const tablet = await session();
    const gone = await session();
    await call('POST', '/auth/sign-out', bearer(gone.token), {});
    // A session that has rotated its token counts once.
    const rotated = (await call('POST', '/auth/refresh', {}, { refresh_token: tablet.refresh_token })).json();
    const other = await session('demo', 'viewer');
    const r = await call('POST', URL, bearer(here.token), body);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { changed: true, sessions_ended: 2, session_kept: true });
    assert.equal((await call('GET', '/staff/me', bearer(here.token))).statusCode, 200);
    assert.equal((await call('POST', '/auth/refresh', {}, { refresh_token: here.refresh_token })).statusCode, 200);
    for (const token of [phone.token, rotated.token])
      assert.equal((await call('GET', '/staff/me', bearer(token))).json().error.code, 'SESSION_REVOKED');
    assert.equal((await call('POST', '/auth/refresh', {}, { refresh_token: phone.refresh_token })).statusCode, 401);
    assert.equal((await call('GET', '/staff/me', bearer(other.token))).statusCode, 200, 'another person is not touched');
    assert.equal(
      (await call('POST', '/auth/sign-in', {}, { method: 'password', identifier: staff('editor1'), password: 'demo' })).statusCode,
      401,
    );
    await session(NEW);
    const [row, ...more] = await audits();
    assert.equal(more.length, 0);
    assert.deepEqual([row!.entity, row!.entity_id, row!.before, row!.after], ['staff_user', 'editor1', null, { sessions_ended: 2 }]);
  });

  it('refuses a wrong current password (400, the session stays), the same one, and one that breaks the rule', async () => {
    const h = bearer((await session()).token);
    assert.deepEqual(await code(h, { ...body, current_password: 'Not-It-1' }), [
      400,
      'CURRENT_PASSWORD_WRONG',
      'The current password is not right.',
    ]);
    assert.deepEqual(await code(h, { current_password: NEW, new_password: NEW }), [
      400,
      'PASSWORD_SAME',
      'Choose a password that is different from the current one.',
    ]);
    const weak = await call('POST', URL, h, { ...body, new_password: 'weakpassword' });
    assert.deepEqual(
      [weak.statusCode, weak.json().error.code, weak.json().error.details[0].path],
      [400, 'VALIDATION_FAILED', '/new_password'],
    );
    assert.ok(!weak.body.includes('weakpassword'), 'an error never repeats what was typed');
    assert.equal((await code(h, { new_password: NEW }))[0], 400);
    assert.equal((await call('GET', '/staff/me', h)).statusCode, 200);
    assert.equal((await audits()).length, 0);
    await session();
  });

  it('only for signed-in staff and only their own: not a guest, a resident, or while viewing as someone else', async () => {
    assert.equal((await code({}, body))[0], 401);
    assert.equal((await code(bearer(await signIn(app, PERLITA)), body))[0], 403);
    const sa = bearer(await signIn(app, staff('sa')));
    assert.deepEqual(await code({ ...sa, 'x-view-as': 'editor1' }, body), [
      403,
      'VIEW_AS_READ_ONLY',
      'You are only looking at the portal as someone else. Go back to your own view to change something.',
    ]);
    await session();
  });

  it('a server that cannot change passwords says so: 501 and password_change false', async () => {
    const none = await buildTestApp({ AUTH_PROVIDER: 'none' });
    try {
      const methods = (await caller(none)('GET', '/auth/methods')).json();
      // The same for the sign-ins of new staff (POST /staff/users).
      assert.deepEqual([methods.password_change, methods.staff_accounts], [false, false]);
    } finally {
      await none.close();
    }
    const h = bearer((await session()).token);
    const auth = app.deps.auth as { changePassword: unknown };
    const real = auth.changePassword;
    auth.changePassword = async () => {
      throw new AuthError('NOT_SUPPORTED', 'Password change is unavailable');
    };
    assert.deepEqual((await code(h, body)).slice(0, 2), [501, 'NOT_SUPPORTED']);
    auth.changePassword = async () => {
      throw new AuthError('WEAK_PASSWORD', 'This new password is not accepted. Choose a stronger one.');
    };
    assert.deepEqual((await code(h, body)).slice(0, 2), [400, 'VALIDATION_FAILED']);
    auth.changePassword = async () => ({ otherSessionIds: [], sessionKept: false, sessionError: new Error('offline') });
    assert.deepEqual((await call('POST', URL, h, body)).json(), { changed: true, sessions_ended: 0, session_kept: false });
    auth.changePassword = real;
  });

  it('is limited like sign-in, for the person who is signed in', async () => {
    const limited = await buildDemoApp({ RATE_LIMIT: 'on', RATE_LIMIT_AUTH_PER_MIN: 2, RATE_LIMIT_AUTH_IP_PER_MIN: 50 });
    try {
      const c = caller(limited);
      const h = bearer(await signIn(limited, staff('editor1')));
      const guess = async () => (await c('POST', URL, h, { ...body, current_password: 'Not-It-1' })).statusCode;
      assert.deepEqual([await guess(), await guess(), await guess()], [400, 400, 429]);
      const encoded = await c('POST', '/staff/me/passwor%64', h, { ...body, current_password: 'Not-It-1' });
      assert.equal(encoded.statusCode, 429, 'the same address written another way shares the limit');
    } finally {
      await limited.close();
    }
  });

  it('neither password reaches a log', () => {
    let out = '';
    const sink = new Writable({
      write(chunk, _enc, done) {
        out += String(chunk);
        done();
      },
    });
    const log = pino({ redact: LOG_REDACT_PATHS }, sink);
    log.info({ ...body, body, req: body }, 'x');
    assert.ok(!out.includes('demo') && !out.includes(NEW), out);
  });
});
