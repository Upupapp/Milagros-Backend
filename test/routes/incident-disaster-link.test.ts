// Sakuna step 6 (Kim, 20 Nov 2026): link an incident report to a disaster from the incident list without sending it
// back to "received". Sample reports and disasters only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';
import { commandFixture } from '../command-fixtures.ts';

describe('Sakuna step 6: linking an incident report to a disaster', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: Record<string, string>;
  let eventId: string;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    const made = await call('POST', '/staff/disasters', sa, {
      client_uuid: randomUUID(),
      name: 'Sample typhoon',
      hazard: 'typhoon',
      level: 'signal_3',
      state: 'active',
      started_on: '2026-11-19',
      source: 'Sample bulletin',
    });
    assert.equal(made.statusCode, 201, made.body);
    eventId = made.json().id;
  });
  afterEach(() => app.close());

  it('a dispatched report is linked and unlinked; its phase, triage and resident updates stay', async () => {
    const f = await commandFixture(app, sa, 'dispatched');
    const before = f.bundle.incident;
    assert.equal(before.phase, 'dispatched');
    const linked = await call('POST', `${f.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: before.version,
      event_id: eventId,
    });
    assert.equal(linked.statusCode, 200, linked.body);
    const after = linked.json().incident;
    assert.equal(after.event_id, eventId);
    assert.equal(after.phase, 'dispatched');
    assert.deepEqual(after.triage, before.triage);
    assert.equal(after.public_updates.length, before.public_updates.length, 'the resident sees no new status line');
    const history = (await call('GET', `${f.path}/history`, sa)).json().items;
    assert.ok(history.some((h: { action: string; source: string }) => h.action === 'link' && h.source === 'Linked to a disaster'));
    // The list filters by disaster, and "none" lists reports not linked to one.
    const inDisaster = (await call('GET', `/staff/command-incidents?event_id=${eventId}`, sa))
      .json()
      .items.map((i: { id: string }) => i.id);
    assert.ok(inDisaster.includes(after.id));
    const unlinkedBefore = (await call('GET', '/staff/command-incidents?event_id=none', sa)).json().items.map((i: { id: string }) => i.id);
    assert.ok(!unlinkedBefore.includes(after.id));
    const cleared = await call('POST', `${f.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: after.version,
      event_id: null,
      reason: 'Sample: not part of the typhoon',
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(cleared.json().incident.event_id, null);
    assert.equal(cleared.json().incident.phase, 'dispatched');
    const unlinked = (await call('GET', '/staff/command-incidents?event_id=none', sa)).json().items.map((i: { id: string }) => i.id);
    assert.ok(unlinked.includes(after.id));
    // The Incident reports register takes the same filter; older-app reports are never linked, so "none" keeps them.
    const reg = await call('GET', '/staff/incident-register?event_id=none', sa);
    assert.equal(reg.statusCode, 200, reg.body);
    assert.ok(reg.json().items.some((i: { id: string }) => i.id === after.id));
    assert.equal(reg.json().sources.legacy.data?.excluded_by_filter, false);
    await call('POST', `${f.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: cleared.json().incident.version,
      event_id: eventId,
    });
    const regIn = (await call('GET', `/staff/incident-register?event_id=${eventId}`, sa)).json();
    assert.deepEqual(
      regIn.items.map((i: { id: string }) => i.id),
      [after.id],
    );
    assert.equal(regIn.sources.legacy.data?.excluded_by_filter, true);
  });

  it('changing only the disaster in an edit no longer re-opens review; a stale version or unknown disaster is refused', async () => {
    const f = await commandFixture(app, sa, 'validated');
    const inc = f.bundle.incident;
    const edited = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: inc.version,
      data: inc.assessment,
      reason: 'Sample: part of the typhoon',
      event_id: eventId,
    });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(edited.json().incident.phase, 'validated');
    assert.equal(
      (await call('POST', `${f.path}/disaster`, sa, { client_uuid: randomUUID(), expected_version: inc.version, event_id: null })).json()
        .error.code,
      'VERSION_CONFLICT',
    );
    const unknown = await call('POST', `${f.path}/disaster`, sa, {
      client_uuid: randomUUID(),
      expected_version: edited.json().incident.version,
      event_id: randomUUID(),
    });
    assert.equal(unknown.statusCode, 404, unknown.body);
  });
});
