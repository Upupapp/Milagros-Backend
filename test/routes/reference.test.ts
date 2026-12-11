import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import fixture from '../fixtures/app-status-labels.json' with { type: 'json' };
import { buildTestApp } from '../helpers.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { barangayId } from '../../src/modules/reference/barangay-ref.ts';

describe('reference routes', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildTestApp();
  });
  after(() => app.close());

  it('GET /api/v1/barangays returns the 27 barangays with PSA 2020 populations', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/barangays' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.items.length, 27);
    assert.equal(body.municipality.name, 'Milagros');
    const total = body.items.reduce((n: number, b: { population_2020: number }) => n + b.population_2020, 0);
    assert.equal(total, 57538, 'barangay populations add up to the municipal total');
    const calumpang = body.items.find((b: { name: string }) => b.name === 'Calumpang');
    assert.match(calumpang.id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'UUID v5');
    assert.equal(calumpang.id, barangayId('calumpang'), 'stable across seeds');
    delete calumpang.id;
    assert.deepEqual(calumpang, { code: 'calumpang', name: 'Calumpang', alt_name: 'Taisan', population_2020: 1954, hall_address: null });
  });

  it('GET /api/v1/statuses returns exactly the 17 canonical labels from app_status.dart, in order', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/statuses' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(
      body.statuses.map((s: { key: string; label: string }) => ({ key: s.key, label: s.label })),
      fixture.canonical,
    );
    assert.ok(!body.statuses.some((s: { label: string }) => s.label === 'Waiting Requirements'), 'mobile-only pending label is not served');
  });

  it('statuses carry isDone / allowsCitizenCancel from the mobile app', async () => {
    const { statuses } = (await app.inject({ method: 'GET', url: '/api/v1/statuses' })).json();
    const by = Object.fromEntries(statuses.map((s: { label: string }) => [s.label, s]));
    for (const done of ['Completed', 'Released', 'Rejected', 'Cancelled', 'Archived']) assert.equal(by[done].is_done, true, done);
    assert.equal(by['Approved'].is_done, false);
    assert.equal(by['Under Review'].allows_citizen_cancel, true);
    assert.equal(by['Mark to Release'].allows_citizen_cancel, false);
    assert.equal(by['Verified'].kind, 'account');
  });

  it('GET /api/v1/statuses publishes citizen_capability_requirements (Alignment §4a)', async () => {
    const { citizen_capability_requirements: req } = (await app.inject({ method: 'GET', url: '/api/v1/statuses' })).json();
    assert.equal(req.dokyu, 'Verified');
    assert.equal(req.tulong, 'Verified');
    assert.equal(req.sakuna_incident, 'Unverified', 'an unapproved citizen must still be able to report an emergency');
  });

  it('both routes are in the OpenAPI document', async () => {
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.ok(doc.paths['/api/v1/barangays'].get);
    assert.ok(doc.paths['/api/v1/statuses'].get);
    assert.ok(doc.components.schemas.Statuses);
  });
});

describe('file adapter through the app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'milagros-app-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('reference data and sequences survive a dev restart; reseeding on boot is idempotent', async () => {
    // One fixed clock for both boots: on the real clock a run across New Year (Manila) would restart the sequence.
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const a = await buildTestApp({ DATA_ADAPTER: 'file', DATA_DIR: dir }, { clock });
    assert.equal(await a.deps.refs.next('DR'), 'DOK-2026-0001');
    await a.close();

    const b = await buildTestApp({ DATA_ADAPTER: 'file', DATA_DIR: dir }, { clock });
    const res = await b.inject({ method: 'GET', url: '/api/v1/barangays' });
    assert.equal(res.json().items.length, 27, 'no duplicates after a second boot');
    assert.equal(await b.deps.refs.next('DR'), 'DOK-2026-0002');
    const ready = (await b.inject({ method: 'GET', url: '/api/v1/health/ready' })).json();
    assert.equal(ready.adapters.data, 'file');
    assert.equal(ready.checks.data, 'ok');
    await b.close();
  });
});
