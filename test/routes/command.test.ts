import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn, NICANOR, PERLITA, multipart } from '../helpers.ts';
import { caller, staff, uploadAs } from '../request-helpers.ts';
import { commandData, commandFixture, commandReviewer, resourceData } from '../command-fixtures.ts';
import { retentionSweep } from '../../src/modules/retention/sweep.ts';
import { unzip } from '../../src/lib/zip.ts';
import { CHILD_TIMEOUT_MS } from '../timeouts.ts';
import { addSampleResponder, SAMPLE_RESPONDER } from '../../scripts/add-sample-responder.ts';

describe('BE-S03 command and citizen lifecycle', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  let other: Record<string, string>;
  let viewer: Record<string, string>;
  let call: ReturnType<typeof caller>;
  let clock: ManualClock;
  beforeEach(async () => {
    clock = new ManualClock('2026-10-15T00:00:00.000Z');
    app = await buildDemoApp({}, { clock });
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
    other = bearer(await signIn(app, NICANOR));
    viewer = bearer(await signIn(app, staff('viewer')));
  });
  afterEach(() => app.close());
  async function grant(actions: string[], scope: 'lgu' | string[] = 'lgu') {
    const r = await call('PUT', '/staff/users/viewer/grants', sa, {
      scope,
      tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': actions } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  async function assign(person: string, office_ids: string[], event_ids?: string[] | null) {
    const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: person });
    const r = await call('PUT', `/staff/command-office-access/${person}`, sa, {
      expected_version: old?.version ?? 0,
      office_ids,
      ...(event_ids === undefined ? {} : { event_ids }),
    });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  it('shares one canonical incident ID, stable intake UUID and citizen-safe ownership/tracking', async () => {
    const f = await commandFixture(app, sa);
    assert.equal((await app.deps.store.repo(C.incidents).require(f.own.id)).command_managed, true);
    assert.equal((await call('GET', `/citizen/command-reports/${f.own.id}`, other)).statusCode, 403);
    assert.equal((await call('GET', f.path)).statusCode, 401);
    assert.equal((await call('GET', f.path, f.citizen)).statusCode, 403);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    let r = await call('POST', '/citizen/command-reports', f.citizen, f.body);
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().id, f.own.id);
    r = await call('POST', '/citizen/command-reports', f.citizen, { ...f.body, data: { ...f.body.data, title: 'Different payload' } });
    assert.equal(r.statusCode, 409, r.body);
    const own = await call('GET', `/citizen/command-reports/${f.own.id}`, f.citizen);
    assert.ok(!own.body.includes('triage'));
    assert.ok(!own.body.includes('reporter'));
    assert.equal(own.json().delivery, 'server_received');
    assert.equal(
      (await call('POST', `${f.path}/verify`, f.citizen, { client_uuid: randomUUID(), expected_version: 1, triage: f.triage })).statusCode,
      403,
    );
    assert.equal((await call('GET', `/staff/incidents/${f.own.id}`, sa)).statusCode, 409);
    assert.equal(
      (await call('POST', `/staff/incidents/${f.own.id}/transition`, sa, { to: 'Closed', remarks: 'Bypass attempt' })).statusCode,
      409,
    );
    assert.equal((await call('GET', '/staff/incidents', sa)).json().items.length, 0);
  });
  it('keeps reported counts/location uncertainty separate and invalidates changed/reverted reviewed content', async () => {
    const f = await commandFixture(app, sa, 'validated');
    assert.equal(f.bundle.incident.assessment.people, null);
    assert.equal(f.bundle.incident.assessment.households, 0);
    assert.equal(f.own.reported.location.mode, 'manual');
    let r = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      data: { ...f.bundle.incident.assessment, people: 0 },
      reason: 'Correct reported count',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.phase, 'received');
    assert.equal(r.json().incident.verified_revision, null);
    r = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().incident.version,
      data: f.bundle.incident.assessment,
      reason: 'Restore original text after review',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.verified_revision, null);
    // Staff type a place themselves, so a phone position without its details is a slip to correct.
    const bad = commandData();
    bad.location.mode = 'device_approximate';
    r = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().incident.version,
      data: bad,
      reason: 'Position without its details',
    });
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'DEVICE_LOCATION_EVIDENCE');
  });
  it('never refuses a report or SOS because the phone clock runs fast; the position is kept with the time it was received', async () => {
    const f = await commandFixture(app, sa);
    const position = {
      mode: 'device_approximate' as const,
      description: 'Tawad: phone location',
      lat: 12.2181,
      lng: 123.5101,
      accuracy_m: 18,
    };
    const sos = (observed_at: string) => ({
      client_uuid: randomUUID(),
      event_id: null,
      data: { ...commandData(), type: 'sos' as const, location: { ...position, observed_at } },
    });
    const received = clock.now().toISOString();
    for (const fast of [1, 3 * 60_000, 3 * 3_600_000]) {
      const body = sos(new Date(clock.now().getTime() + fast).toISOString());
      const own = await call('POST', '/citizen/command-reports', f.citizen, body);
      assert.equal(own.statusCode, 201, `${fast} ms fast: ${own.body}`);
      const seen = (await call('GET', `/staff/command-incidents/${own.json().id}`, sa)).json().incident;
      assert.deepEqual(seen.assessment.location, { ...position, observed_at: received });
      assert.deepEqual(seen.intake.location, { ...position, observed_at: received });
      // The answer was lost and the app sends the same report again a minute later: still one report.
      clock.advance(60_000);
      const again = await call('POST', '/citizen/command-reports', f.citizen, body);
      assert.equal(again.statusCode, 201, again.body);
      assert.equal(again.json().id, own.json().id);
      clock.set(received);
    }
    // A clock that runs slow, or an old last known position, keeps its own time.
    const old = await call('POST', '/citizen/command-reports', f.citizen, sos('2026-10-13T20:00:00.000Z'));
    assert.equal(old.json().reported.location.observed_at, '2026-10-13T20:00:00.000Z');
    // Staff type the time themselves, so a future one is still a slip to correct.
    const typed = await call('PATCH', f.path, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      data: { ...f.bundle.incident.assessment, location: { ...position, observed_at: '2026-10-15T03:00:00.000Z' } },
      reason: 'Add the phone location',
    });
    assert.equal(typed.statusCode, 400);
    assert.equal(typed.json().error.code, 'LOCATION_FUTURE');
  });
  describe('a phone position that can’t be used, as the app versions before 25 Dec 2026 send it', () => {
    const phone = {
      mode: 'device_approximate',
      description: 'Tawad: Near the chapel',
      lat: 12.2181,
      lng: 123.5101,
      accuracy_m: 18,
      observed_at: '2026-10-14T23:59:00.000Z',
    };
    const report = (type: 'sos' | 'rescue', location: object) => ({
      client_uuid: randomUUID(),
      event_id: null,
      data: { ...commandData(), type, location },
    });
    const without = (key: keyof typeof phone) => Object.fromEntries(Object.entries(phone).filter(([k]) => k !== key));
    const none = { lat: null, lng: null, accuracy_m: null, observed_at: null };
    const unusable: Array<[string, object]> = [
      ['latitude out of range', { ...phone, lat: 91 }],
      ['longitude out of range', { ...phone, lng: -200 }],
      ['latitude only', { ...phone, lng: null }],
      ['longitude missing', without('lng')],
      ['no time', { ...phone, observed_at: null }],
      ['a time that is not one', { ...phone, observed_at: 'yesterday' }],
      ['nothing but the mode', { ...phone, ...none }],
    ];

    it('drops only an impossible accuracy and keeps the position; staff can still correct the report', async () => {
      const f = await commandFixture(app, sa);
      for (const type of ['sos', 'rescue'] as const)
        for (const accuracy_m of [0, -1, 250_000, null]) {
          const body = report(type, { ...phone, accuracy_m });
          const own = await call('POST', '/citizen/command-reports', f.citizen, body);
          assert.equal(own.statusCode, 201, `${type} ${accuracy_m}: ${own.body}`);
          assert.deepEqual(own.json().reported.location, { ...phone, accuracy_m: null });
          const again = await call('POST', '/citizen/command-reports', f.citizen, body);
          assert.equal(again.json().id, own.json().id, 'the same report sent again is still one report');
          const seen = (await call('GET', `/staff/command-incidents/${own.json().id}`, sa)).json().incident;
          const edited = await call('PATCH', `/staff/command-incidents/${own.json().id}`, sa, {
            client_uuid: randomUUID(),
            expected_version: seen.version,
            data: { ...seen.assessment, people: 3 },
            reason: 'Count confirmed by phone',
          });
          assert.equal(edited.statusCode, 200, edited.body);
          assert.deepEqual(edited.json().incident.assessment.location, { ...phone, accuracy_m: null });
        }
    });

    it('saves the report without a position that can’t be used, and staff see that the phone location was unavailable', async () => {
      const f = await commandFixture(app, sa);
      for (const type of ['sos', 'rescue'] as const)
        for (const [name, location] of unusable) {
          const body = report(type, location);
          const own = await call('POST', '/citizen/command-reports', f.citizen, body);
          assert.equal(own.statusCode, 201, `${type}, ${name}: ${own.body}`);
          const kept = { ...none, mode: 'unavailable', description: phone.description };
          assert.deepEqual(own.json().reported.location, kept, `${type}, ${name}`);
          const again = await call('POST', '/citizen/command-reports', f.citizen, body);
          assert.equal(again.json().id, own.json().id, 'the same report sent again is still one report');
          const seen = (await call('GET', `/staff/command-incidents/${own.json().id}`, sa)).json();
          assert.deepEqual(seen.incident.assessment.location, kept);
          const created = await app.deps.store.repo(C.commandHistory).findOne({ incident_id: own.json().id, action: 'create' });
          assert.match(created!.source, /could not be used/);
          const incident = await app.deps.store.repo(C.incidents).require(own.json().id);
          assert.deepEqual([incident.lat, incident.lng], [null, null]);
        }
    });

    it('asks for a place when that position was all the report had, but never from an SOS', async () => {
      const f = await commandFixture(app, sa);
      for (const text of ['Resident-confirmed device location', "Phone's location", "Phone's last known location"])
        for (const [name, location] of unusable) {
          const only = { ...location, description: `Tawad: ${text}` };
          const asked = await call('POST', '/citizen/command-reports', f.citizen, report('rescue', only));
          assert.equal(asked.statusCode, 400, `${text}, ${name}`);
          assert.equal(asked.json().error.code, 'REPORT_PLACE_REQUIRED');
          assert.equal(asked.json().error.details.field, 'location');
          const sos = await call('POST', '/citizen/command-reports', f.citizen, report('sos', only));
          assert.equal(sos.statusCode, 201, `${text}, ${name}: ${sos.body}`);
          assert.deepEqual(sos.json().reported.location, { ...none, mode: 'unavailable', description: 'Tawad: Exact place not known' });
        }
      // The same words with a usable position are left as they are.
      const usable = { ...phone, description: "Tawad: Phone's location" };
      const own = await call('POST', '/citizen/command-reports', f.citizen, report('rescue', usable));
      assert.equal(own.statusCode, 201, own.body);
      assert.deepEqual(own.json().reported.location, usable);
    });

    it('drops position details sent with a typed place or a refused location permission', async () => {
      const f = await commandFixture(app, sa);
      const typed = { ...phone, mode: 'manual', observed_at: null };
      for (const [sent, lat, lng] of [
        [typed, phone.lat, phone.lng],
        [{ ...typed, lng: null }, null, null],
        [{ ...typed, mode: 'denied' }, null, null],
        [{ ...typed, mode: 'unavailable' }, null, null],
      ] as const) {
        const own = await call('POST', '/citizen/command-reports', f.citizen, report('rescue', sent));
        assert.equal(own.statusCode, 201, `${sent.mode}: ${own.body}`);
        assert.deepEqual(own.json().reported.location, { ...sent, lat, lng, accuracy_m: null });
      }
    });
  });
  it('runs verified dispatch/response/independent closure and releases resources with unknown readiness', async () => {
    const f = await commandFixture(app, sa, 'closure_review');
    const body = {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      decision: 'approve',
      reason: 'Review',
      evidence_attested: true,
      evidence_digest: f.bundle.evidence_digest,
    };
    assert.equal((await call('POST', `${f.path}/review`, sa, body)).statusCode, 403);
    await f.request('PUT', '/staff/users/viewer/grants', {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': ['View', 'Close'] } } },
    });
    await f.request('PUT', '/staff/command-office-access/viewer', { expected_version: 0, office_ids: [f.office.id] });
    const r = await call('POST', `${f.path}/review`, viewer, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.phase, 'closed');
    const resource = await app.deps.store.repo(C.commandResources).require(f.resource.id);
    assert.equal(resource.reserved_quantity, 0);
    assert.equal(resource.readiness, null);
    assert.equal((await app.deps.store.repo(C.commandPersonReservations).find({ where: { incident_id: f.own.id } })).length, 0);
    // E2E 10 Dec 2026: the resource history names the incident it was sent to and released from, by id and IR- reference.
    const history = await call('GET', `/staff/command-resources/${f.resource.id}/history?limit=50`, sa);
    assert.equal(history.statusCode, 200, history.body);
    const rows = history.json().items as Array<{ action: string; incident_id?: string | null; incident_ref?: string | null }>;
    const moves = rows.filter((h) => /^(allocated|released):/.test(h.action));
    assert.deepEqual(moves.map((h) => [h.action.split(':')[0], h.incident_id, h.incident_ref]).sort(), [
      ['allocated', f.own.id, f.own.ref],
      ['released', f.own.id, f.own.ref],
    ]);
    assert.match(f.own.ref, /^IR-\d{4}-\d{4,}$/);
    assert.ok(
      rows.filter((h) => !moves.includes(h)).every((h) => !('incident_id' in h) && !('incident_ref' in h)),
      'other rows are unchanged',
    );
    const own = await call('GET', `/citizen/command-reports/${f.own.id}`, f.citizen);
    assert.equal(own.json().phase, 'closed');
    assert.equal(own.json().staff_validation, 'closed_reviewed');
    assert.ok(!own.body.includes('Private synthetic'));
    const legacy = (await call('GET', '/citizen/incidents', f.citizen)).json().items.find((i: { id: string }) => i.id === f.own.id);
    assert.equal(legacy.status, 'Closed');
    assert.ok(legacy.history.every((h: { remarks: null }) => h.remarks === null));
  });
  it('BE-01: looks up only my own saved command by client_uuid; a refused, unknown or other person’s command is not found', async () => {
    const f = await commandFixture(app, sa, 'closure_review');
    const lookup = (uuid: string, headers?: Record<string, string>) => call('GET', `/staff/command-commands/${uuid}`, headers);
    const review = {
      expected_version: f.bundle.incident.version,
      decision: 'approve',
      reason: 'Review',
      evidence_attested: true,
      evidence_digest: f.bundle.evidence_digest,
    };
    // The proposer's own review is refused (a different reviewer is required): nothing was saved.
    const refused = randomUUID();
    assert.equal((await call('POST', `${f.path}/review`, sa, { ...review, client_uuid: refused })).statusCode, 403);
    let r = await lookup(refused, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(r.json(), { found: false });
    assert.equal(r.headers['cache-control'], 'no-store');
    // Another reviewer's review is saved and is found by that reviewer only.
    await grant(['View', 'Close']);
    await assign('viewer', [f.office.id]);
    const saved = randomUUID();
    const done = await call('POST', `${f.path}/review`, viewer, { ...review, client_uuid: saved });
    assert.equal(done.statusCode, 200, done.body);
    r = await lookup(saved, viewer);
    assert.equal(r.statusCode, 200, r.body);
    const stored = await app.deps.store.repo(C.commandCommands).findOne({ client_uuid: saved });
    assert.deepEqual(r.json(), {
      found: true,
      result_kind: 'case',
      result_id: f.own.id,
      incident_id: f.own.id,
      created_at: stored!.created_at,
    });
    assert.deepEqual((await lookup(saved, sa)).json(), { found: false });
    // The resident's own report client_uuid is the resident's command, not a staff person's.
    assert.deepEqual((await lookup(f.body.client_uuid, sa)).json(), { found: false });
    assert.deepEqual((await lookup(randomUUID(), sa)).json(), { found: false });
    // A resource command has no incident.
    const resourceUuid = randomUUID();
    const resource = await call('POST', '/staff/command-resources', sa, {
      client_uuid: resourceUuid,
      ...resourceData(f.office.id, f.bundle.incident.barangay_id),
    });
    assert.equal(resource.statusCode, 201, resource.body);
    r = await lookup(resourceUuid, sa);
    assert.equal(r.json().found, true, r.body);
    assert.equal(r.json().result_kind, 'resource');
    assert.equal(r.json().result_id, resource.json().id);
    assert.equal(r.json().incident_id, null);
    // No sign-in, a resident's sign-in and a malformed uuid.
    r = await lookup(saved);
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().error.code, 'UNAUTHORIZED');
    r = await lookup(f.body.client_uuid, f.citizen);
    assert.equal(r.statusCode, 403);
    assert.equal(r.json().error.code, 'STAFF_ONLY');
    r = await lookup('not-a-uuid', sa);
    assert.equal(r.statusCode, 400);
    assert.equal(r.json().error.code, 'VALIDATION_FAILED');
  });
  it('retains private original bytes and immediately enforces dedicated office/owner scope', async () => {
    const f = await commandFixture(app, sa);
    const file = await app.deps.store.repo(C.files).require(await uploadAs(app, f.citizen, 'command_citizen_evidence'));
    const create = { client_uuid: randomUUID(), event_id: null, data: { ...commandData(), evidence_ids: [file.id] } };
    const own = await call('POST', '/citizen/command-reports', f.citizen, create);
    assert.equal(own.statusCode, 201, own.body);
    const path = `/citizen/command-reports/${own.json().id}/evidence/${file.id}/raw`;
    assert.equal((await call('GET', path, f.citizen)).statusCode, 200);
    assert.equal((await call('GET', path, other)).statusCode, 403);
    assert.equal((await call('GET', `/files/${file.id}/url`, f.citizen)).statusCode, 403);
    assert.equal((await call('DELETE', `/files/${file.id}`, f.citizen)).statusCode, 409);
    const metadata = (await call('GET', `/citizen/command-reports/${own.json().id}/evidence`, f.citizen)).json();
    assert.equal(metadata.evidence[0].sha256, file.sha256);
    assert.equal(metadata.evidence[0].representation, 'original');
  });
  it('prevents atomic resource/person double allocation and preserves the losing incident', async () => {
    const a = await commandFixture(app, sa, 'dispatched');
    const b = await commandFixture(app, sa, 'validated');
    const selected = await app.deps.store.repo(C.commandResources).require(a.resource.id);
    const r = await call('POST', `${b.path}/dispatch`, sa, {
      client_uuid: randomUUID(),
      expected_version: b.bundle.incident.version,
      resources: [{ resource_id: selected.id, expected_version: selected.version, quantity: 1 }],
      lead_person_id: 'sa',
      instructions: 'Conflict attempt',
      suitability_attested: true,
      proposed_destination: '',
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal((await app.deps.store.repo(C.commandCases).require(b.own.id)).phase, 'validated');
    assert.equal((await app.deps.store.repo(C.commandResources).require(selected.id)).reserved_quantity, 1);
  });
  it('E2E 10 Dec 2026 (flow 05): says which incident holds a busy unit or responder, instead of "readiness missing or expired"', async () => {
    const a = await commandFixture(app, sa, 'dispatched');
    const b = await commandFixture(app, sa, 'validated');
    const ref = (await app.deps.store.repo(C.commandCases).require(a.own.id)).ref;
    const lead = a.resource.lead_person_id;
    // The deployed unit itself.
    let r = await call('GET', `/staff/command-resources/${a.resource.id}`, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().reason, 'allocated_to_incident');
    assert.equal(r.json().available_quantity, 0);
    assert.deepEqual(r.json().allocated_to, [{ incident_id: a.own.id, reference: ref, unit_reserved: true, responder_person_ids: [lead] }]);
    // Another team, freshly inspected, whose lead is the responder deployed on the first incident.
    const team = await b.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(b.office.id, b.bundle.incident.barangay_id, lead),
    });
    const ready = await b.request('POST', `/staff/command-resources/${team.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: team.version,
      readiness: {
        state: 'available',
        source: 'Synthetic inspection',
        checked_at: clock.now().toISOString(),
        expires_at: new Date(clock.now().getTime() + 3600000).toISOString(),
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    r = await call('GET', `/staff/command-resources/${team.id}`, sa);
    assert.equal(r.json().readiness_current, true);
    assert.equal(r.json().reason, 'allocated_to_incident');
    assert.equal(r.json().available_quantity, 0);
    assert.deepEqual(r.json().allocated_to, [
      { incident_id: a.own.id, reference: ref, unit_reserved: false, responder_person_ids: [lead] },
    ]);
    const listed = (await call('GET', `/staff/command-resources?barangay_id=${b.bundle.incident.barangay_id}`, sa))
      .json()
      .items.find((i: { resource: { id: string } }) => i.resource.id === team.id);
    assert.equal(listed.reason, 'allocated_to_incident');
    // Dispatching it anyway names the incident that holds the responder.
    r = await call('POST', `${b.path}/dispatch`, sa, {
      client_uuid: randomUUID(),
      expected_version: b.bundle.incident.version,
      resources: [{ resource_id: team.id, expected_version: ready.version, quantity: 1 }],
      lead_person_id: lead,
      instructions: 'Conflict attempt',
      suitability_attested: true,
      proposed_destination: '',
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'RESPONDER_ALREADY_ALLOCATED');
    assert.ok(r.json().error.message.includes(ref), r.json().error.message);
    const held = [{ incident_id: a.own.id, reference: ref, unit_reserved: false, responder_person_ids: [lead] }];
    assert.deepEqual(r.json().error.details, { person_id: lead, incident_id: a.own.id, reference: ref, allocated_to: held });
    // Once its readiness has expired too, the allocation is still what both the options and the refusal report first.
    clock.advance(2 * 3600000);
    r = await call('GET', `/staff/command-resources/${team.id}`, sa);
    assert.equal(r.json().readiness_current, false);
    assert.equal(r.json().reason, 'allocated_to_incident');
    assert.deepEqual(r.json().allocated_to, held);
    r = await call('POST', `${b.path}/dispatch`, sa, {
      client_uuid: randomUUID(),
      expected_version: b.bundle.incident.version,
      resources: [{ resource_id: team.id, expected_version: ready.version, quantity: 1 }],
      lead_person_id: lead,
      instructions: 'Conflict attempt after expiry',
      suitability_attested: true,
      proposed_destination: '',
    });
    assert.equal(r.json().error.code, 'RESPONDER_ALREADY_ALLOCATED', r.body);
    assert.ok(r.json().error.message.includes(ref), r.json().error.message);
    // A free unit lists nothing and keeps its readiness reason.
    const idle = await b.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(b.office.id, b.bundle.incident.barangay_id),
    });
    r = await call('GET', `/staff/command-resources/${idle.id}`, sa);
    assert.deepEqual(r.json().allocated_to, []);
    assert.equal(r.json().reason, 'readiness_missing_or_expired');
  });
  it('live test S2.39 (25 Dec 2026): a team that does not serve the barangay can still be sent, with the reason kept', async () => {
    const b = await commandFixture(app, sa, 'validated');
    const here = b.bundle.incident.barangay_id as string;
    const elsewhere = (await app.deps.store.repo(C.barangays).find({ limit: 100 })).find((x) => x.id !== here);
    assert(elsewhere);
    const team = await b.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(b.office.id, elsewhere.id),
    });
    const ready = await b.request('POST', `/staff/command-resources/${team.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: team.version,
      readiness: {
        state: 'available',
        source: 'Synthetic inspection',
        checked_at: clock.now().toISOString(),
        expires_at: new Date(clock.now().getTime() + 3600000).toISOString(),
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    // Not among the serving units; listed under the other units.
    const ids = (r: { json: () => { items: Array<{ resource: { id: string; barangay_ids: string[] } }> } }) =>
      r.json().items.map((i) => i.resource.id);
    assert.ok(!ids(await call('GET', `/staff/command-resources?barangay_id=${here}`, sa)).includes(team.id));
    const others = await call('GET', `/staff/command-resources?barangay_id=${here}&area=other&limit=50`, sa);
    assert.equal(others.statusCode, 200, others.body);
    assert.ok(ids(others).includes(team.id));
    assert.ok(
      others.json().items.every((i: { resource: { barangay_ids: string[] } }) => !i.resource.barangay_ids.includes(here)),
      'no serving unit among the others',
    );
    const dispatch = (headers: Record<string, string>, extra: object = {}) =>
      call('POST', `${b.path}/dispatch`, headers, {
        client_uuid: randomUUID(),
        expected_version: b.bundle.incident.version,
        resources: [{ resource_id: team.id, expected_version: ready.version, quantity: 1, ...extra }],
        lead_person_id: 'sa',
        instructions: 'Nearest team to the road accident',
        suitability_attested: true,
        proposed_destination: '',
      });
    // Without a reason: the same refusal as before, now saying why and how to go on.
    let r = await dispatch(sa);
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'RESOURCE_NOT_AVAILABLE');
    assert.deepEqual(r.json().error.details, { resource_id: team.id, reason: 'outside_area' });
    assert.equal((await dispatch(sa, { outside_area_reason: '   ' })).statusCode, 400);
    // A dispatcher with some barangays still reaches only units that serve one of theirs (access rules unchanged).
    await grant(['View', 'Dispatch'], [b.bundle.incident.barangay]);
    await assign('viewer', [b.office.id]);
    const scoped = await call('GET', `/staff/command-resources?barangay_id=${here}&area=other&limit=50`, viewer);
    assert.equal(scoped.statusCode, 200, scoped.body);
    assert.ok(!ids(scoped).includes(team.id));
    assert.equal((await dispatch(viewer, { outside_area_reason: 'Nearest available team' })).statusCode, 403);
    assert.equal(await app.deps.store.repo(C.commandAssignments).count({ incident_id: b.own.id }), 0);
    // With the reason: sent, and the reason stays with the dispatch and in the incident's history.
    r = await dispatch(sa, { outside_area_reason: 'Nearest available team; none serves this barangay' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.phase, 'dispatched');
    const assignment = await app.deps.store.repo(C.commandAssignments).require(r.json().incident.active_assignment_id);
    assert.deepEqual(assignment.outside_area, [{ resource_id: team.id, reason: 'Nearest available team; none serves this barangay' }]);
    const listed = await call('GET', `${b.path}/assignments`, sa);
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().items[0].outside_area[0].reason, 'Nearest available team; none serves this barangay');
    const history = await app.deps.store.repo(C.commandHistory).find({ where: { incident_id: b.own.id, action: 'dispatch' } });
    assert.ok(history.some((h) => h.source.includes('Nearest available team')));
  });
  it('E2E 10 Dec 2026 (flow 05): the sample responder script adds a second responder, so a team can be sent while the first is out', async () => {
    const a = await commandFixture(app, sa, 'dispatched');
    const b = await commandFixture(app, sa, 'validated');
    const store = app.deps.store;
    const audits = async () => (await store.repo(C.auditLog).find({})).length;
    const before = await audits();
    // A dry run says what it would write and writes nothing.
    const dry = await store.read((tx) => addSampleResponder(tx, true));
    assert.equal(dry.written.length, 2);
    assert.equal(await store.repo(C.staffProfiles).findOne({ person_id: SAMPLE_RESPONDER.person_id }), null);
    // The real run writes the person and the MDRRMO office access, with one system audit row each; a second run is a no-op.
    const wrote = await store.run((tx) => addSampleResponder(tx, false));
    assert.equal(wrote.written.length, 2);
    assert.equal(wrote.office_id, b.office.id);
    assert.equal(await audits(), before + 2);
    assert.deepEqual((await store.run((tx) => addSampleResponder(tx, false))).written, []);
    assert.equal(await audits(), before + 2);
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: SAMPLE_RESPONDER.person_id }))!;
    assert.equal(profile.display_name, 'Sample Responder Two (test)');
    assert.equal(profile.super_admin, false);
    assert.equal((await store.repo(C.staffGrants).find({ where: { staff_id: profile.id } })).length, 0);
    // The team created for them through the API can be sent while the first responder is still deployed elsewhere.
    const team = await b.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(b.office.id, b.bundle.incident.barangay_id, SAMPLE_RESPONDER.person_id),
      name: 'Sample Rescue Team Two (test)',
    });
    const ready = await b.request('POST', `/staff/command-resources/${team.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: team.version,
      readiness: {
        state: 'available',
        source: 'Synthetic inspection',
        checked_at: clock.now().toISOString(),
        expires_at: new Date(clock.now().getTime() + 3600000).toISOString(),
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    const listed = await call('GET', `/staff/command-resources/${team.id}`, sa);
    assert.equal(listed.json().available_quantity, 1, listed.body);
    assert.deepEqual(listed.json().allocated_to, []);
    const sent = await call('POST', `${b.path}/dispatch`, sa, {
      client_uuid: randomUUID(),
      expected_version: b.bundle.incident.version,
      resources: [{ resource_id: team.id, expected_version: ready.version, quantity: 1 }],
      lead_person_id: SAMPLE_RESPONDER.person_id,
      instructions: 'Second responder exercise',
      suitability_attested: true,
      proposed_destination: '',
    });
    assert.equal(sent.statusCode, 200, sent.body);
    assert.equal((await store.repo(C.commandCases).require(a.own.id)).phase, 'dispatched');
  });
  it('does not claim centre admission or close transported evacuees through a no-handoff checkbox', async () => {
    const f = await commandFixture(app, sa, 'dispatched');
    let r = await call('POST', `${f.path}/response`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      action: 'evacuees_transported',
      occurred_at: clock.now().toISOString(),
      notes: 'Synthetic transport',
      people: 1,
      evidence_ids: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    r = await call('POST', `${f.path}/closure`, sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().incident.version,
      closure: {
        outcome: 'resolved',
        summary: 'Cannot fake admission',
        people: 1,
        evidence_ids: [],
        exception: 'Synthetic exception',
        handoff_required: false,
        no_handoff_reason: 'Checkbox cannot waive dependency',
        followup_owner_person_id: null,
        followup: '',
      },
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE');
  });
  it('E2E 10 Dec 2026: the resident sees what a review found, and which kind of responder update each one was', async () => {
    type Tracking = { phase: string; message: string; kind?: string };
    const own = async (id: string, h: Record<string, string>) => {
      const r = await call('GET', `/citizen/command-reports/${id}`, h);
      assert.equal(r.statusCode, 200, r.body);
      return r.json() as { phase: string; review_outcome: string | null; staff_validation: string; tracking: Tracking[] };
    };
    const verify = async (path: string, version: number, triage: object) => {
      const r = await call('POST', `${path}/verify`, sa, { client_uuid: randomUUID(), expected_version: version, triage });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    // Not actionable: it stays Submitted, says what the review found, and the tracking line says so too.
    const f = await commandFixture(app, sa);
    const b = await verify(f.path, f.bundle.incident.version, { ...f.triage, decision: 'not_actionable' });
    let mine = await own(f.own.id, f.citizen);
    assert.equal(mine.phase, 'received');
    assert.equal(mine.review_outcome, 'not_actionable');
    assert.equal(mine.tracking.at(-1)!.message, 'Staff reviewed your report. The office will not send a team for it.');
    assert.ok(!mine.tracking.some((t) => t.message === 'Staff review pending'));
    // Validated afterwards: that finding no longer stands.
    await verify(f.path, b.incident.version, f.triage);
    mine = await own(f.own.id, f.citizen);
    assert.deepEqual([mine.phase, mine.review_outcome, mine.staff_validation], ['validated', null, 'reviewed']);
    // A duplicate of another report.
    const g = await commandFixture(app, sa);
    await verify(g.path, g.bundle.incident.version, { ...g.triage, decision: 'duplicate', duplicate_of: f.own.id });
    mine = await own(g.own.id, g.citizen);
    assert.equal(mine.review_outcome, 'duplicate');
    assert.equal(
      mine.tracking.at(-1)!.message,
      'Staff reviewed your report. It is the same as another report, which the office is handling.',
    );
    // Responder updates carry their kind; the resident's other updates do not.
    const h = await commandFixture(app, sa, 'responding');
    const r = await call('POST', `${h.path}/response`, sa, {
      client_uuid: randomUUID(),
      expected_version: h.bundle.incident.version,
      action: 'arrived',
      occurred_at: clock.now().toISOString(),
      notes: 'Private synthetic arrival note',
      people: 0,
      evidence_ids: [],
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.public_updates.at(-1).kind, 'arrived', 'the staff record keeps it too');
    mine = await own(h.own.id, h.citizen);
    assert.equal(mine.review_outcome, null);
    assert.deepEqual(
      mine.tracking.filter((t) => t.phase === 'responding').map((t) => [t.kind, t.message]),
      [
        ['assistance_started', 'Synthetic response update recorded'],
        ['arrived', 'Response update recorded'],
      ],
    );
    assert.ok(mine.tracking.filter((t) => t.phase !== 'responding').every((t) => !('kind' in t)));
    // The response schema documents both (OpenAPI).
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    assert.ok(JSON.stringify(doc).includes('review_outcome'));
  });
  it('25 Dec 2026: a report that needs more details tells the resident so, once per check, in a notice and in its progress', async () => {
    const asked = 'Staff need more details about your report. Open the report and tell them in the chat.',
      f = await commandFixture(app, sa),
      needsMore = { ...f.triage, decision: 'needs_information' };
    let version = f.bundle.incident.version as number;
    /** Records a check and answers what the resident now has: the report's progress, and its notices without their order. */
    const check = async (triage: object) => {
      const r = await call('POST', `${f.path}/verify`, sa, { client_uuid: randomUUID(), expected_version: version, triage });
      assert.equal(r.statusCode, 200, r.body);
      version = r.json().incident.version;
      await app.deps.background.drain();
      const mine = await call('GET', `/citizen/command-reports/${f.own.id}`, f.citizen);
      assert.equal(mine.statusCode, 200, mine.body);
      return {
        phase: mine.json().phase as string,
        line: mine.json().tracking.at(-1).message as string,
        notices: (await app.deps.store.repo(C.notifications).all())
          .filter((n) => n.data['case_id'] === f.own.id)
          .map((n) => [n.kind, n.title, n.body])
          .sort(),
      };
    };
    const told = ['case.command.update_posted', `Incident report ${f.own.ref} · Submitted`, asked];
    // The report stays Submitted; before, no notice went out and the resident waited for the office, the office for them.
    assert.deepEqual(await check(needsMore), { phase: 'received', line: asked, notices: [told] });
    // The same answer saved again, with other notes, says nothing new.
    assert.deepEqual((await check({ ...needsMore, notes: 'Synthetic second look at the same report' })).notices, [told]);
    // Validated, then found to need more details after all: the one notice of that change says what is asked.
    assert.equal((await check(f.triage)).phase, 'validated');
    const back = await check(needsMore);
    assert.deepEqual([back.phase, back.line, back.notices.length], ['received', asked, 3]);
    assert.deepEqual(
      back.notices.find(([kind]) => kind === 'case.command.received'),
      [
        'case.command.received',
        `Incident report ${f.own.ref} · Submitted`,
        `Your report is back in the MDRRMO queue for another look.\n${asked}`,
      ],
    );
  });

  it('separates actions and denies office/barangay/history/overview leakage with current grants', async () => {
    const f = await commandFixture(app, sa);
    await grant(['View']);
    await assign('viewer', [f.office.id]);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 200);
    assert.equal(
      (await call('PATCH', f.path, viewer, { client_uuid: randomUUID(), expected_version: 1, data: commandData(), reason: 'Denied' }))
        .statusCode,
      403,
    );
    assert.equal(
      (await call('POST', `${f.path}/verify`, viewer, { client_uuid: randomUUID(), expected_version: 1, triage: f.triage })).statusCode,
      403,
    );
    assert.equal(
      (
        await call('POST', `${f.path}/review`, viewer, {
          client_uuid: randomUUID(),
          expected_version: 1,
          decision: 'reopen',
          reason: 'Denied',
          evidence_attested: false,
        })
      ).statusCode,
      403,
    );
    await grant(['View', 'Edit'], ['Tawad']);
    assert.equal((await call('GET', f.path, viewer)).statusCode, 403);
    assert.equal((await call('GET', '/staff/command-incidents', viewer)).json().items.length, 0);
    assert.deepEqual((await call('GET', '/staff/command-overview', viewer)).json().phases, {});
    await grant(['View', 'Edit']);
    await assign('viewer', []);
    assert.equal((await call('GET', `${f.path}/history`, viewer)).statusCode, 403);
    assert.equal((await call('GET', f.path, { ...sa, 'x-view-as': 'viewer' })).statusCode, 403);
  });
  it('binds canonical event scope and preserves selected events when office-only updates omit event_ids', async () => {
    const f = await commandFixture(app, sa);
    const event = async () => {
      const r = await call('POST', '/staff/damage-events', sa, {
        client_uuid: randomUUID(),
        name: 'Synthetic disaster ' + randomUUID(),
        started_on: '2026-10-15',
        source: 'Synthetic',
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().id as string;
    };
    const e1 = await event(),
      e2 = await event();
    const create = async (event_id: string) => {
      const r = await call('POST', '/staff/command-incidents', sa, {
        client_uuid: randomUUID(),
        event_id,
        office_id: f.office.id,
        barangay_id: f.bundle.incident.barangay_id,
        source: 'hotline',
        reporter: 'Synthetic event caller',
        data: commandData(),
      });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().incident.id as string;
    };
    const a = await create(e1),
      b = await create(e2);
    await grant(['View', 'Edit']);
    await assign('viewer', [f.office.id], [e1]);
    assert.equal((await call('GET', `/staff/command-incidents/${a}`, viewer)).statusCode, 200);
    assert.equal((await call('GET', `/staff/command-incidents/${b}`, viewer)).statusCode, 403);
    const ids = (await call('GET', '/staff/command-incidents', viewer)).json().items.map((r: { id: string }) => r.id);
    assert.ok(ids.includes(a) && ids.includes(f.own.id) && !ids.includes(b));
    assert.deepEqual((await assign('viewer', [f.office.id])).event_ids, [e1]);
    assert.equal(
      (
        await call('PATCH', f.path, viewer, {
          client_uuid: randomUUID(),
          expected_version: 1,
          data: commandData(),
          event_id: e2,
          reason: 'Denied event reassociation',
        })
      ).statusCode,
      403,
    );
  });
  it('atomically chooses one winner from two independent competing dispatch requests', async () => {
    const a = await commandFixture(app, sa, 'validated'),
      b = await commandFixture(app, sa, 'validated');
    const r = await a.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(a.office.id, a.bundle.incident.barangay_id),
    });
    const ready = await a.request('POST', `/staff/command-resources/${r.id}/readiness`, {
      client_uuid: randomUUID(),
      expected_version: r.version,
      readiness: {
        state: 'available',
        source: 'Synthetic shared inspection',
        checked_at: clock.now().toISOString(),
        expires_at: '2026-10-15T01:00:00Z',
        roster_checked: true,
        equipment_checked: true,
        comms_checked: true,
      },
    });
    const dispatch = (f: typeof a) =>
      call('POST', `${f.path}/dispatch`, sa, {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        resources: [{ resource_id: ready.id, expected_version: ready.version, quantity: 1 }],
        lead_person_id: 'sa',
        instructions: 'Competing synthetic dispatch',
        suitability_attested: true,
        proposed_destination: '',
      });
    const outcomes = await Promise.all([dispatch(a), dispatch(b)]);
    assert.deepEqual(outcomes.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal((await app.deps.store.repo(C.commandAssignments).find({ where: { state: 'active' } })).length, 1);
    assert.equal((await app.deps.store.repo(C.commandResources).require(ready.id)).reserved_quantity, 1);
    assert.equal((await app.deps.store.repo(C.commandPersonReservations).find({ where: { person_id: 'sa' } })).length, 1);
  });
  it('accepts a receiver confirmation without a note (owner, 13 Dec 2026)', async () => {
    const f = await commandFixture(app, sa, 'responding');
    const receiver = await commandReviewer(app, sa, f.office.id);
    const base = {
      expected_version: f.bundle.incident.version,
      destination_office_id: f.office.id,
      receiver_person_id: 'viewer',
      summary: 'Synthetic internal receiving task',
    };
    const noRef = await call('POST', `${f.path}/handoff`, sa, { ...base, client_uuid: randomUUID(), reference: '  ' });
    assert.equal(noRef.statusCode, 400, 'the coordination reference stays required');
    const sent = await call('POST', `${f.path}/handoff`, sa, { ...base, client_uuid: randomUUID(), reference: 'EX-NO-NOTE' });
    assert.equal(sent.statusCode, 200, sent.body);
    const h = await app.deps.store.repo(C.commandHandoffs).require(sent.json().incident.current_handoff_id);
    const r = await call('POST', `/staff/command-receiving/${h.id}/acknowledge`, receiver, {
      client_uuid: randomUUID(),
      expected_version: sent.json().incident.version,
      handoff_expected_version: h.version,
      acknowledgement: '',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().handoff.state, 'acknowledged');
  });
  it('live test E2.38 (24 Dec 2026): the handoff and the receiving inbox say who sent it, from which office, and for which office', async () => {
    const f = await commandFixture(app, sa, 'responding');
    const receiver = await commandReviewer(app, sa, f.office.id);
    const sent = await call('POST', `${f.path}/handoff`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      destination_office_id: f.office.id,
      receiver_person_id: 'viewer',
      summary: 'Synthetic internal receiving task',
      reference: 'EX-SENDER',
    });
    assert.equal(sent.statusCode, 200, sent.body);
    const row = await app.deps.store.repo(C.commandHandoffs).require(sent.json().incident.current_handoff_id);
    assert.equal(row.sender_person_id, 'sa');
    const office = await app.deps.store.repo(C.offices).require(f.office.id);
    const expect = (h: Record<string, unknown>) => {
      assert.equal(h['sender_person_id'], 'sa');
      assert.equal(h['sender_name'], 'Super Admin');
      assert.equal(h['sender_office_id'], row.sender_office_id);
      assert.equal(typeof h['sender_office_name'], 'string');
      assert.equal(h['destination_office_name'], office.name);
      assert.equal(h['reference'], 'EX-SENDER');
    };
    const current = await call('GET', `${f.path}/handoff`, sa);
    assert.equal(current.statusCode, 200, current.body);
    expect(current.json().handoff);
    const inbox = await call('GET', '/staff/command-receiving', receiver);
    assert.equal(inbox.statusCode, 200, inbox.body);
    expect(inbox.json().items.find((i: { id: string }) => i.id === row.id));
    // A handoff sent before the sender was stored reads it from the incident's history.
    await app.deps.store.repo(C.commandHandoffs).update(row.id, { sender_user_id: null, sender_person_id: null, sender_office_id: null });
    expect((await call('GET', '/staff/command-receiving', receiver)).json().items.find((i: { id: string }) => i.id === row.id));
  });
  it('requires a real current receiver acknowledgement and rejects view-as or stale response confirmation', async () => {
    const f = await commandFixture(app, sa, 'responding');
    const receiver = await commandReviewer(app, sa, f.office.id);
    let r = await call('POST', `${f.path}/handoff`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      destination_office_id: f.office.id,
      receiver_person_id: 'viewer',
      summary: 'Synthetic internal receiving task',
      reference: 'EX-ACK-ONLY',
    });
    assert.equal(r.statusCode, 200, r.body);
    const sent = r.json(),
      h = await app.deps.store.repo(C.commandHandoffs).require(sent.incident.current_handoff_id);
    const ack = {
      client_uuid: randomUUID(),
      expected_version: sent.incident.version,
      handoff_expected_version: h.version,
      acknowledgement: 'Actual synthetic receiver confirms receipt',
    };
    assert.equal(
      (await call('POST', `/staff/command-receiving/${h.id}/acknowledge`, { ...sa, 'x-view-as': 'viewer' }, ack)).statusCode,
      403,
    );
    r = await call('POST', `/staff/command-receiving/${h.id}/acknowledge`, receiver, ack);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().handoff.state, 'acknowledged');
    const replay = await call('POST', `/staff/command-receiving/${h.id}/acknowledge`, receiver, ack);
    assert.equal(replay.statusCode, 200, replay.body);
    const revised = await f.request('POST', `${f.path}/response`, {
      client_uuid: randomUUID(),
      expected_version: r.json().incident_version,
      action: 'update',
      occurred_at: clock.now().toISOString(),
      notes: 'Material response revision',
      people: null,
      evidence_ids: [],
    });
    const closure = {
      outcome: 'resolved',
      summary: 'Internal handoff pending fresh confirmation',
      people: 0,
      evidence_ids: [],
      exception: 'Synthetic exception',
      handoff_required: true,
      no_handoff_reason: '',
      followup_owner_person_id: null,
      followup: '',
    };
    r = await call('POST', `${f.path}/closure`, sa, { client_uuid: randomUUID(), expected_version: revised.incident.version, closure });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().error.code, 'RECEIVING_ACKNOWLEDGEMENT_REQUIRED');
  });
  it('invalidates readiness on expiry, ACL edit/revert and material resource edit/revert', async () => {
    const f = await commandFixture(app, sa, 'dispatched');
    let r = await app.deps.store.repo(C.commandResources).require(f.resource.id);
    await f.request('POST', `${f.path}/cancel`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      reason: 'Reinspect returned unit',
      resource_versions: { [r.id]: r.version },
    });
    r = await app.deps.store.repo(C.commandResources).require(r.id);
    const check = async () =>
      f.request('POST', `/staff/command-resources/${r.id}/readiness`, {
        client_uuid: randomUUID(),
        expected_version: (await app.deps.store.repo(C.commandResources).require(r.id)).version,
        readiness: {
          state: 'available',
          source: 'Fresh synthetic inspection',
          checked_at: clock.now().toISOString(),
          expires_at: new Date(clock.now().getTime() + 3600000).toISOString(),
          roster_checked: true,
          equipment_checked: true,
          comms_checked: true,
        },
      });
    await check();
    assert.equal((await call('GET', `/staff/command-resources/${r.id}`, sa)).json().readiness_current, true);
    await assign(r.lead_person_id, []);
    await assign(r.lead_person_id, [f.office.id]);
    assert.equal((await call('GET', `/staff/command-resources/${r.id}`, sa)).json().readiness_current, false);
    r = await check();
    const {
      id: _id,
      version: _v,
      created_at: _c,
      updated_at: _u,
      reserved_quantity: _q,
      readiness: _r,
      readiness_fingerprint: _fp,
      ...data
    } = r;
    let updated = await f.request('PATCH', `/staff/command-resources/${r.id}`, {
      client_uuid: randomUUID(),
      expected_version: r.version,
      data: { ...data, notes: 'Changed roster readiness evidence' },
    });
    updated = await f.request('PATCH', `/staff/command-resources/${r.id}`, {
      client_uuid: randomUUID(),
      expected_version: updated.version,
      data,
    });
    assert.equal(updated.readiness, null);
    await check();
    clock.set('2026-10-15T02:00:00Z');
    assert.equal((await call('GET', `/staff/command-resources/${r.id}`, sa)).json().readiness_current, false);
  });
  it('adopts legacy identity without inventing command closure or original-photo provenance', async () => {
    const f = await commandFixture(app, sa);
    const fileId = await uploadAs(app, f.citizen, 'incident_photo');
    let r = await call('POST', '/citizen/incidents', f.citizen, {
      client_uuid: randomUUID(),
      type: 'flood',
      description: 'Synthetic legacy emergency record',
      photo_file_id: fileId,
    });
    assert.equal(r.statusCode, 201, r.body);
    const old = r.json();
    const url = (await call('GET', `/files/${fileId}/url`, f.citizen)).json().path;
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200);
    r = await call('POST', `/staff/incidents/${old.id}/transition`, sa, { to: 'Closed', remarks: 'Legacy closure is not command review' });
    assert.equal(r.statusCode, 200, r.body);
    r = await call('POST', `/staff/command-legacy-incidents/${old.id}/adopt`, sa, {
      client_uuid: randomUUID(),
      expected_version: r.json().version,
      office_id: f.office.id,
      event_id: null,
      reason: 'Explicit synthetic legacy intake',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().incident.id, old.id);
    assert.equal(r.json().incident.phase, 'legacy_closed');
    assert.equal(r.json().evidence[0].representation, 'legacy_normalized_copy');
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 403);
    const own = await call('GET', `/citizen/command-reports/${old.id}`, f.citizen);
    assert.equal(own.json().staff_validation, 'legacy_unreviewed');
    assert.equal((await call('GET', `/citizen/command-reports/${old.id}/evidence/${fileId}/raw`, f.citizen)).statusCode, 200);
  });
  it('paginates scoped citizen/staff/history/resource lists without gaps or cursor fallback', async () => {
    const f = await commandFixture(app, sa);
    for (let n = 0; n < 5; n++) await commandFixture(app, sa);
    const traverse = async (path: string, h = sa) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const r = await call(
          'GET',
          path + (path.includes('?') ? '&' : '?') + 'limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
          h,
        );
        assert.equal(r.statusCode, 200, r.body);
        ids.push(...r.json().items.map((x: { id?: string; resource?: { id: string } }) => x.id ?? x.resource!.id));
        cursor = r.json().next_cursor;
      } while (cursor);
      assert.equal(new Set(ids).size, ids.length);
      return ids;
    };
    assert.equal((await traverse('/staff/command-incidents')).length, 6);
    assert.equal((await traverse('/citizen/command-reports', f.citizen)).length, 6);
    let current = f.bundle;
    for (let n = 0; n < 4; n++)
      current = await f.request('PATCH', f.path, {
        client_uuid: randomUUID(),
        expected_version: current.incident.version,
        data: { ...commandData(), title: 'Synthetic revision ' + n },
        reason: 'History paging exercise',
      });
    assert.equal((await traverse(f.path + '/history')).length, 5);
    for (let n = 0; n < 3; n++)
      await f.request('POST', '/staff/command-resources', {
        client_uuid: randomUUID(),
        ...resourceData(f.office.id, f.bundle.incident.barangay_id),
      });
    assert.equal((await traverse('/staff/command-resources?barangay_id=' + f.bundle.incident.barangay_id)).length, 3);
    assert.equal((await call('GET', '/staff/command-incidents?cursor=garbage', sa)).statusCode, 400);
  });
  it('live test S2.33 (25 Dec 2026): open reports can come first, or alone, and the pages skip and repeat nothing', async () => {
    // Closed ones are received first, so the default order (oldest first) shows them before the open ones.
    const made: { id: string; closed: boolean }[] = [];
    for (const phase of ['closed', 'closed', 'closed', 'received', 'validated', 'received'] as const) {
      made.push({ id: (await commandFixture(app, sa, phase)).bundle.incident.id, closed: phase === 'closed' });
      clock.advance(1000);
    }
    const open = made.filter((m) => !m.closed).map((m) => m.id);
    const closed = made.filter((m) => m.closed).map((m) => m.id);
    const pages = async (query: string, limit: number) => {
      const ids: string[] = [];
      const cursors: string[] = [];
      let cursor: string | null = null;
      do {
        const at: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const r = await call('GET', `/staff/command-incidents?limit=${limit}${query}${at}`, sa);
        assert.equal(r.statusCode, 200, r.body);
        assert.ok(r.json().items.length <= limit);
        ids.push(...r.json().items.map((x: { id: string }) => x.id));
        cursor = r.json().next_cursor;
        if (cursor) cursors.push(cursor);
      } while (cursor);
      return { ids, cursors };
    };
    // Every page size, so the change from open to closed falls inside a page, at its end and at the list's end.
    for (const limit of [1, 2, 3, 4, 5, 6, 25]) {
      assert.deepEqual((await pages('&order=open_first', limit)).ids, [...open, ...closed], `open first, ${limit} a page`);
      assert.deepEqual((await pages('&open_only=true', limit)).ids, open, `open only, ${limit} a page`);
      assert.deepEqual((await pages('&open_only=true&order=open_first', limit)).ids, open);
      assert.deepEqual((await pages('', limit)).ids, [...closed, ...open], 'the default order is unchanged');
      assert.deepEqual((await pages('&order=received', limit)).ids, [...closed, ...open]);
    }
    assert.deepEqual((await pages('&order=open_first&phase=closed', 2)).ids, closed);
    assert.deepEqual((await pages('&open_only=true&phase=closed', 2)).ids, []);
    // A report received while someone pages joins the open part; a cursor taken before it still leads to every other one.
    const first = await call('GET', '/staff/command-incidents?limit=2&order=open_first', sa);
    const late = (await commandFixture(app, sa)).bundle.incident.id;
    const rest = await call(
      'GET',
      `/staff/command-incidents?limit=25&order=open_first&cursor=${encodeURIComponent(first.json().next_cursor)}`,
      sa,
    );
    assert.deepEqual(
      [...first.json().items, ...rest.json().items].map((x: { id: string }) => x.id),
      [...open, late, ...closed],
    );
    // One order's cursor is refused in the other, not read as the start of the list.
    const received = (await pages('', 2)).cursors[0]!;
    const openFirst = (await pages('&order=open_first', 2)).cursors[0]!;
    for (const url of [`order=open_first&cursor=${received}`, `cursor=${openFirst}`, 'order=open_first&cursor=open.garbage']) {
      const r = await call('GET', `/staff/command-incidents?${url}`, sa);
      assert.equal(r.statusCode, 400, url);
      assert.equal(r.json().error.code, 'INVALID_CURSOR');
    }
  });
  it('open reports first: a report closed or reopened between two pages is found by its id and by reading page one again', async () => {
    const made: string[] = [];
    for (const phase of ['closed', 'closed', 'received', 'received', 'received'] as const) {
      made.push((await commandFixture(app, sa, phase)).bundle.incident.id);
      clock.advance(1000);
    }
    const [closedA, closedB, openA, openB, openC] = made as [string, string, string, string, string];
    const cases = app.deps.store.repo(C.commandCases);
    const turn = async (id: string, phase: 'closed' | 'received') => cases.update(id, { phase }, (await cases.require(id)).version);
    const page = async (cursor: string | null) => {
      const at = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const r = await call('GET', `/staff/command-incidents?limit=2&order=open_first${at}`, sa);
      assert.equal(r.statusCode, 200, r.body);
      return { ids: r.json().items.map((x: { id: string }) => x.id) as string[], next: r.json().next_cursor as string | null };
    };
    const first = await page(null);
    assert.deepEqual(first.ids, [openA, openB]);
    // One already read closes, and one still to come reopens.
    await turn(openA, 'closed');
    await turn(closedB, 'received');
    const rest: string[] = [];
    for (let next = first.next; next;) {
      const p = await page(next);
      assert.equal(new Set(p.ids).size, p.ids.length, 'no report twice on one page');
      rest.push(...p.ids);
      next = p.next;
    }
    assert.deepEqual(rest, [openC, closedA, openA], 'the closed one comes again, and the reopened one is in neither part');
    const again = await page(null);
    assert.deepEqual(again.ids, [closedB, openB], 'page one read again has the reopened one');
    assert.deepEqual([...new Set([...first.ids, ...rest, ...again.ids])].sort(), [...made].sort(), 'nothing is missed');
  });
  it('open reports first: a page reads its open and closed parts as one, so a report closing meanwhile is not on it twice', async () => {
    const opened = (await commandFixture(app, sa)).bundle.incident.id as string;
    const store = app.deps.store,
      real = store.repo.bind(store) as typeof store.repo,
      realRead = store.read.bind(store) as typeof store.read;
    // Someone else closes it right after the page has read its open part. Bound here, so it is not part of the page's unit.
    const close = AsyncResource.bind(async () => {
      const cases = real(C.commandCases);
      return cases.update(opened, { phase: 'closed' }, (await cases.require(opened)).version);
    });
    let closing: Promise<unknown> | null = null;
    const hooked = (repo: typeof store.repo) => (spec: { name: string }) => {
      const cases = repo(spec as typeof C.commandCases);
      if (spec.name !== C.commandCases.name) return cases;
      const list: typeof cases.list = async (q) => {
        const page = await cases.list(q);
        closing ??= close();
        // Time for it to be saved, if nothing holds it back until the page is done.
        for (let i = 0; i < 20; i++) await new Promise((next) => setImmediate(next));
        return page;
      };
      return { list };
    };
    // Whether the page reads the store part by part or in one unit, its reads go through the hook.
    Object.assign(store, {
      repo: hooked(real),
      read: (fn: (tx: unknown) => Promise<unknown>) => realRead((tx) => fn({ ...tx, repo: hooked(tx.repo.bind(tx) as typeof store.repo) })),
    });
    const read = async () => {
      const r = await call('GET', '/staff/command-incidents?limit=25&order=open_first', sa);
      assert.equal(r.statusCode, 200, r.body);
      return r.json().items.map((x: { id: string; phase: string }) => [x.id, x.phase]);
    };
    try {
      assert.deepEqual(await read(), [[opened, 'received']]);
    } finally {
      Object.assign(store, { repo: real, read: realRead });
    }
    assert.ok(closing);
    await closing;
    assert.deepEqual(await read(), [[opened, 'closed']]);
  });
  it('keeps command records out of legacy dashboard/queue/export and automatic legacy retention', async () => {
    const f = await commandFixture(app, sa, 'closed');
    const dash = (await call('GET', '/staff/dashboard', sa)).json();
    assert.equal(dash.cards.find((c: { key: string }) => c.key === 'new_incidents').value, 0);
    const queued = await call('POST', '/staff/exports', sa, { dataset: 'incidents' });
    assert.equal(queued.statusCode, 202, queued.body);
    await app.deps.background.drain();
    const exported = await app.deps.store.repo(C.staffExports).require(queued.json().id);
    const file = await app.deps.store.repo(C.files).require(exported.file_id!);
    assert.ok(!(await app.deps.storage.get(file.key))!.toString().includes(f.own.ref));
    const set = await call('PUT', '/staff/settings/retention/incident_reports', sa, {
      keep_days: 365,
      action: 'delete',
      basis: 'Synthetic scratch retention check',
    });
    assert.equal(set.statusCode, 200, set.body);
    clock.set('2028-01-15T00:00:00Z'); // the rule has started, and the year is over
    await retentionSweep(app.deps);
    assert.ok(await app.deps.store.repo(C.incidents).get(f.own.id));
    assert.ok(await app.deps.store.repo(C.commandCases).get(f.own.id));
  });
  it('accepts actual MP4 originals, rejects citizen PDF, and keeps staff response PDF private', async () => {
    const f = await commandFixture(app, sa, 'dispatched');
    const clip = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=32x24:d=0.2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { windowsHide: true, timeout: CHILD_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );
    const upload = async (purpose: string, data: Buffer, h: Record<string, string>) => {
      const mp = multipart({ purpose }, { data, filename: 'synthetic-evidence', contentType: 'application/octet-stream' });
      return app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload });
    };
    const video = await upload('command_citizen_evidence', clip, f.citizen);
    assert.equal(video.statusCode, 201, video.body);
    assert.equal(video.json().sha256, createHash('sha256').update(clip).digest('hex'));
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const pdfBytes = Buffer.from(await pdf.save());
    assert.equal((await upload('command_citizen_evidence', pdfBytes, f.citizen)).statusCode, 422);
    const staffPdf = await upload('command_staff_evidence', pdfBytes, sa);
    assert.equal(staffPdf.statusCode, 201, staffPdf.body);
    const response = await call('POST', `${f.path}/response`, sa, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      action: 'assistance_started',
      occurred_at: clock.now().toISOString(),
      notes: 'Private original PDF response',
      people: 0,
      evidence_ids: [staffPdf.json().id],
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal((await call('GET', `${f.path}/evidence/${staffPdf.json().id}/raw`, sa)).statusCode, 200);
    assert.equal((await call('GET', `/citizen/command-reports/${f.own.id}/evidence/${staffPdf.json().id}/raw`, f.citizen)).statusCode, 403);
  });
  it('persists citizen receipt/UUID replay, command history, allocations and original bytes through a fresh process', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milagros-s03-'));
    await app.close();
    try {
      app = await buildDemoApp(
        { DATA_ADAPTER: 'file', DATA_DIR: join(dir, 'data'), STORAGE: 'local', UPLOADS_DIR: join(dir, 'uploads') },
        { clock },
      );
      sa = bearer(await signIn(app, staff('sa')));
      const citizen = bearer(await signIn(app, PERLITA));
      const file = await app.deps.store.repo(C.files).require(await uploadAs(app, citizen, 'command_citizen_evidence'));
      const f = await commandFixture(app, sa, 'closed', { evidence_ids: [file.id] });
      const history = await app.deps.store.repo(C.commandHistory).count({ incident_id: f.own.id });
      await app.close();
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
        import {buildDemoApp,bearer,signIn,PERLITA} from './test/helpers.ts';import {ManualClock} from './src/ports/clock.ts';import {createHash} from 'node:crypto';
        const app=await buildDemoApp({DATA_ADAPTER:'file',DATA_DIR:process.env.S03_DATA,STORAGE:'local',UPLOADS_DIR:process.env.S03_UPLOADS},{clock:new ManualClock('2026-10-15T00:00:00Z')});
        try{const staff=bearer(await signIn(app,'sa@milagros-admin.test')),citizen=bearer(await signIn(app,PERLITA));
        const get=async(path,h=staff)=>{const r=await app.inject({method:'GET',url:'/api/v1'+path,headers:h});if(r.statusCode!==200)throw new Error(r.body);return r;};
        const report=(await get('/staff/command-incidents/'+process.env.S03_ID)).json();const history=(await get('/staff/command-incidents/'+process.env.S03_ID+'/history')).json();const bytes=(await get('/citizen/command-reports/'+process.env.S03_ID+'/evidence/'+process.env.S03_FILE+'/raw',citizen)).rawPayload;
        const replay=await app.inject({method:'POST',url:'/api/v1/citizen/command-reports',headers:citizen,payload:JSON.parse(process.env.S03_BODY)});if(replay.statusCode!==201)throw new Error(replay.body);
        console.log(JSON.stringify({report,history:history.items.length,sha:createHash('sha256').update(bytes).digest('hex'),replayed:replay.json()}));}finally{await app.close();}
      `,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            S03_DATA: join(dir, 'data'),
            S03_UPLOADS: join(dir, 'uploads'),
            S03_ID: f.own.id,
            S03_FILE: file.id,
            S03_BODY: JSON.stringify(f.body),
          },
          timeout: CHILD_TIMEOUT_MS,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const actual = JSON.parse(result.stdout);
      assert.deepEqual(actual.report, f.bundle);
      assert.equal(actual.history, history);
      assert.equal(actual.sha, file.sha256);
      assert.deepEqual(actual.replayed, f.own);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('checks multi-unit capability arithmetic and rolls back an incomplete cancellation atomically', async () => {
    const f = await commandFixture(app, sa, 'validated');
    const team = await f.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(f.office.id, f.bundle.incident.barangay_id),
    });
    const equipment = await f.request('POST', '/staff/command-resources', {
      client_uuid: randomUUID(),
      ...resourceData(f.office.id, f.bundle.incident.barangay_id),
      kind: 'equipment',
      quantity: 4,
      capabilities: [{ capability: 'medical', quantity: 2, unit: 'persons' }],
    });
    const inspect = async (id: string, version: number) =>
      f.request('POST', `/staff/command-resources/${id}/readiness`, {
        client_uuid: randomUUID(),
        expected_version: version,
        readiness: {
          state: 'available',
          source: 'Synthetic counted capability',
          checked_at: clock.now().toISOString(),
          expires_at: '2026-10-15T01:00:00Z',
          roster_checked: true,
          equipment_checked: true,
          comms_checked: true,
        },
      });
    const t = await inspect(team.id, team.version),
      e = await inspect(equipment.id, equipment.version);
    const validated = await f.request('POST', `${f.path}/verify`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      triage: {
        ...f.triage,
        requirements: [
          { capability: 'general', quantity: 1, unit: 'units' },
          { capability: 'medical', quantity: 5, unit: 'persons' },
        ],
      },
    });
    const dispatch = (quantity: number) =>
      call('POST', `${f.path}/dispatch`, sa, {
        client_uuid: randomUUID(),
        expected_version: validated.incident.version,
        resources: [
          { resource_id: t.id, expected_version: t.version, quantity: 1 },
          { resource_id: e.id, expected_version: e.version, quantity },
        ],
        lead_person_id: 'sa',
        instructions: 'Multi-unit synthetic allocation',
        suitability_attested: true,
        proposed_destination: '',
      });
    const short = await dispatch(2);
    assert.equal(short.statusCode, 409, short.body);
    // E2E 10 Dec 2026 (flow 05): the refusal says what is missing, how much, and in which unit.
    assert.equal(short.json().error.code, 'CAPABILITY_SHORTFALL');
    assert.equal(
      short.json().error.message,
      'The units you chose do not cover what this incident needs. Still missing: medical, 1 persons (needs 5, selected 4).',
    );
    assert.deepEqual(short.json().error.details, {
      capability: 'medical',
      unit: 'persons',
      shortfalls: [{ capability: 'medical', unit: 'persons', needed: 5, selected: 4, missing: 1 }],
    });
    assert.equal((await app.deps.store.repo(C.commandResources).require(t.id)).reserved_quantity, 0);
    // Portal batch (25 Dec 2026): with several versions sent, the refusal names the record that changed.
    const refused = async (incident: number, team: number, equipment: number) => {
      const r = await call('POST', `${f.path}/dispatch`, sa, {
        client_uuid: randomUUID(),
        expected_version: validated.incident.version + incident,
        resources: [
          { resource_id: t.id, expected_version: t.version + team, quantity: 1 },
          { resource_id: e.id, expected_version: e.version + equipment, quantity: 3 },
        ],
        lead_person_id: 'sa',
        instructions: 'Multi-unit synthetic allocation',
        suitability_attested: true,
        proposed_destination: '',
      });
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'VERSION_CONFLICT');
      return r.json().error.details;
    };
    const { incident } = validated;
    assert.deepEqual(await refused(1, 0, 0), {
      expected: incident.version + 1,
      actual: incident.version,
      record: { type: 'incident', id: incident.id, name: incident.ref },
    });
    assert.deepEqual(await refused(0, 1, 0), {
      expected: t.version + 1,
      actual: t.version,
      record: { type: 'resource', id: t.id, name: t.name },
    });
    assert.deepEqual(await refused(0, 0, 1), {
      expected: e.version + 1,
      actual: e.version,
      record: { type: 'resource', id: e.id, name: e.name },
    });
    const success = await dispatch(3);
    assert.equal(success.statusCode, 200, success.body);
    const overview = (await call('GET', '/staff/command-overview', sa)).json();
    assert.equal(overview.resources.equipment.allocated_units, 3);
    assert.equal(overview.resources.equipment.available_units, 1);
    const currentTeam = await app.deps.store.repo(C.commandResources).require(t.id),
      currentEquipment = await app.deps.store.repo(C.commandResources).require(e.id);
    const cancel = {
      client_uuid: randomUUID(),
      expected_version: success.json().incident.version,
      reason: 'Synthetic release',
      resource_versions: { [t.id]: currentTeam.version, [e.id]: currentEquipment.version - 1 },
    };
    const stale = await call('POST', `${f.path}/cancel`, sa, cancel);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.deepEqual(stale.json().error.details.record, { type: 'resource', id: e.id, name: e.name });
    assert.equal((await app.deps.store.repo(C.commandResources).require(t.id)).reserved_quantity, 1);
    const released = await call('POST', `${f.path}/cancel`, sa, {
      ...cancel,
      client_uuid: randomUUID(),
      resource_versions: { [t.id]: currentTeam.version, [e.id]: currentEquipment.version },
    });
    assert.equal(released.statusCode, 200, released.body);
    const after = (await call('GET', '/staff/command-overview', sa)).json();
    assert.equal(after.resources.equipment.unknown_units, 4);
    assert.equal(after.resources.equipment.available_units, 0);
  });
  it('exports only own safe command data in personal copies, excluding private command/other-owner records', async () => {
    const f = await commandFixture(app, sa, 'responding');
    const outsider = await call('POST', '/citizen/command-reports', other, {
      client_uuid: randomUUID(),
      event_id: null,
      data: { ...commandData(), title: 'Other owner private synthetic' },
    });
    assert.equal(outsider.statusCode, 201, outsider.body);
    const privacy = await call('POST', '/citizen/privacy-requests', f.citizen, { type: 'access' });
    assert.equal(privacy.statusCode, 201, privacy.body);
    await f.request('POST', `/staff/privacy-requests/${privacy.json().id}/verify`, { note: 'Synthetic identity check' });
    await f.request('POST', `/staff/privacy-requests/${privacy.json().id}/complete`, { note: 'Synthetic personal copy prepared' });
    await app.deps.background.drain();
    const row = await app.deps.store.repo(C.privacyRequests).require(privacy.json().id);
    const file = await app.deps.store.repo(C.files).require(row.export_file_id!);
    const entries = unzip((await app.deps.storage.get(file.key))!);
    const data = entries.get('command-reports.json')!.toString();
    const own = JSON.parse(data);
    assert.equal(own.length, 1);
    assert.equal(own[0].id, f.own.id);
    assert.ok(!data.includes('Private synthetic response note'));
    assert.ok(!data.includes('Other owner private synthetic'));
    assert.ok(!data.includes('active_assignment_id'));
  });

  it('resolves a responder for one office by keyed reads only: the same reads however many staff there are', async () => {
    const store = app.deps.store;
    const office = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const otherOffice = (await store.repo(C.offices).all()).find((o) => o.id !== office.id)!;
    await grant(['View']);
    await assign('viewer', [office.id]);
    const name = (await store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!.display_name;
    const lookup = (person: string, officeId: string, h = viewer) =>
      call('GET', `/staff/command-people/${encodeURIComponent(person)}?office_id=${officeId}`, h);
    const warm = await lookup('viewer', office.id);
    assert.equal(warm.statusCode, 200, warm.body);
    assert.deepEqual(warm.json(), { person_id: 'viewer', name });

    // Every read of the people and office collections on this request, with its argument.
    const watched = new Set([C.users.name, C.staffProfiles.name, C.staffGrants.name, C.commandAccess.name, C.offices.name]);
    const reads: string[] = [];
    const orig = store.repo.bind(store);
    (store as { repo: typeof store.repo }).repo = ((spec: Parameters<typeof store.repo>[0]) => {
      const r = orig(spec);
      if (!watched.has(spec.name)) return r;
      return new Proxy(r, {
        get: (t, k) => {
          const v = (t as never)[k];
          if (typeof v !== 'function') return v;
          return (...args: unknown[]) => {
            reads.push(`${spec.name}.${String(k)}(${JSON.stringify(args[0] ?? null)})`);
            return (v as (...a: unknown[]) => unknown).apply(t, args);
          };
        },
      });
    }) as typeof store.repo;
    try {
      assert.equal((await lookup('viewer', office.id)).statusCode, 200);
      const first = [...reads];
      // By id or by a declared key, never a whole collection.
      const unkeyed = first.filter((r) => /\.(all|find|findOne|project|count|countBy|list)\((null|\{\})\)$/.test(r));
      assert.deepEqual(unkeyed, [], first.join('\n'));
      assert.ok(
        first.some((r) => r === `${C.staffProfiles.name}.findOne({"person_id":"viewer"})`),
        first.join('\n'),
      );

      // Forty more staff with command access: the same lookup makes exactly the same reads.
      await store.run(async (tx) => {
        for (let i = 0; i < 40; i++) {
          const person_id = `synthetic-staff-${i}`;
          const user = await tx.repo(C.users).insert({
            auth_uid: person_id,
            kind: 'staff',
            email: null,
            mobile: null,
            display_name: `Synthetic staff ${i}`,
            person_id,
            disabled_at: null,
            token_version: 0,
            demo: true,
          });
          await tx.repo(C.staffProfiles).insert({
            user_id: user.id,
            person_id,
            display_name: `Synthetic staff ${i}`,
            role_title: 'Synthetic response crew',
            role_key: null,
            super_admin: false,
            scope: 'lgu',
          });
          await tx.repo(C.commandAccess).insert({ person_id, office_ids: [office.id] });
        }
      });
      reads.length = 0;
      assert.equal((await lookup('viewer', office.id)).statusCode, 200);
      assert.deepEqual(reads, first);
    } finally {
      (store as { repo: typeof store.repo }).repo = orig;
    }

    // A synthetic responder of the office resolves; one not assigned to the office is 404; an unknown person is 400.
    const crew = await lookup('synthetic-staff-7', office.id);
    assert.deepEqual(crew.json(), { person_id: 'synthetic-staff-7', name: 'Synthetic staff 7' });
    assert.equal((await lookup('viewer', otherOffice.id, sa)).json().error.code, 'NOT_FOUND');
    assert.equal((await lookup('sa', otherOffice.id, sa)).statusCode, 200, 'the Super Admin needs no office assignment');
    assert.equal((await lookup('nobody-here', office.id)).json().error.code, 'INVALID_RESPONDER');
    // Guards: an office outside my assignment, a malformed office id, no token.
    assert.equal((await lookup('viewer', otherOffice.id)).json().error.code, 'COMMAND_OFFICE_OUT_OF_SCOPE');
    assert.equal((await lookup('viewer', 'mdrrmo')).json().error.code, 'VALIDATION_FAILED');
    assert.equal((await call('GET', `/staff/command-people/viewer?office_id=${office.id}`)).statusCode, 401);
  });

  it('lists by name exactly the responders the lookup resolves for an office (owner, 17 Dec 2026)', async () => {
    const store = app.deps.store;
    const office = (await store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    const otherOffice = (await store.repo(C.offices).all()).find((o) => o.id !== office.id)!;
    await grant(['View']);
    await assign('viewer', [office.id]);
    const list = (officeId: string, h = viewer) => call('GET', `/staff/command-people?office_id=${officeId}`, h);
    const res = await list(office.id);
    assert.equal(res.statusCode, 200, res.body);
    const items: { person_id: string; name: string; role: string | null }[] = res.json().items;
    const ids = items.map((i) => i.person_id);
    assert.ok(ids.includes('viewer'), 'an assigned officer is listed');
    assert.ok(ids.includes('sa'), 'a Super Admin needs no office assignment');
    assert.deepEqual(
      items.map((i) => i.name),
      [...items.map((i) => i.name)].sort((a, b) => a.localeCompare(b)),
      'sorted by name',
    );
    // Every one of them resolves through the single lookup, so a pick from the list is never refused as unknown.
    for (const i of items) {
      const one = await call('GET', `/staff/command-people/${encodeURIComponent(i.person_id)}?office_id=${office.id}`, sa);
      assert.equal(one.statusCode, 200, `${i.person_id}: ${one.body}`);
      assert.equal(one.json().name, i.name);
    }
    // Someone not assigned to the other office is not offered there.
    const other = (await list(otherOffice.id, sa)).json().items.map((i: { person_id: string }) => i.person_id);
    assert.ok(!other.includes('viewer'));
    // A disabled account is left off.
    const profile = (await store.repo(C.staffProfiles).findOne({ person_id: 'viewer' }))!;
    const user = await store.repo(C.users).require(profile.user_id);
    await store.repo(C.users).update(user.id, { disabled_at: new Date().toISOString() });
    try {
      const after = (await list(office.id, sa)).json().items.map((i: { person_id: string }) => i.person_id);
      assert.ok(!after.includes('viewer'), 'a disabled account is not offered');
    } finally {
      await store.repo(C.users).update(user.id, { disabled_at: null });
    }
    // Guards: an office outside my assignment, a malformed office id, no token.
    assert.equal((await list(otherOffice.id)).json().error.code, 'COMMAND_OFFICE_OUT_OF_SCOPE');
    assert.equal((await list('mdrrmo')).json().error.code, 'VALIDATION_FAILED');
    assert.equal((await call('GET', `/staff/command-people?office_id=${office.id}`)).statusCode, 401);
  });
});
