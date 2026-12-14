import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

/**
 * Final-QA L-2: a new S04 advisory with an empty field failed with zod's "Too small: expected string to have >=1
 * characters". The portal shows details[0].message, so each field's message now names it the way the form labels it,
 * and the top-level message says the same. Code, path and params keep their shape (as in 90b4c8c for triage).
 */
const LABELS: Record<string, string> = {
  title: 'Title',
  authority: 'Authority',
  body: 'Message text',
  push_text: 'Push text',
  sms_text: 'SMS text',
};

describe('Final-QA L-2: S04 advisory validation names the field', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  let desk: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    // The intended role: a desk with Advisories & alerts View + Edit advisory and the MDRRMO advisory office (synthetic grant pending Q-01).
    const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    assert.equal(
      (
        await call('PUT', '/staff/users/viewer/grants', sa, {
          scope: 'lgu',
          tabs: { sakuna: { subs: ['advisories-and-alerts'], items: { 'Advisories & alerts': ['View', 'Edit advisory'] } } },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (await call('PUT', '/staff/alert-office-access/viewer', sa, { expected_version: 0, office_ids: [office.id] })).statusCode,
      200,
    );
    desk = bearer(await signIn(app, staff('viewer')));
  });
  afterEach(() => app.close());

  const content = async () => {
    const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const now = app.deps.clock.now().getTime();
    return {
      office_id: office.id,
      title: 'Synthetic advisory exercise',
      authority: 'Synthetic authority',
      authority_source: 'Synthetic source',
      level: 'warning',
      audience: 'municipality_public',
      community_ids: [],
      body: 'Synthetic message, no real warning',
      protective_action: 'Synthetic action',
      assistance: 'Synthetic assistance path',
      assistance_source: 'Synthetic source',
      source_url: null,
      issued_at: new Date(now - 60_000).toISOString(),
      expires_at: new Date(now + 86_400_000).toISOString(),
      push_text: 'Synthetic push',
      sms_text: 'Synthetic SMS',
    } as Record<string, unknown>;
  };
  const create = async (patch: Record<string, unknown>) =>
    call('POST', '/staff/alert-advisories', desk, { client_uuid: randomUUID(), content: { ...(await content()), ...patch } });
  const problem = (r: {
    statusCode: number;
    body: string;
    json(): {
      error: { code: string; message: string; details: Array<{ path: string; message: string; params: Record<string, unknown> }> };
    };
  }) => {
    assert.equal(r.statusCode, 400, r.body);
    const e = r.json().error;
    assert.equal(e.code, 'VALIDATION_FAILED');
    return e;
  };

  it('each empty text field is named in the message and in details[], with path and params unchanged', async () => {
    for (const [field, label] of Object.entries(LABELS)) {
      for (const empty of ['', '   ']) {
        const e = problem(await create({ [field]: empty }));
        assert.equal(e.message, `${label} is required`, field);
        assert.equal(e.details.length, 1, field);
        assert.equal(e.details[0]!.path, `/content/${field}`);
        assert.equal(e.details[0]!.message, `${label} is required`);
        assert.deepEqual(
          { origin: e.details[0]!.params['origin'], minimum: e.details[0]!.params['minimum'] },
          { origin: 'string', minimum: 1 },
        );
        assert.doesNotMatch(e.details[0]!.message, /Too small/);
      }
    }
  });

  it('missing, too long, choice and time fields read as sentences too; a valid draft still saves', async () => {
    const all = await content();
    const { title: _drop, ...noTitle } = all;
    const missing = problem(await call('POST', '/staff/alert-advisories', desk, { client_uuid: randomUUID(), content: noTitle }));
    assert.equal(missing.details[0]!.message, 'Title is required');
    assert.equal(problem(await create({ title: 'x'.repeat(141) })).details[0]!.message, 'Title must be at most 140 characters');
    assert.equal(problem(await create({ level: 'danger!' })).details[0]!.message, 'Choose the severity level: info, warning or danger');
    assert.equal(problem(await create({ office_id: '' })).details[0]!.message, 'Choose the advisory office');
    assert.equal(
      problem(await create({ issued_at: 'tomorrow' })).details[0]!.message,
      'Give the issue time (issued_at) as a date and time with its UTC offset',
    );
    assert.equal(
      problem(await create({ source_url: 'http://example.test' })).details[0]!.message,
      'The source reference must be an https:// address, or null',
    );
    const two = problem(await create({ authority: '', sms_text: '' }));
    assert.equal(two.message, 'Authority is required (and 1 more problem)');
    assert.deepEqual(
      two.details.map((d) => d.message),
      ['Authority is required', 'SMS text is required'],
    );
    assert.equal((await create({})).statusCode, 201);
  });

  it('owner, 13 Dec 2026: the staff-only sources and Available assistance may be left out, null or blank', async () => {
    const { authority_source: _a, assistance_source: _b, source_url: _c, ...rest } = await content();
    const left = await call('POST', '/staff/alert-advisories', desk, { client_uuid: randomUUID(), content: { ...rest, assistance: '  ' } });
    assert.equal(left.statusCode, 201, left.body);
    const saved = left.json().advisory.content;
    assert.deepEqual([saved.authority_source, saved.assistance, saved.assistance_source, saved.source_url], [null, null, null, null]);
    assert.equal((await create({ authority_source: null, assistance: null, assistance_source: null })).statusCode, 201);
    assert.equal(
      problem(await create({ assistance: 'x'.repeat(1001) })).details[0]!.message,
      'Available assistance must be at most 1000 characters',
    );
  });

  it('owner, 14 Dec 2026: What to do may be left out, null or blank, like Available assistance', async () => {
    const { protective_action: _p, ...rest } = await content();
    const left = await call('POST', '/staff/alert-advisories', desk, { client_uuid: randomUUID(), content: rest });
    assert.equal(left.statusCode, 201, left.body);
    assert.equal(left.json().advisory.content.protective_action, null);
    for (const blank of [null, '   ']) {
      const r = await create({ protective_action: blank });
      assert.equal(r.statusCode, 201, r.body);
      assert.equal(r.json().advisory.content.protective_action, null);
    }
    assert.equal(
      problem(await create({ protective_action: 'x'.repeat(2001) })).details[0]!.message,
      'What to do must be at most 2000 characters',
    );
  });

  it('owner, 14 Dec 2026: only a reviewed draft needs a correction reason; review source and publication reason are optional', async () => {
    const f = await alertFixture(app, sa);
    let a = f.bundle.advisory;
    const key = () => ({ client_uuid: randomUUID(), expected_version: a.version });
    const changed = () => ({ ...a.content, body: a.content.body + ' (corrected)' });
    // Nobody has reviewed it yet: an edit needs no reason.
    const draft = await call('PATCH', `/staff/alert-advisories/${a.id}`, desk, { ...key(), content: changed() });
    assert.equal(draft.statusCode, 200, draft.body);
    a = draft.json().advisory;
    // One tick in the portal: the review may come without an evidence source, and stores none.
    const review = await call('POST', `/staff/alert-advisories/${a.id}/review`, sa, {
      ...key(),
      checks: { audience: true, action: true, equivalence: true },
      source: '',
    });
    assert.equal(review.statusCode, 200, review.body);
    a = review.json().advisory;
    assert.equal(a.review!.source, null);
    // Reviewed: changing the content now needs a correction reason, named by its field.
    const edit = problem(await call('PATCH', `/staff/alert-advisories/${a.id}`, desk, { ...key(), content: changed(), reason: ' ' }));
    assert.deepEqual(
      [edit.message, edit.details[0]!.path, edit.details[0]!.message],
      ['Correction reason is required', '/reason', 'Correction reason is required'],
    );
    // Publishing takes no reason (it is refused here only because the advisory is not approved yet).
    const publish = await call('POST', `/staff/alert-advisories/${a.id}/publish`, sa, { ...key() });
    assert.notEqual(publish.json().code, 'VALIDATION_FAILED', publish.body);
    // Withdrawing still says why.
    const withdraw = problem(await call('POST', `/staff/alert-advisories/${a.id}/withdraw`, sa, { ...key(), reason: '' }));
    assert.equal(withdraw.details[0]!.message, 'Withdrawal/supersession reason is required');
  });
});
