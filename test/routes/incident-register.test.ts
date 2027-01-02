// Sakuna v2 §2: the incident register lists both stores, each under its own permission and scope; the legacy photo
// read and the policy-gated reporter contact. Synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, uploadAs, type H } from '../request-helpers.ts';
import { commandData, commandFixture } from '../command-fixtures.ts';

type Item = {
  kind: string;
  id: string;
  ref: string;
  type: string;
  phase: string | null;
  decision: string | null;
  legacy_status: string | null;
  source: { channel: string; staff_channel: string | null };
  received_at: string;
  adopted_at: string | null;
  evidence_count: number;
  open: { route: string };
  barangay: string;
};
type Body = {
  items: Item[];
  next_cursor: string | null;
  sources: Record<
    'command' | 'legacy',
    { status: string; reasons: string[]; data: { matched: number; excluded_by_filter: boolean } | null }
  >;
};

describe('incident register (Sakuna v2 §2)', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let sa: H;
  beforeEach(async () => {
    app = await buildDemoApp();
    call = caller(app);
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  const list = async (h: H, query = '', status = 200) => {
    const r = await call('GET', `/staff/incident-register${query}`, h);
    assert.equal(r.statusCode, status, r.body);
    return r.json() as Body;
  };
  async function legacyReport(citizen: H, extra: object = {}) {
    const r = await call('POST', '/citizen/incidents', citizen, {
      client_uuid: randomUUID(),
      type: 'flood',
      description: 'Synthetic legacy test report',
      ...extra,
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json() as { id: string; ref: string };
  }
  async function staffIntake(barangayId: string, officeId: string) {
    const r = await call('POST', '/staff/command-incidents', sa, {
      client_uuid: randomUUID(),
      event_id: null,
      barangay_id: barangayId,
      office_id: officeId,
      reporter: 'Sample hotline caller',
      source: 'hotline',
      data: { ...commandData(), type: 'fire', title: 'Synthetic staff intake' },
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().incident as { id: string; ref: string };
  }
  async function grant(
    person: string,
    scope: 'lgu' | string[],
    sakuna: { subs: string[]; items: Record<string, string[]> } | null,
    offices?: string[],
  ) {
    const r = await call('PUT', `/staff/users/${person}/grants`, sa, { scope, tabs: sakuna ? { sakuna } : {} });
    assert.equal(r.statusCode, 200, r.body);
    if (offices) {
      const old = await app.deps.store.repo(C.commandAccess).findOne({ person_id: person });
      assert.equal(
        (await call('PUT', `/staff/command-office-access/${person}`, sa, { expected_version: old?.version ?? 0, office_ids: offices }))
          .statusCode,
        200,
      );
    }
    return bearer(await signIn(app, staff(person)));
  }

  it('lists resident app reports, staff intake and legacy reports together, newest first, each marked by store and source', async () => {
    const f = await commandFixture(app, sa);
    const legacy = await legacyReport(f.citizen);
    const intake = await staffIntake(f.bundle.incident.barangay_id, f.office.id);
    const body = await list(sa);
    const mine = body.items.filter((i) => [f.own.id, legacy.id, intake.id].includes(i.id));
    assert.deepEqual(
      mine.map((i) => i.id),
      [intake.id, legacy.id, f.own.id],
      'newest first',
    );
    const byId = Object.fromEntries(mine.map((i) => [i.id, i]));
    assert.equal(byId[f.own.id]!.kind, 'command');
    assert.deepEqual(byId[f.own.id]!.source, { channel: 'resident_app', staff_channel: null });
    assert.equal(byId[f.own.id]!.phase, 'received');
    assert.equal(byId[f.own.id]!.open.route, `/sakuna/command-and-response/incident/${f.own.id}`);
    assert.deepEqual(byId[intake.id]!.source, { channel: 'staff_intake', staff_channel: 'hotline' });
    assert.equal(byId[legacy.id]!.kind, 'legacy');
    assert.equal(byId[legacy.id]!.legacy_status, 'New');
    assert.equal(byId[legacy.id]!.open.route, `/sakuna/incident-reports/${legacy.id}`);
    // Every command case is listed once (its legacy mirror row is not listed again).
    assert.equal(body.items.filter((i) => i.id === f.own.id).length, 1);
    assert.equal(body.sources.command.status, 'available');
    assert.equal(body.sources.legacy.status, 'available');
  });

  it('keeps each store under its own gate: the Auditor and barangay staff get legacy rows and a denied command block', async () => {
    const f = await commandFixture(app, sa);
    const legacy = await legacyReport(f.citizen);
    const auditor = bearer(await signIn(app, staff('viewer')));
    const body = await list(auditor);
    assert.equal(body.sources.command.status, 'denied');
    assert.equal(body.sources.command.data, null);
    assert.ok(body.items.every((i) => i.kind === 'legacy'));
    assert.ok(body.items.some((i) => i.id === legacy.id));
    // Command & response only (with its office): command rows, legacy denied.
    const responder = await grant('viewer', 'lgu', { subs: ['command-and-response'], items: { 'Command & response': ['View'] } }, [
      f.office.id,
    ]);
    const only = await list(responder);
    assert.equal(only.sources.legacy.status, 'denied');
    assert.ok(only.items.some((i) => i.id === f.own.id));
    assert.ok(only.items.every((i) => i.kind === 'command'));
    // View without a command office assignment: denied with the reason, never an empty "available" store.
    const noOffice = await grant(
      'viewer',
      'lgu',
      { subs: ['command-and-response', 'incident-reports'], items: { 'Command & response': ['View'], 'Incident reports': ['View'] } },
      [],
    );
    const unassigned = await list(noOffice);
    assert.equal(unassigned.sources.command.status, 'denied');
    assert.deepEqual(unassigned.sources.command.reasons, ['COMMAND_OFFICE_UNASSIGNED']);
    assert.ok(unassigned.items.every((i) => i.kind === 'legacy'));
    const onlyCommand = await grant('viewer', 'lgu', { subs: ['command-and-response'], items: { 'Command & response': ['View'] } }, []);
    assert.equal((await list(onlyCommand)).sources.command.status, 'denied');
    // Neither store: 403.
    const none = await grant('viewer', 'lgu', null);
    assert.equal((await call('GET', '/staff/incident-register', none)).json().error.code, 'NO_ACCESS');
  });

  it('applies barangay scope before listing, and refuses an out-of-scope barangay filter', async () => {
    const f = await commandFixture(app, sa);
    await legacyReport(f.citizen);
    const tawad = bearer(await signIn(app, staff('tawad1')));
    const body = await list(tawad);
    assert.ok(
      body.items.every((i) => i.barangay === 'Tawad'),
      'only Tawad rows',
    );
    if (f.bundle.incident.barangay !== 'Tawad') {
      const r = await call('GET', `/staff/incident-register?barangay_id=${f.bundle.incident.barangay_id}`, tawad);
      assert.equal(r.statusCode, 403);
      assert.equal(r.json().error.code, 'OUT_OF_SCOPE');
    }
  });

  it('finds a report whatever the accents, capitals and spaces typed (25 Dec 2026)', async () => {
    const f = await commandFixture(app, sa);
    const legacy = await legacyReport(f.citizen);
    await app.deps.store.repo(C.incidents).update(legacy.id, { reporter_name: 'Señor Sample  Peña', sitio: 'Sitio Santo Niño' });
    // 2 Jan 2027: the person who sent it by any of their names, in any order; a place only as it is written.
    for (const q of ['nino', 'SANTO  NIÑO', 'sample pena', 'Peña, Señor', ' Peñá ', legacy.ref.toLowerCase()])
      assert.deepEqual(
        (await list(sa, '?q=' + encodeURIComponent(q))).items.map((i) => i.id),
        [legacy.id],
        q,
      );
    for (const q of ['ninong', 'nino santo']) assert.deepEqual((await list(sa, '?q=' + encodeURIComponent(q))).items, [], q);
  });

  it('filters by source, phase, legacy status, type, event and dates, saying which store a filter rules out', async () => {
    const f = await commandFixture(app, sa);
    const legacy = await legacyReport(f.citizen);
    const intake = await staffIntake(f.bundle.incident.barangay_id, f.office.id);
    const ids = (b: Body) => b.items.map((i) => i.id);
    const resident = await list(sa, '?source=resident');
    assert.ok(ids(resident).includes(f.own.id) && !ids(resident).includes(intake.id) && !ids(resident).includes(legacy.id));
    assert.equal(resident.sources.legacy.data?.excluded_by_filter, true);
    const staffOnly = await list(sa, '?source=staff');
    assert.deepEqual(
      ids(staffOnly).filter((id) => [f.own.id, intake.id, legacy.id].includes(id)),
      [intake.id],
    );
    const phase = await list(sa, '?phase=received');
    assert.ok(phase.items.every((i) => i.kind === 'command' && i.phase === 'received'));
    const status = await list(sa, '?legacy_status=New');
    assert.ok(status.items.every((i) => i.kind === 'legacy' && i.legacy_status === 'New'));
    assert.equal(status.sources.command.data?.excluded_by_filter, true);
    const fire = await list(sa, '?type=fire');
    assert.ok(ids(fire).includes(intake.id) && !ids(fire).includes(f.own.id));
    assert.ok(fire.items.every((i) => i.type === 'fire'));
    assert.equal((await list(sa, '?from=2001-01-01&to=2001-01-31')).items.length, 0);
    assert.equal((await call('GET', '/staff/incident-register?from=2026-02-01&to=2026-01-01', sa)).statusCode, 400);
    assert.equal((await call('GET', '/staff/incident-register?type=volcano', sa)).statusCode, 400);
    assert.equal((await call('GET', '/staff/incident-register?barangay_id=nope', sa)).statusCode, 400);
    for (const bad of ['2026-02-31', '2026-13-01', '2026-00-10', '2025-02-29']) {
      const r = await call('GET', `/staff/incident-register?from=${bad}`, sa);
      assert.equal(r.statusCode, 400, `${bad} is not a real date`);
      assert.equal((await call('GET', `/staff/incident-register/summary?to=${bad}`, sa)).statusCode, 400);
    }
    assert.equal((await call('GET', '/staff/incident-register?from=2024-02-29&to=2024-02-29', sa)).statusCode, 200, 'a real leap day');
    const q = await list(sa, `?q=${encodeURIComponent(legacy.ref)}`);
    assert.deepEqual(ids(q), [legacy.id]);
  });

  it('Sakuna review (23 Dec 2026): open_only leaves out closed reports from both stores', async () => {
    const f = await commandFixture(app, sa);
    const openLegacy = await legacyReport(f.citizen);
    const closedLegacy = await legacyReport(f.citizen);
    const closedIntake = await staffIntake(f.bundle.incident.barangay_id, f.office.id);
    const store = app.deps.store;
    const legacyRow = await store.repo(C.incidents).require(closedLegacy.id);
    await store.repo(C.incidents).update(legacyRow.id, { status: 'Closed' }, legacyRow.version);
    const caseRow = await store.repo(C.commandCases).require(closedIntake.id);
    await store.repo(C.commandCases).update(caseRow.id, { phase: 'closed' }, caseRow.version);
    const ids = (b: Body) => b.items.map((i) => i.id);
    const all = ids(await list(sa));
    assert.ok([f.own.id, openLegacy.id, closedLegacy.id, closedIntake.id].every((id) => all.includes(id)));
    const open = await list(sa, '?open_only=true');
    assert.ok(ids(open).includes(f.own.id) && ids(open).includes(openLegacy.id));
    assert.ok(!ids(open).includes(closedLegacy.id) && !ids(open).includes(closedIntake.id));
    assert.ok(open.items.every((i) => i.phase !== 'closed' && i.phase !== 'legacy_closed' && i.legacy_status !== 'Closed'));
    assert.equal((await list(sa, '?open_only=true&phase=closed')).items.length, 0);
    assert.equal((await call('GET', '/staff/incident-register?open_only=yes', sa)).statusCode, 400);
  });

  it('dates and pages by the server receipt time, from the clock, inclusive in Manila days', async () => {
    const clock = app.deps.clock as unknown as { set(iso: string): void };
    clock.set('2026-10-01T15:30:00Z'); // 2026-10-01 23:30 Manila
    sa = bearer(await signIn(app, staff('sa')));
    const a = await commandFixture(app, sa);
    clock.set('2026-10-01T16:30:00Z'); // 2026-10-02 00:30 Manila
    const b = await commandFixture(app, sa);
    const first = await list(sa, '?from=2026-10-01&to=2026-10-01');
    assert.deepEqual(
      first.items.map((i) => i.id),
      [a.own.id],
    );
    const second = await list(sa, '?from=2026-10-02&to=2026-10-02');
    assert.deepEqual(
      second.items.map((i) => i.id),
      [b.own.id],
    );
    const page1 = await list(sa, '?from=2026-10-01&to=2026-10-02&limit=1');
    assert.deepEqual(
      page1.items.map((i) => i.id),
      [b.own.id],
    );
    assert.ok(page1.next_cursor);
    const page2 = await list(sa, `?from=2026-10-01&to=2026-10-02&limit=1&cursor=${page1.next_cursor}`);
    assert.deepEqual(
      page2.items.map((i) => i.id),
      [a.own.id],
    );
    assert.equal(page2.next_cursor, null);
  });

  it('shows an adopted legacy report once, as a command case received at its original report time', async () => {
    const clock = app.deps.clock as unknown as { set(iso: string): void };
    clock.set('2026-10-03T01:00:00Z');
    sa = bearer(await signIn(app, staff('sa')));
    const f = await commandFixture(app, sa);
    const old = await legacyReport(f.citizen);
    clock.set('2026-10-05T01:00:00Z');
    sa = bearer(await signIn(app, staff('sa')));
    const r = await call('POST', `/staff/command-legacy-incidents/${old.id}/adopt`, sa, {
      client_uuid: randomUUID(),
      expected_version: (await app.deps.store.repo(C.incidents).require(old.id)).version,
      office_id: f.office.id,
      event_id: null,
      reason: 'Synthetic adoption for the register test',
    });
    assert.equal(r.statusCode, 200, r.body);
    const rows = (await list(sa)).items.filter((i) => i.id === old.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind, 'command');
    assert.equal(rows[0]!.source.channel, 'legacy_adopted');
    const mirror = await app.deps.store.repo(C.incidents).require(old.id),
      adopted = await app.deps.store.repo(C.commandCases).require(old.id);
    assert.equal(rows[0]!.received_at, mirror.created_at);
    assert.ok(mirror.created_at.startsWith('2026-10-03'));
    assert.equal(rows[0]!.adopted_at, adopted.created_at);
    assert.ok(adopted.created_at.startsWith('2026-10-05'));
    assert.deepEqual((await list(sa, '?from=2026-10-03&to=2026-10-03')).items.map((i) => i.id).sort(), [f.own.id, old.id].sort());
    assert.ok(
      (await list(sa, '?source=legacy')).items.some((i) => i.id === old.id),
      'adopted rows count as legacy-sourced',
    );
  });

  it('defaults to the last 90 Manila days when no range is given, so a large store never blocks the page', async () => {
    const clock = app.deps.clock as unknown as { set(iso: string): void };
    clock.set('2026-06-01T01:00:00Z');
    sa = bearer(await signIn(app, staff('sa')));
    const old = await commandFixture(app, sa);
    clock.set('2026-10-10T01:00:00Z');
    sa = bearer(await signIn(app, staff('sa')));
    const recent = await commandFixture(app, sa);
    const body = (await list(sa)) as Body & { range: { from: string; to: string; defaulted: boolean } };
    assert.deepEqual(body.range, { from: '2026-07-13', to: '2026-10-10', defaulted: true });
    assert.ok(body.items.some((i) => i.id === recent.own.id));
    assert.ok(!body.items.some((i) => i.id === old.own.id));
    const explicit = (await list(sa, '?from=2026-06-01')) as Body & { range: { from: string; to: string | null; defaulted: boolean } };
    assert.deepEqual(explicit.range, { from: '2026-06-01', to: null, defaulted: false });
    assert.ok(explicit.items.some((i) => i.id === old.own.id));
  });

  it('lets a browser portal read the export headers (CORS)', async () => {
    const r = await app.inject({
      method: 'GET',
      url: '/api/v1/staff/incident-register',
      headers: { ...sa, origin: 'http://localhost:4200' },
    });
    const exposed = String(r.headers['access-control-expose-headers'] ?? '');
    for (const h of ['x-export-rows', 'x-export-families', 'x-export-partial']) assert.ok(exposed.includes(h), exposed);
  });

  it('summary counts per store with the same scope', async () => {
    const f = await commandFixture(app, sa);
    await legacyReport(f.citizen);
    const r = await call('GET', '/staff/incident-register/summary', sa);
    assert.equal(r.statusCode, 200, r.body);
    const s = r.json().sources;
    const all = await list(sa, '?limit=100');
    assert.equal(s.command.data.total, all.items.filter((i) => i.kind === 'command').length);
    assert.equal(s.legacy.data.total, all.items.filter((i) => i.kind === 'legacy').length);
    assert.ok(s.command.data.by_source.resident_app >= 1);
    const auditor = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('GET', '/staff/incident-register/summary', auditor)).json().sources.command.data, null);
  });

  it('a report reviewed as a duplicate or not actionable says so and no longer counts as received, here and on the overview', async () => {
    const figures = async () => {
      const read = async (url: string) => {
        const r = await call('GET', url, sa);
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const register = (await read('/staff/incident-register/summary')).sources.command.data,
        overview = await read('/staff/sakuna-analytics/incidents');
      const c = overview.command.data;
      for (const d of [register, c]) {
        const steps = Object.values(d.by_phase as Record<string, number>).reduce((n, v) => n + v, 0);
        assert.equal(steps + d.received_decided.duplicate + d.received_decided.not_actionable, d.total, 'every report is counted once');
      }
      assert.equal(register.by_phase.received ?? 0, c.by_phase.received);
      assert.deepEqual(register.received_decided, c.received_decided);
      assert.equal(overview.active.awaiting_validation, c.by_phase.received);
      return { received: c.by_phase.received as number, decided: c.received_decided, active: overview.active };
    };
    const start = await figures();
    const fresh = await commandFixture(app, sa);
    const made = new Map<string, string | null>([[fresh.own.id, null]]);
    for (const decision of ['duplicate', 'not_actionable', 'needs_information', 'validate'] as const) {
      const f = await commandFixture(app, sa);
      const triage = {
        ...f.triage,
        decision,
        ...(decision === 'validate' ? {} : { requirements: [] }),
        duplicate_of: decision === 'duplicate' ? fresh.own.id : null,
      };
      await f.request('POST', `${f.path}/verify`, { client_uuid: randomUUID(), expected_version: f.bundle.incident.version, triage });
      made.set(f.own.id, decision);
    }
    const now = await figures();
    // The new one and the one that needs more information still wait to be validated.
    assert.equal(now.received, start.received + 2);
    assert.deepEqual(now.decided, { duplicate: start.decided.duplicate + 1, not_actionable: start.decided.not_actionable + 1 });
    assert.equal(now.active.total, start.active.total + 5, 'all five are still active');
    const rows = (await list(sa, '?limit=100')).items;
    for (const [id, decision] of made) {
      assert.equal(rows.find((i) => i.id === id)!.decision, decision, String(decision));
      assert.equal(now.active.items.find((i: { id: string }) => i.id === id).decision, decision);
    }
    const legacy = await legacyReport(fresh.citizen);
    assert.equal((await list(sa, '?limit=100')).items.find((i) => i.id === legacy.id)!.decision, null);
  });

  it("reads a legacy photo under the report's own gate, and refuses command-managed reports", async () => {
    const f = await commandFixture(app, sa);
    const fileId = await uploadAs(app, f.citizen, 'incident_photo');
    const legacy = await legacyReport(f.citizen, { photo_file_id: fileId });
    const plain = await legacyReport(f.citizen);
    const r = await call('GET', `/staff/incidents/${legacy.ref}/photo`, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(String(r.headers['content-type']), /^image\//);
    assert.match(String(r.headers['cache-control']), /no-store/);
    assert.ok(r.rawPayload.length > 0);
    const auditor = bearer(await signIn(app, staff('viewer')));
    assert.equal((await call('GET', `/staff/incidents/${legacy.id}/photo`, auditor)).statusCode, 200);
    assert.equal((await call('GET', `/staff/incidents/${plain.id}/photo`, sa)).json().error.code, 'NO_PHOTO');
    assert.equal((await call('GET', `/staff/incidents/${f.own.id}/photo`, sa)).json().error.code, 'COMMAND_ENDPOINT_REQUIRED');
    assert.equal((await call('GET', '/staff/incidents/nope/photo', sa)).statusCode, 404);
    const none = await grant('viewer', 'lgu', { subs: ['hotlines'], items: { Hotlines: ['View'] } });
    assert.equal((await call('GET', `/staff/incidents/${legacy.id}/photo`, none)).statusCode, 403);
    const tawad = bearer(await signIn(app, staff('tawad1')));
    assert.notEqual(f.bundle.incident.barangay, 'Tawad', 'the synthetic reporter lives outside Tawad');
    assert.equal((await call('GET', `/staff/incidents/${legacy.id}/photo`, tawad)).json().error.code, 'OUT_OF_SCOPE');
    // Scope is checked before "is this an app report?": an out-of-scope caller cannot tell an app report from any other.
    for (const path of [
      `/staff/incidents/${f.bundle.incident.ref}/photo`,
      `/staff/incidents/${f.bundle.incident.ref}`,
      `/staff/incidents/${f.own.id}`,
    ]) {
      const r = await call('GET', path, tawad);
      assert.equal(r.statusCode, 403, path);
      assert.equal(r.json().error.code, 'OUT_OF_SCOPE', path);
    }
    assert.equal(
      (await call('GET', `/staff/incidents/${f.bundle.incident.ref}`, sa)).json().error.code,
      'COMMAND_ENDPOINT_REQUIRED',
      'in scope: still told to use the command route',
    );
  });

  it('withholds the reporter contact until the policy is on, then gives it to responders with an audit row', async () => {
    const f = await commandFixture(app, sa);
    const off = await call('GET', `/staff/command-incidents/${f.own.id}/reporter`, sa);
    assert.equal(off.statusCode, 403);
    assert.equal(off.json().error.code, 'POLICY_PENDING');
    app.config.INCIDENT_REPORTER_CONTACT = 'on';
    const r = await call('GET', `/staff/command-incidents/${f.own.id}/reporter`, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(Object.keys(r.json()).sort(), ['mobile', 'name']);
    const audit = await app.deps.store.repo(C.auditLog).find({ where: { action: 'command.reporter_read', entity_id: f.own.id } });
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0]!.after, { fields: ['name', 'mobile'] });
    const intake = await staffIntake(f.bundle.incident.barangay_id, f.office.id);
    assert.equal((await call('GET', `/staff/command-incidents/${intake.id}/reporter`, sa)).json().error.code, 'NO_RESIDENT_REPORTER');
    const viewOnly = await grant('viewer', 'lgu', { subs: ['command-and-response'], items: { 'Command & response': ['View'] } }, [
      f.office.id,
    ]);
    assert.equal((await call('GET', `/staff/command-incidents/${f.own.id}/reporter`, viewOnly)).statusCode, 403);
  });
});
