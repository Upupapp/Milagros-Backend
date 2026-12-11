// E2E-1 regression fixes (E2E-FINDINGS.md, E2E-1): programme offices that resolve by name (E2E1-04), field-named
// messages on the evacuee assistance form (E2E1-06). Synthetic accounts only.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { liveDefinition } from '../../src/modules/catalog/service.ts';
import { resolveOfficeLabel } from '../../src/modules/reference/offices.ts';
import { RULES } from '../../src/modules/relief-rules/schemas.ts';
import { randomUUID } from 'node:crypto';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { ruleFixture } from '../relief-rules-fixtures.ts';

describe('E2E-1 backend fixes', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildDemoApp();
  });
  afterEach(() => app.close());

  it('E2E1-06: the evacuee assistance form names the empty field, as the portal labels it', async () => {
    const sa = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const post = (fields: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/staff/evacuation-families/${randomUUID()}/assistance`,
        headers: sa,
        payload: { client_uuid: randomUUID(), expected_version: 1, fields },
      });
    const ok = {
      kind: 'Synthetic food pack',
      provider: 'Synthetic MSWDO team',
      occurred_at: '2026-11-09T01:00:00+08:00',
      follow_up: 'Synthetic follow-up',
      citizen_summary: '',
      private_note: '',
    };
    for (const [field, label] of [
      ['kind', 'Assistance kind'],
      ['provider', 'Recorded provider'],
      ['follow_up', 'Required follow-up'],
    ] as const) {
      const r = await post({ ...ok, [field]: '   ' });
      assert.equal(r.statusCode, 400, r.body);
      const e = r.json().error;
      assert.equal(e.code, 'VALIDATION_FAILED');
      assert.ok(
        e.details.some((d: { path: string; message: string }) => d.path === `/fields/${field}` && d.message === `${label} is required`),
        JSON.stringify(e.details),
      );
      assert.match(e.message, new RegExp(`${label} is required`));
      assert.ok(!/Too small/.test(r.body));
    }
    const when = await post({ ...ok, occurred_at: '' });
    assert.match(when.json().error.details[0].message, /Performed at/);
    const long = await post({ ...ok, private_note: 'x'.repeat(4001) });
    assert.match(long.json().error.details[0].message, /Private staff note must be at most 4000 characters/);
  });

  it('E2E1-04: programme office labels resolve to the office directory, never by guessing', async () => {
    const { store } = app.deps;
    const key = async (label: string) => (await resolveOfficeLabel(store, label))?.key ?? null;
    assert.equal(await key('Municipal Social Welfare and Development Office'), 'mswdo', 'exact name');
    assert.equal(await key('MDRRMO'), 'mdrrmo', 'key');
    assert.equal(await key('Office of the Municipal Mayor'), 'mayor');
    assert.equal(await key('Municipal Disaster Risk Reduction and Management Office'), 'mdrrmo');
    assert.equal(await key('Municipal Public Employment Service Office'), 'peso');
    assert.equal(await key('Office for Senior Citizens Affairs'), null, 'not in the directory: not guessed');
    assert.equal(await key('Office'), null);
    for (const svc of await store.repo(C.services).all({ kind: 'tulong' })) {
      const def = await liveDefinition(store, svc);
      if (def && svc.key !== 'tulong_pension') assert.ok(await resolveOfficeLabel(store, def.office), `${svc.key}: ${def.office}`);
    }
  });

  it('E2E1-04: the programme rule list stays up when one programme office is not in the directory', async () => {
    const f = await ruleFixture(app);
    // Like the MSWDO Head: every Tulong programme, the overall assignment and the MSWDO office (synthetic grant, Q-01).
    const all = (await app.deps.store.repo(C.services).all({ kind: 'tulong' })).filter((s) => s.published_version !== null);
    const items = Object.fromEntries(all.map((s) => [s.item, ['View', 'Approve']]));
    await f.okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['relief-and-logistics'], items: { 'Relief & logistics': ['View', 'Approve relief'] } },
        tulong: { subs: ['programs', 'applications'], items },
      },
    });
    const head = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const r = await f.call('GET', `/staff/relief-program-rule-context?contract=${RULES}&limit=20`, head);
    assert.equal(r.statusCode, 200, r.body);
    const rows = r.json().items as Array<{
      program: { key: string };
      can_open: { allowed: boolean; reasons: Array<{ code: string; detail: string }> };
    }>;
    const medical = rows.find((x) => x.program.key === 'tulong_medical');
    assert.equal(medical?.can_open.allowed, true);
    const pension = rows.find((x) => x.program.key === 'tulong_pension');
    assert.ok(pension, JSON.stringify(rows.map((x) => x.program.key)));
    assert.equal(pension.can_open.allowed, false);
    assert.equal(pension.can_open.reasons[0]!.code, 'RULE_OFFICE_SOURCE_UNAVAILABLE');
    assert.match(pension.can_open.reasons[0]!.detail, /Office for Senior Citizens Affairs/);
    assert.ok(!rows.some((x) => x.program.key === 'tulong_tupad'), 'a programme of an office they are not assigned to is not listed');
    const one = await f.call('GET', `/staff/relief-programs/tulong_pension/rules?contract=${RULES}`, head);
    assert.equal(one.statusCode, 503);
    assert.equal(one.json().error.code, 'RULE_OFFICE_SOURCE_UNAVAILABLE');
    assert.deepEqual(one.json().error.details, { office: 'Office for Senior Citizens Affairs' });
  });
});
