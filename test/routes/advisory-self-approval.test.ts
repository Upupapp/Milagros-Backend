// Live test of the portal's Sakuna module, 24 Dec 2026 (B5.12, B5.19, F2.5): the Super Admin who wrote an advisory
// approved it with one press. The writer can still review it; another person approves.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { ManualClock } from '../../src/ports/clock.ts';
import { alertFixture } from '../alert-fixtures.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const checks = { audience: true, action: true, equivalence: true };

describe('Advisories: whoever wrote one cannot approve it', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let head: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-15T00:00:00.000Z') });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    head = bearer(await signIn(app, staff('mdrrmo-head')));
  });
  afterEach(() => app.close());
  const step = (as: Record<string, string>, path: string, action: 'review' | 'approve', version: number) =>
    call('POST', `${path}/${action}`, as, { client_uuid: randomUUID(), expected_version: version, checks, source: 'Sample check' });

  it('the writer, a Super Admin too, may review but not approve; another person approves', async () => {
    const f = await alertFixture(app, sa);
    const mine = await f.request('POST', '/staff/alert-advisories', { client_uuid: randomUUID(), content: f.content }, sa, 201);
    const path = `/staff/alert-advisories/${mine.advisory.id}`;
    assert.equal(mine.written_by_me, true);
    const reviewed = await step(sa, path, 'review', mine.advisory.version);
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    assert.equal(reviewed.json().advisory.state, 'In_review');
    const refused = await step(sa, path, 'approve', reviewed.json().advisory.version);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'ADVISORY_SELF_APPROVAL');
    assert.match(refused.json().error.message, /another person must approve/);
    const seen = await call('GET', path, head);
    assert.equal(seen.json().written_by_me, false);
    const approved = await step(head, path, 'approve', reviewed.json().advisory.version);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().advisory.state, 'Approved');
  });

  it('anyone else may still review and approve in one go (owner, 14 Dec 2026)', async () => {
    const f = await alertFixture(app, sa);
    assert.equal(f.initial.written_by_me, true, 'MDRRMO Staff 1 wrote it');
    assert.equal((await call('GET', f.path, sa)).json().written_by_me, false);
    const reviewed = await step(sa, f.path, 'review', f.bundle.advisory.version);
    assert.equal(reviewed.statusCode, 200, reviewed.body);
    const approved = await step(sa, f.path, 'approve', reviewed.json().advisory.version);
    assert.equal(approved.statusCode, 200, approved.body);
    assert.equal(approved.json().advisory.state, 'Approved');
  });

  it('whoever wrote the current wording is a writer too; an earlier editor no longer is', async () => {
    const f = await alertFixture(app, sa);
    const edit = async (as: Record<string, string>, version: number, body: string) => {
      const r = await call('PATCH', f.path, as, {
        client_uuid: randomUUID(),
        expected_version: version,
        content: { ...f.content, body },
        reason: 'Sample correction',
      });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    let b = await edit(head, f.bundle.advisory.version, 'Sample wording from the MDRRMO head');
    b = (await step(head, f.path, 'review', b.advisory.version)).json();
    const refused = await step(head, f.path, 'approve', b.advisory.version);
    assert.equal(refused.statusCode, 403, refused.body);
    assert.equal(refused.json().error.code, 'ADVISORY_SELF_APPROVAL');
    b = await edit(sa, b.advisory.version, 'Sample wording from the Super Admin');
    b = (await step(sa, f.path, 'review', b.advisory.version)).json();
    const approved = await step(head, f.path, 'approve', b.advisory.version);
    assert.equal(approved.statusCode, 200, approved.body);
  });
});
