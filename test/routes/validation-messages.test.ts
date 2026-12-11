import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, buildTestApp, signIn } from '../helpers.ts';
import { validationMessage } from '../../src/plugins/errors.ts';
import { caller, staff } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

// Phase 1 task 3: a 400 names the field in plain words; code, details[].path/message/params keep their shape.
describe('readable validation messages', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let call: ReturnType<typeof caller>;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  const verify = async (f: Awaited<ReturnType<typeof commandFixture>>, triage: object) =>
    call('POST', `${f.path}/verify`, sa, { client_uuid: randomUUID(), expected_version: f.bundle.incident.version, triage });

  it('an empty triage note says which field to fill, keeping the envelope and details shape', async () => {
    const f = await commandFixture(app, sa);
    const r = await verify(f, { ...f.triage, notes: '   ' });
    assert.equal(r.statusCode, 400, r.body);
    const e = r.json().error;
    assert.equal(e.code, 'VALIDATION_FAILED');
    assert.equal(e.message, 'Add private triage notes');
    assert.equal(e.details.length, 1);
    assert.equal(e.details[0].path, '/triage/notes');
    assert.equal(e.details[0].message, 'Add private triage notes');
    assert.equal(e.details[0].params.origin, 'string');
    assert.equal(e.details[0].params.minimum, 1);
  });

  it('counts the other problems and names each triage field', async () => {
    const f = await commandFixture(app, sa);
    const r = await verify(f, {
      ...f.triage,
      source: '',
      notes: '',
      decision: 'maybe',
      requirements: [{ capability: 'general', quantity: 0, unit: 'units' }],
    });
    assert.equal(r.statusCode, 400, r.body);
    const e = r.json().error;
    const byPath = Object.fromEntries(e.details.map((d: { path: string; message: string }) => [d.path, d.message]));
    assert.deepEqual(byPath, {
      '/triage/decision': 'Choose a triage decision',
      '/triage/source': 'Add the triage source (who or what confirmed the report)',
      '/triage/notes': 'Add private triage notes',
      '/triage/requirements/0/quantity': 'Each requirement needs a quantity of at least 1',
    });
    assert.equal(e.message, `${e.details[0].message} (and 3 more problems)`);
  });

  it('validation with missing review items lists each one with a path', async () => {
    const f = await commandFixture(app, sa);
    let r = await verify(f, { ...f.triage, location_reviewed: false, severity: 'unknown', requirements: [] });
    assert.equal(r.statusCode, 400, r.body);
    let e = r.json().error;
    assert.equal(e.code, 'TRIAGE_EVIDENCE_REQUIRED');
    assert.equal(
      e.message,
      'Before validating: confirm the location was reviewed; choose a severity other than unknown; add at least one capability requirement',
    );
    assert.deepEqual(
      e.details.map((d: { path: string }) => d.path),
      ['/triage/location_reviewed', '/triage/severity', '/triage/requirements'],
    );
    r = await verify(f, { ...f.triage, duplicates_checked: false });
    e = r.json().error;
    assert.equal(e.code, 'DUPLICATE_REVIEW_REQUIRED');
    assert.deepEqual(e.details, [{ path: '/triage/duplicates_checked', message: 'Confirm duplicates were checked' }]);
    // Other decisions still do not need the validation evidence.
    r = await verify(f, { ...f.triage, decision: 'needs_information', location_reviewed: false, severity: 'unknown', requirements: [] });
    assert.equal(r.statusCode, 200, r.body);
  });

  it('schemas without their own messages get a reworded top-level sentence; details stay as zod wrote them', async () => {
    let r = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: 'x' } });
    let e = r.json().error;
    assert.equal(e.code, 'VALIDATION_FAILED');
    assert.equal(e.message, 'Identifier must be at least 3 characters (and 1 more problem)');
    r = await app.inject({ method: 'POST', url: '/api/v1/dev/auth/sign-in', payload: { identifier: 'someone@example.com' } });
    e = r.json().error;
    assert.equal(e.message, 'Password is required');
    assert.deepEqual(e.details[0], {
      path: '/password',
      message: 'Invalid input: expected string, received undefined',
      params: { expected: 'string' },
    });

    const f = await commandFixture(app, sa);
    r = await verify(f, { ...f.triage, extra: 1 });
    e = r.json().error;
    assert.equal(e.message, 'Remove the unknown field "extra" from triage');
    assert.equal(e.details[0].path, '/triage');
    assert.equal(e.details[0].message, 'Unrecognized key: "extra"');

    r = await call('POST', `${f.path}/verify`, sa, { client_uuid: 'nope', expected_version: f.bundle.incident.version, triage: f.triage });
    assert.equal(r.json().error.message, 'Client uuid must be a valid UUID');
    r = await call('POST', `${f.path}/verify`, sa, { client_uuid: randomUUID(), expected_version: 0, triage: f.triage });
    assert.equal(r.json().error.message, 'Expected version must be at least 1');
    // A schema's own message that does not name the field gets the field in front.
    r = await call('POST', '/staff/exports', sa, { dataset: 'incidents', from: '15 Oct' });
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.message, 'From: YYYY-MM-DD');
    assert.equal(r.json().error.details[0].message, 'YYYY-MM-DD');
    r = await call('POST', `${f.path}/verify`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      triage: { ...f.triage, location_reviewed: 'yes' },
    });
    assert.equal(r.json().error.message, 'Say whether the location was reviewed');
    r = await call('POST', `${f.path}/verify`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      triage: 'all good',
    });
    assert.equal(r.json().error.message, 'Triage must be an object');
    r = await call('GET', '/staff/command-incidents/not-a-uuid', sa);
    assert.equal(r.statusCode, 400, r.body);
    assert.equal(r.json().error.message, 'Id must be a valid UUID');
  });
});

// Phase 2a follow-up: the readable message is best effort. Whatever the issues look like, a validation failure stays a
// 400 with the pre-Phase-1 generic message ("Invalid body") instead of becoming a 500.
describe('validation message fallback', () => {
  const zodIssue = (extra: object) => ({
    [Symbol.for('ZodFastifySchemaValidationError')]: true,
    instancePath: '/x',
    keyword: 'too_small',
    message: undefined,
    ...extra,
  });

  it('falls back to "Invalid <context>" when the issues cannot be described', () => {
    assert.equal(validationMessage('body', [zodIssue({ params: null })]), 'Invalid body');
    assert.equal(validationMessage('querystring', [null]), 'Invalid querystring');
    assert.equal(validationMessage('body', []), 'Invalid body');
    assert.equal(validationMessage(undefined, 'not a list'), 'Invalid request');
    // A describable issue still gets the readable sentence.
    assert.equal(validationMessage('body', [zodIssue({ params: { origin: 'string', minimum: 1 } })]), 'X is required');
  });

  it('an issue the describer cannot handle is still a 400 VALIDATION_FAILED, never a 500', async () => {
    const app = await buildTestApp({}, {}, (a) => {
      a.get('/test/validation-fallback', async () => {
        throw Object.assign(new Error('validation'), { validation: [zodIssue({ params: null })], validationContext: 'body' });
      });
    });
    try {
      const r = await app.inject({ method: 'GET', url: '/test/validation-fallback' });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().error.code, 'VALIDATION_FAILED');
      assert.equal(r.json().error.message, 'Invalid body');
      assert.equal(r.json().error.details[0].path, '/x');
    } finally {
      await app.close();
    }
  });
});
