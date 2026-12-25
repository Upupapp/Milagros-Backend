import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import type { MockChannel } from '../../src/adapters/notify/mock.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { CASE_NOTICES, CASE_NOTICE_SETTING, setEnabledCaseNotices } from '../../src/modules/notifications/case-notices.ts';
import {
  CASE_NOTICE_RULINGS,
  FEE_AND_RELIEF_NOTICE_KEYS,
  applyCaseNoticeRulings,
  caseNoticeRulingSetting,
} from '../../src/modules/notifications/case-notice-rulings.ts';
import { bearer, buildDemoApp, PERLITA, signIn } from '../helpers.ts';
import { staff, verifiedCitizen } from '../request-helpers.ts';
import { commandData, commandFixture, commandReviewer } from '../command-fixtures.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { normalArrivalFixture } from '../normal-arrival-fixtures.ts';
import { normalTransferFixture } from '../normal-transfer-fixtures.ts';
import { Options as CheckoutOptions } from '../../src/modules/normal-checkout/schemas.ts';

/**
 * P1-PRE-04 / P1-MDR-01 / P1-MSW-03 (IG-39): resident case-update notices. A notice is sent only while the
 * `resident_case_notices` setting enables it; the services emit regardless. The command notices, and (a second ruling)
 * the relief and fee notices, are on by owner ruling of 18 Nov 2026 (case-notice-rulings.ts, applied at boot); the family
 * evacuation notices stay off (Q-06).
 */
/** The registry order (stage order); the manual clock gives every row the same timestamp. */
const ORDER = Object.keys(CASE_NOTICES);
const COMMAND_KEYS = Object.keys(CASE_NOTICES).filter((k) => k.startsWith('command.'));
/** What a fresh backend turns on at boot: both owner rulings of 18 Nov 2026. */
const BOOT_KEYS = [...COMMAND_KEYS, ...FEE_AND_RELIEF_NOTICE_KEYS].sort();
const enable = (app: FastifyInstance, keys: string[]) => app.deps.store.run((tx) => setEnabledCaseNotices(tx, keys));
const userIdOf = async (app: FastifyInstance, email: string) => (await app.deps.store.repo(C.users).findOne({ email }))!.id;
const caseNotes = async (app: FastifyInstance, userId: string) => {
  await app.deps.background.drain();
  return (await app.deps.store.repo(C.notifications).all({ user_id: userId }))
    .filter((n) => n.kind.startsWith('case.'))
    .sort((a, b) => ORDER.indexOf(a.data['notice']!) - ORDER.indexOf(b.data['notice']!));
};
const events = (app: FastifyInstance, type: string) => app.deps.store.repo(C.outboxEvents).all({ type });

describe('resident case-update notices: command reports', () => {
  let app: FastifyInstance;
  let sa: Record<string, string>;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-09T01:00:00.000Z') });
    sa = bearer(await signIn(app, staff('sa')));
  });
  afterEach(() => app.close());

  it('emits on every phase change but sends nothing when the setting is emptied', async () => {
    await enable(app, []);
    const f = await commandFixture(app, sa, 'closed');
    const perlita = await userIdOf(app, PERLITA);
    const emitted = (await events(app, 'command.phase_changed')).filter((e) => e.entity_id === f.own.id);
    assert.deepEqual(emitted.map((e) => e.payload['phase']).sort(), ['closed', 'closure_review', 'dispatched', 'responding', 'validated']);
    assert.ok(emitted.every((e) => e.payload['user_id'] === perlita && e.payload['ref'] === f.own.ref));
    assert.deepEqual(await caseNotes(app, perlita), []);
    assert.equal(
      (app.deps.channel as MockChannel).sent.filter((m) => m.transport === 'push' && JSON.stringify(m).includes('case.')).length,
      0,
    );
  });

  it('owner ruling (18 Nov 2026): out of the box, one inbox row per phase change with the deep link and status label, pushed', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const citizen = bearer(await signIn(app, PERLITA));
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/devices',
          headers: citizen,
          payload: { push_token: 'tok-synthetic-case-0001', platform: 'android' },
        })
      ).statusCode,
      201,
    );
    const f = await commandFixture(app, sa, 'closed');
    const notes = await caseNotes(app, perlita);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.data['status']]),
      [
        ['case.command.validated', 'Under Review'],
        ['case.command.dispatched', 'Assigned'],
        ['case.command.responding', 'Processing'],
        ['case.command.closure_review', 'Under Verification'],
        ['case.command.closed', 'Completed'],
      ],
    );
    for (const n of notes) {
      assert.equal(n.category, 'requests');
      assert.equal(n.deep_link, `milagros://command-reports/${f.own.id}`);
      assert.equal(n.data['case_id'], f.own.id);
      assert.equal(n.data['ref'], f.own.ref);
      // BE-22 (owner wording, 18 Nov 2026): the title names the report and its status; the body is the app's stage line.
      assert.equal(n.title, `Incident report ${f.own.ref} · ${n.data['status']}`);
      assert.ok(!n.body.includes(n.data['status']!), n.body);
    }
    // The Processing notice carries, on its own line, the message the staff wrote for the resident with that update.
    assert.equal(
      notes.find((n) => n.kind === 'case.command.responding')!.body,
      'Responders are working on your report.\nSynthetic response update recorded',
    );
    assert.equal(notes.find((n) => n.kind === 'case.command.dispatched')!.body, 'A response team has been assigned to your report.');
    // The resident reads them through the inbox the app uses.
    const inbox = await app.inject({ method: 'GET', url: '/api/v1/citizen/notifications?channel=requests', headers: citizen });
    assert.equal(inbox.statusCode, 200, inbox.body);
    const item = inbox.json().items.find((i: { kind: string }) => i.kind === 'case.command.validated');
    assert.equal(item.deep_link, `milagros://command-reports/${f.own.id}`);
    assert.equal(item.data.notice, 'command.validated');
    // Push went through the (fake) channel with the deep link in its data.
    const pushes = (app.deps.channel as MockChannel).sent.filter((m) => m.transport === 'push') as Array<{
      message: { data: Record<string, string> };
    }>;
    const validated = pushes.find((m) => m.message.data['kind'] === 'case.command.validated');
    assert.ok(validated, 'pushed');
    assert.equal(validated.message.data['deep_link'], `milagros://command-reports/${f.own.id}`);
    assert.deepEqual(
      (await app.deps.store.repo(C.deliveryLog).all({ notification_id: notes[0]!.id })).map((l) => l.status),
      ['sent'],
    );
  });

  it('enables events one by one: only the listed phases notify', async () => {
    await enable(app, ['command.closed']);
    await commandFixture(app, sa, 'closed');
    assert.deepEqual(
      (await caseNotes(app, await userIdOf(app, PERLITA))).map((n) => n.kind),
      ['case.command.closed'],
    );
  });

  it('E2E 10 Dec 2026: a not-actionable review tells the resident (Under Review), once; closing it says no team was sent', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const f = await commandFixture(app, sa);
    const verify = async (version: number, notes = f.triage.notes) => {
      const r = await app.inject({
        method: 'POST',
        url: `/api/v1${f.path}/verify`,
        headers: sa,
        payload: { client_uuid: randomUUID(), expected_version: version, triage: { ...f.triage, decision: 'not_actionable', notes } },
      });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    };
    let b = await verify(f.bundle.incident.version);
    assert.equal(b.incident.phase, 'received');
    let notes = await caseNotes(app, perlita);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.data['status'], n.data['outcome']]),
      [['case.command.review_outcome', 'Under Review', 'not_actionable']],
    );
    assert.equal(notes[0]!.title, `Incident report ${f.own.ref} · Under Review`);
    assert.equal(notes[0]!.body, 'Staff reviewed your report and found nothing a response team can act on, so no team will be sent.');
    assert.equal(notes[0]!.deep_link, `milagros://command-reports/${f.own.id}`);
    assert.equal((await events(app, 'command.review_recorded')).filter((e) => e.entity_id === f.own.id).length, 1);
    assert.equal((await events(app, 'command.phase_changed')).filter((e) => e.entity_id === f.own.id).length, 0);
    // Recording the same finding again (a corrected note) tells the resident nothing new.
    b = await verify(b.incident.version, 'Corrected private synthetic note');
    assert.equal(b.incident.triage.notes, 'Corrected private synthetic note');
    assert.equal((await caseNotes(app, perlita)).length, 1);
    // Closure straight from Submitted (the exception path): Under Verification, without "the response is finished".
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1${f.path}/closure`,
      headers: sa,
      payload: {
        client_uuid: randomUUID(),
        expected_version: b.incident.version,
        closure: {
          outcome: 'resolved',
          summary: 'Private synthetic review: nothing to respond to',
          people: 0,
          evidence_ids: [],
          exception: 'Synthetic exception: reviewed as not actionable',
          handoff_required: false,
          no_handoff_reason: 'No response, so no receiving handoff',
          followup_owner_person_id: null,
          followup: '',
        },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    notes = await caseNotes(app, perlita);
    const closing = notes.find((n) => n.kind === 'case.command.closure_review')!;
    assert.equal(closing.data['status'], 'Under Verification');
    assert.equal(closing.body, 'Staff reviewed your report and are closing it without sending a response team.');
  });

  it('E2E 10 Dec 2026: a duplicate review tells the resident it is followed up with the other report', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const first = await commandFixture(app, sa);
    const f = await commandFixture(app, sa);
    const r = await app.inject({
      method: 'POST',
      url: `/api/v1${f.path}/verify`,
      headers: sa,
      payload: {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        triage: { ...f.triage, decision: 'duplicate', duplicate_of: first.own.id },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    const notes = (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.data['status'], n.data['outcome']]),
      [['case.command.review_outcome', 'Under Review', 'duplicate']],
    );
    assert.equal(
      notes[0]!.body,
      'Staff reviewed your report and found it is about an incident already reported. It is followed up with that report.',
    );
  });

  for (const decision of ['not_actionable', 'duplicate'] as const)
    it(`11 Dec 2026 (the team, on the owner's behalf): a ${decision} report closed says so, and Under Verification carries the staff message`, async () => {
      const perlita = await userIdOf(app, PERLITA);
      const first = decision === 'duplicate' ? await commandFixture(app, sa) : null;
      const f = await commandFixture(app, sa);
      let b = await f.request('POST', `${f.path}/verify`, {
        client_uuid: randomUUID(),
        expected_version: f.bundle.incident.version,
        triage: { ...f.triage, decision, ...(first ? { duplicate_of: first.own.id } : {}) },
      });
      b = await f.request('POST', `${f.path}/closure`, {
        client_uuid: randomUUID(),
        expected_version: b.incident.version,
        closure: {
          outcome: 'resolved',
          summary: 'Private synthetic review: nothing to respond to',
          people: 0,
          evidence_ids: [],
          exception: 'Synthetic exception: reviewed, no response',
          handoff_required: false,
          no_handoff_reason: 'No response, so no receiving handoff',
          followup_owner_person_id: null,
          followup: '',
        },
        public_message: 'Synthetic update the resident sees',
      });
      const reviewer = await commandReviewer(app, sa, f.office.id);
      await f.request(
        'POST',
        `${f.path}/review`,
        {
          client_uuid: randomUUID(),
          expected_version: b.incident.version,
          decision: 'approve',
          reason: 'Independent synthetic review',
          evidence_attested: true,
          evidence_digest: b.evidence_digest,
        },
        reviewer,
      );
      const notes = (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id);
      assert.deepEqual(
        notes.map((n) => n.kind),
        ['case.command.closure_review', 'case.command.closed', 'case.command.review_outcome'],
      );
      assert.equal(
        notes.find((n) => n.kind === 'case.command.closure_review')!.body,
        'Staff reviewed your report and are closing it without sending a response team.\nSynthetic update the resident sees',
      );
      const closed = notes.find((n) => n.kind === 'case.command.closed')!;
      assert.equal(closed.title, `Incident report ${f.own.ref} · Completed`);
      assert.equal(
        closed.body,
        decision === 'not_actionable'
          ? 'Your report is closed. Staff found nothing a response team could act on, so no team was sent. Thank you for reporting.'
          : 'Your report is closed. Staff found it is about an incident already reported, and it is followed up with that report. ' +
              'Thank you for reporting.',
      );
    });

  it("11 Dec 2026 (the team, on the owner's behalf): the resident is told when responders arrive, once per dispatch; not for other updates", async () => {
    const perlita = await userIdOf(app, PERLITA);
    const f = await commandFixture(app, sa, 'dispatched');
    let version = f.bundle.incident.version as number;
    const respond = async (action: string, public_message = '') => {
      const b = await f.request('POST', `${f.path}/response`, {
        client_uuid: randomUUID(),
        expected_version: version,
        action,
        occurred_at: app.deps.clock.now().toISOString(),
        notes: 'Private synthetic response note',
        people: 0,
        evidence_ids: [],
        public_message,
      });
      version = b.incident.version;
      return (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id);
    };
    // The first response is the arrival: one notice, the arrival (Processing), in place of the stock Processing notice.
    let notes = await respond('arrived', 'Synthetic team is at the site');
    assert.deepEqual(
      notes.map((n) => n.kind),
      ['case.command.validated', 'case.command.dispatched', 'case.command.responders_arrived'],
    );
    const arrived = notes.at(-1)!;
    assert.equal(arrived.title, `Incident report ${f.own.ref} · Processing`);
    assert.equal(arrived.body, 'Responders have arrived at the reported location.\nSynthetic team is at the site');
    assert.deepEqual(
      [arrived.data['status'], arrived.data['kind'], arrived.deep_link],
      ['Processing', 'arrived', `milagros://command-reports/${f.own.id}`],
    );
    // 14 Dec 2026: helping with a message for the resident is an update notice; a plain update without a message and a
    // second arrival for the same dispatch send nothing new.
    notes = await respond('assistance_started', 'Synthetic help under way');
    assert.equal(notes.length, 4);
    const update = notes.find((n) => n.kind === 'case.command.update_posted')!;
    assert.equal(update.title, `Incident report ${f.own.ref} · Processing`);
    assert.equal(update.body, 'Staff posted an update on your report.\nSynthetic help under way');
    await respond('update');
    notes = await respond('arrived');
    assert.equal(notes.length, 4);
    assert.equal((await events(app, 'command.responders_arrived')).filter((e) => e.entity_id === f.own.id).length, 1);
  });

  it('14 Dec 2026 (live Flow 2): "help is on the way" tells the resident once per dispatch, and a staff message reaches them', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const f = await commandFixture(app, sa, 'dispatched');
    let version = f.bundle.incident.version as number;
    const respond = async (action: string, public_message = '') => {
      const b = await f.request('POST', `${f.path}/response`, {
        client_uuid: randomUUID(),
        expected_version: version,
        action,
        occurred_at: app.deps.clock.now().toISOString(),
        notes: 'Private synthetic response note',
        people: 0,
        evidence_ids: [],
        public_message,
      });
      version = b.incident.version;
      return (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id);
    };
    // En route as the first response, with no message: one notice, in place of the stock Processing notice.
    let notes = await respond('en_route');
    assert.deepEqual(
      notes.map((n) => n.kind),
      ['case.command.validated', 'case.command.dispatched', 'case.command.responders_en_route'],
    );
    const onTheWay = notes.at(-1)!;
    assert.equal(onTheWay.title, `Incident report ${f.own.ref} · Processing`);
    assert.equal(onTheWay.body, 'Responders are on the way.');
    assert.deepEqual([onTheWay.data['kind'], onTheWay.deep_link], ['en_route', `milagros://command-reports/${f.own.id}`]);
    // A second en route for the same dispatch, without a message, sends nothing; the arrival still does.
    assert.equal((await respond('en_route')).length, 3);
    notes = await respond('arrived');
    assert.equal(notes.length, 4);
    assert.ok(notes.some((n) => n.kind === 'case.command.responders_arrived'));
    // A message on a plain update reaches the resident once; the same words again send nothing.
    notes = await respond('update', 'Synthetic: the road to the house is clear');
    assert.equal(notes.length, 5);
    assert.equal(
      notes.find((n) => n.kind === 'case.command.update_posted')!.body,
      'Staff posted an update on your report.\nSynthetic: the road to the house is clear',
    );
    assert.equal((await respond('update', 'Synthetic: the road to the house is clear')).length, 5);
  });

  it('25 Dec 2026: a dispatch cancelled before the team started tells the resident, in the notice and in the progress', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const f = await commandFixture(app, sa, 'dispatched');
    const unit = await app.deps.store.repo(C.commandResources).require(f.resource.id);
    await f.request('POST', `${f.path}/cancel`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      reason: 'Private synthetic reason: sent to a more urgent call',
      resource_versions: { [unit.id]: unit.version },
    });
    const said =
      'The team assigned to your report was called back, so no team is on the way now. The MDRRMO is looking at your report again.';
    const reviewed = (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id && n.kind === 'case.command.validated');
    assert.deepEqual(
      reviewed.map((n) => [n.title, n.body]).sort(),
      [
        [`Incident report ${f.own.ref} · Under Review`, 'The MDRRMO has checked your report and is reviewing it.'],
        [`Incident report ${f.own.ref} · Under Review`, said],
      ].sort(),
    );
    const mine = await f.request('GET', `/citizen/command-reports/${f.own.id}`, undefined, f.citizen);
    assert.equal(mine.phase, 'validated');
    assert.equal(mine.tracking.at(-1).message, said);
    assert.ok(!JSON.stringify(mine).includes('Private synthetic reason'), 'the reason stays with staff');
  });

  it('11 Dec 2026: an arrival after an earlier response update still tells the resident; the Processing notice came first', async () => {
    const perlita = await userIdOf(app, PERLITA);
    const f = await commandFixture(app, sa, 'responding');
    await f.request('POST', `${f.path}/response`, {
      client_uuid: randomUUID(),
      expected_version: f.bundle.incident.version,
      action: 'arrived',
      occurred_at: app.deps.clock.now().toISOString(),
      notes: 'Private synthetic arrival note',
      people: 0,
      evidence_ids: [],
    });
    const notes = (await caseNotes(app, perlita)).filter((n) => n.data['case_id'] === f.own.id);
    assert.deepEqual(
      notes.map((n) => n.kind),
      ['case.command.validated', 'case.command.dispatched', 'case.command.responding', 'case.command.responders_arrived'],
    );
    assert.equal(notes.at(-1)!.body, 'Responders have arrived at the reported location.');
  });

  it('respects preferences: with Requests off the inbox row stays and the push is muted', async () => {
    await enable(app, ['command.validated']);
    const citizen = bearer(await signIn(app, PERLITA));
    await app.inject({
      method: 'POST',
      url: '/api/v1/devices',
      headers: citizen,
      payload: { push_token: 'tok-synthetic-case-0002', platform: 'android' },
    });
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/v1/citizen/notification-preferences',
          headers: citizen,
          payload: { channels: { requests: false } },
        })
      ).statusCode,
      200,
    );
    await commandFixture(app, sa, 'validated');
    const [n] = await caseNotes(app, await userIdOf(app, PERLITA));
    assert.ok(n);
    assert.deepEqual(
      (await app.deps.store.repo(C.deliveryLog).all({ notification_id: n.id })).map((l) => l.status),
      ['muted'],
    );
  });

  it('never duplicates: an idempotent command replay emits nothing and a retried handler job writes nothing new', async () => {
    await enable(app, ['command.validated']);
    const f = await commandFixture(app, sa, 'received');
    const perlita = await userIdOf(app, PERLITA);
    let bundle = await f.request('GET', f.path);
    const body = { client_uuid: randomUUID(), expected_version: bundle.incident.version, triage: f.triage };
    bundle = await f.request('POST', `${f.path}/verify`, body);
    assert.equal((await caseNotes(app, perlita)).length, 1);
    const replay = await app.inject({ method: 'POST', url: `/api/v1${f.path}/verify`, headers: sa, payload: body });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal((await events(app, 'command.phase_changed')).length, 1, 'a replay emits nothing');
    // Retry: run the handler job again for the same event.
    const [event] = await events(app, 'command.phase_changed');
    await app.deps.jobs.enqueue('event:notify-case-command.phase_changed', { event_id: event!.id }, { key: `retry-${randomUUID()}` });
    assert.equal((await caseNotes(app, perlita)).length, 1, 'a retried handler writes nothing new');
    // A second triage that keeps the phase (validated → validated) is a real change but not a phase change: no emit.
    assert.equal(bundle.incident.phase, 'validated');
    await f.request('POST', `${f.path}/verify`, {
      client_uuid: randomUUID(),
      expected_version: bundle.incident.version,
      triage: { ...f.triage, notes: 'Synthetic second review' },
    });
    assert.equal((await events(app, 'command.phase_changed')).length, 1);
    assert.equal((await caseNotes(app, perlita)).length, 1);
  });

  it('a non-Super-Admin with a temporary Command & response Verify grant validates and the resident is told', async () => {
    await enable(app, ['command.validated']);
    // Temporary synthetic grant (pending Q-01): the viewer gets View + Verify and the MDRRMO office, in this test app only.
    const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/v1/staff/users/viewer/grants',
          headers: sa,
          payload: {
            scope: 'lgu',
            tabs: { sakuna: { subs: ['command-and-response'], items: { 'Command & response': ['View', 'Verify'] } } },
          },
        })
      ).statusCode,
      200,
    );
    const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    assert.equal(
      (
        await app.inject({
          method: 'PUT',
          url: '/api/v1/staff/command-office-access/viewer',
          headers: sa,
          payload: { expected_version: acl?.version ?? 0, office_ids: [office.id] },
        })
      ).statusCode,
      200,
    );
    const officer = bearer(await signIn(app, staff('viewer')));
    const citizen = bearer(await signIn(app, PERLITA));
    const filed = await app.inject({
      method: 'POST',
      url: '/api/v1/citizen/command-reports',
      headers: citizen,
      payload: { client_uuid: randomUUID(), event_id: null, data: commandData() },
    });
    assert.equal(filed.statusCode < 300, true, filed.body);
    const id = filed.json().id as string;
    const bundle = await app.inject({ method: 'GET', url: `/api/v1/staff/command-incidents/${id}`, headers: officer });
    assert.equal(bundle.statusCode, 200, bundle.body);
    const triage = {
      decision: 'validate',
      severity: 'high',
      source: 'Synthetic field review',
      notes: 'Synthetic reviewed needs/location/source',
      location_reviewed: true,
      source_checked: true,
      needs_reviewed: true,
      duplicates_checked: true,
      duplicate_of: null,
      requirements: [{ capability: 'general', quantity: 1, unit: 'units' }],
    };
    const v = await app.inject({
      method: 'POST',
      url: `/api/v1/staff/command-incidents/${id}/verify`,
      headers: officer,
      payload: { client_uuid: randomUUID(), expected_version: bundle.json().incident.version, triage },
    });
    assert.equal(v.statusCode, 200, v.body);
    const notes = await caseNotes(app, await userIdOf(app, PERLITA));
    assert.deepEqual(
      notes.map((n) => [n.kind, n.deep_link]),
      [['case.command.validated', `milagros://command-reports/${id}`]],
    );
    const event = (await events(app, 'command.phase_changed'))[0]!;
    assert.notEqual(event.actor_user_id, null);
  });

  it('ignores unknown keys in the setting and refuses them when written', async () => {
    await app.deps.store.run(async (tx) => {
      const row = (await tx.repo(C.systemSettings).findOne({ key: CASE_NOTICE_SETTING }))!;
      await tx.repo(C.systemSettings).update(row.id, { value: { enabled: ['command.nope', 42, 'command.validated'] } });
    });
    await commandFixture(app, sa, 'dispatched');
    assert.deepEqual(
      (await caseNotes(app, await userIdOf(app, PERLITA))).map((n) => n.kind),
      ['case.command.validated'],
    );
    await assert.rejects(enable(app, ['command.nope']), /Unknown case notice/);
  });
});

describe('resident case-update notices: relief and family evacuation', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  it('relief decision and physical writes notify with no status word and a relief deep link, only when enabled', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00.250Z') });
    const f = await physicalFixture(app);
    const perlita = await userIdOf(app, PERLITA);
    const off = await f.approved();
    await f.reserve(off.id);
    assert.deepEqual(
      (await events(app, 'relief.tracking_changed'))
        .filter((e) => e.entity_id === off.id)
        .map((e) => e.payload['change'])
        .sort(),
      ['approve', 'reserve'],
    );
    // On out of the box (owner ruling of 18 Nov 2026, fee_and_relief_notices); turned off here, nothing is sent.
    assert.deepEqual(
      (await caseNotes(app, perlita)).map((n) => n.kind),
      ['case.relief.approve', 'case.relief.reserve'],
    );
    await app.deps.store.run(async (tx) => {
      for (const n of await tx.repo(C.notifications).all({ user_id: perlita })) await tx.repo(C.notifications).delete(n.id);
    });
    await enable(app, []);
    const quiet = await f.approved();
    assert.ok(quiet);
    assert.deepEqual(await caseNotes(app, perlita), [], 'off when the setting lists none');
    await enable(app, ['relief.approve', 'relief.reserve', 'relief.release']);
    const on = await f.approved();
    await f.reserve(on.id);
    await f.release(on.id);
    const notes = await caseNotes(app, perlita);
    assert.deepEqual(
      notes.map((n) => n.kind),
      ['case.relief.approve', 'case.relief.reserve', 'case.relief.release'],
    );
    assert.deepEqual(
      notes.map((n) => [n.title.split(': ')[1], n.body]),
      [
        ['accepted', 'Staff accepted your relief request. Open it to see the item and quantity.'],
        ['supplies held for you', 'Supplies are being held for your request. Open it to follow it; this is not yet the handover.'],
        [
          'pack being handed out',
          'Staff are handing out your pack. It is not yet recorded as collected. Open your request to see the quantity.',
        ],
      ],
    );
    for (const n of notes) {
      assert.equal(n.deep_link, `milagros://relief/${on.id}`);
      assert.equal(n.data['intake_id'], on.id);
      assert.match(n.title, /^Relief request(, .+)?: /);
    }
  });

  it('family registry and arrival notify with a family-evacuation deep link, only when enabled', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    await enable(app, ['evacuation.arrive']);
    const f = await normalArrivalFixture(app);
    const perlita = await userIdOf(app, PERLITA);
    const emitted = (await events(app, 'evacuation.family_changed')).map((e) => e.payload['change']);
    assert.deepEqual(emitted, ['registry'], 'the registry emits; drafts do not');
    assert.deepEqual(await caseNotes(app, perlita), [], 'registry notice is not enabled');
    await f.arrive();
    assert.deepEqual(
      (await events(app, 'evacuation.family_changed')).map((e) => e.payload['change']).sort(),
      ['arrive', 'registry'],
      'draft and confirm do not emit',
    );
    const notes = await caseNotes(app, perlita);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.deep_link, n.category]),
      [['case.evacuation.arrive', 'milagros://family-evacuation', 'requests']],
    );
    assert.equal(notes[0]!.body, 'Your family’s evacuation record was updated. Open it to see the latest.');
  });
  it('transfer reservation and checkout emit family changes; staff-only drafts and confirmations do not', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    const f = await normalTransferFixture(app);
    const perlita = await userIdOf(app, PERLITA);
    await f.reserve();
    const changes = async () =>
      (await events(app, 'evacuation.family_changed'))
        .filter((e) => e.entity_id === f.aggregateId)
        .map((e) => e.payload['change'])
        .sort();
    assert.deepEqual(await changes(), ['arrive', 'registry', 'transfer_reserve']);
    // Checkout of a member still present (the second one), through the normal checkout API.
    const root = '/staff/normal-checkout',
      key = () => ({ contract: 'S06-CHECKOUT-1' as const, client_uuid: randomUUID(), attempt_id: randomUUID() });
    const ids = [f.memberIds[1]!];
    let r = await f.call(
      'GET',
      `${root}/families/${f.aggregateId}/source-options?contract=S06-CHECKOUT-1&member_ids=${ids.join(',')}`,
      f.operator,
    );
    assert.equal(r.statusCode, 200, r.body);
    const s = CheckoutOptions.parse(r.json());
    assert.ok(s.selection, r.body);
    const departure = {
      reported_destination: { status: 'not_known_or_not_provided' as const, detail: null },
      follow_up_note: { status: 'recorded' as const, detail: 'Synthetic follow-up' },
    };
    r = await f.call('POST', `${root}/drafts`, f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: s.aggregate_version,
      draft_id: null,
      expected_draft_version: 0,
      selection: s.selection,
      departure,
    });
    assert.equal(r.statusCode, 200, r.body);
    let o = r.json().original;
    r = await f.call('POST', `${root}/confirmations`, f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      draft_id: o.draft_id,
      expected_draft_version: o.draft_version,
      selection_hash: o.selection_hash,
      physical_confirmed: true,
      manual_source: 'Synthetic physical departure attestation',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(await changes(), ['arrive', 'registry', 'transfer_reserve'], 'draft and confirmation do not emit');
    o = r.json().original;
    r = await f.call('POST', `${root}/checkouts`, f.operator, {
      ...key(),
      aggregate_id: f.aggregateId,
      expected_version: o.aggregate_version,
      draft_id: o.draft_id,
      expected_draft_version: o.draft_version,
      confirmation_id: o.confirmation_id,
      selection_hash: o.selection_hash,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(await changes(), ['arrive', 'checkout', 'registry', 'transfer_reserve']);
    assert.ok((await events(app, 'evacuation.family_changed')).every((e) => e.payload['user_id'] === perlita));
    assert.deepEqual(await caseNotes(app, perlita), [], 'off by default');
  });
});

describe('resident case-update notices: QA follow-up paths', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  it('a relief variance resolution notifies under relief.resolve_variance, the kind the service emits', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-19T00:00:00.250Z') });
    await enable(app, ['relief.resolve_variance']);
    const f = await physicalFixture(app),
      { id, root } = await f.approved();
    await f.reserve(id);
    await f.release(id);
    await f.okay('POST', root + '/receipts', f.reviewer, await f.receiveBody(id));
    const c = await f.context(id);
    await f.okay('POST', root + '/variance-resolutions', f.reviewer, {
      ...f.expected(c),
      expected_receipt: { id: c.receipt.id, version: c.receipt.version },
      expected_variance: { id: c.variance.id, version: c.variance.version },
      resolution: {
        kind: 'acknowledged_no_stock_change',
        source: 'SYNTHETIC variance evidence',
        citizen_reason: 'SYNTHETIC follow-up acknowledged',
      },
    });
    assert.ok((await events(app, 'relief.tracking_changed')).some((e) => e.payload['change'] === 'resolve_variance'));
    const notes = await caseNotes(app, await userIdOf(app, PERLITA));
    assert.deepEqual(
      notes.map((n) => [n.kind, n.deep_link]),
      [['case.relief.resolve_variance', `milagros://relief/${id}`]],
    );
  });

  it('transfer depart and receive notify with the family-evacuation link', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    await enable(app, ['evacuation.transfer_depart', 'evacuation.transfer_receive']);
    const f = await normalTransferFixture(app);
    const r = await f.reserve();
    await f.physical('depart', r.body.transfer_id);
    await f.physical('receive', r.body.transfer_id);
    const notes = await caseNotes(app, await userIdOf(app, PERLITA));
    assert.deepEqual(
      notes.map((n) => [n.kind, n.deep_link]),
      [
        ['case.evacuation.transfer_depart', 'milagros://family-evacuation'],
        ['case.evacuation.transfer_receive', 'milagros://family-evacuation'],
      ],
    );
  });

  it('the legacy staff registry route notifies once; the normal-arrival registry still emits exactly once', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-10-18T00:00:00Z') });
    await enable(app, ['evacuation.registry']);
    const f = await normalArrivalFixture(app);
    assert.equal(
      (await events(app, 'evacuation.family_changed')).filter((e) => e.entity_id === f.aggregateId).length,
      1,
      'normal-arrival registry: one emit, not two',
    );
    assert.deepEqual(
      (await caseNotes(app, await userIdOf(app, PERLITA))).map((n) => n.kind),
      ['case.evacuation.registry'],
    );
    // POST /staff/evacuation-families (the portal's evacuees page), by the fixture's non-Super-Admin operator.
    const who = await verifiedCitizen(app, { first: 'Registry', last: 'Synthetic', mobile: '09178887771', barangay: 'Matanglad' });
    const household = await f.call('GET', '/citizen/household', who.h);
    assert.equal(household.statusCode, 200, household.body);
    const body = { client_uuid: randomUUID(), family_id: household.json().family.familyId, office_id: f.office.id };
    const reg = await f.call('POST', '/staff/evacuation-families', f.operator, body);
    assert.equal(reg.statusCode, 200, reg.body);
    const id = reg.json().snapshot.id as string;
    const replay = await f.call('POST', '/staff/evacuation-families', f.operator, body);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal((await events(app, 'evacuation.family_changed')).filter((e) => e.entity_id === id).length, 1, 'a replay emits nothing');
    const notes = await caseNotes(app, who.userId);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.deep_link]),
      [['case.evacuation.registry', 'milagros://family-evacuation']],
    );
  });

  it('an admission confirmation that moves closure review back to responding notifies; one that keeps the phase does not', async () => {
    const clock = new ManualClock('2026-10-18T00:00:00Z');
    app = await buildDemoApp({}, { clock });
    await enable(app, []); // the owner ruling turned the command notices on at boot; start with them off
    const okay = async (method: 'GET' | 'POST' | 'PUT', path: string, h: Record<string, string>, body?: unknown) => {
      const r = await app.inject({ method, url: '/api/v1' + path, headers: h, ...(body ? { payload: body as object } : {}) });
      assert.ok(r.statusCode < 300, r.body);
      return r.json();
    };
    const f = await normalArrivalFixture(app);
    const c = await commandFixture(app, f.sa, 'responding');
    await okay('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: {
          subs: ['command-and-response', 'centre-readiness', 'evacuee-monitoring'],
          items: {
            'Command & response': ['View', 'Respond', 'Close'],
            'Centre readiness': ['View'],
            'Evacuee monitoring': ['View', 'Register evacuees', 'Manage evacuation', 'Receive evacuation', 'View evacuee needs'],
          },
        },
      },
    });
    const acl = await app.deps.store.repo(C.commandAccess).findOne({ person_id: 'viewer' });
    await okay('PUT', '/staff/command-office-access/viewer', f.sa, { expected_version: acl?.version ?? 0, office_ids: [c.office.id] });
    await okay('POST', c.path + '/response', f.sa, {
      client_uuid: randomUUID(),
      expected_version: (await okay('GET', c.path, f.sa)).incident.version,
      action: 'evacuees_transported',
      occurred_at: clock.now().toISOString(),
      notes: 'SYNTHETIC transport',
      people: 1,
      evidence_ids: [],
    });
    clock.advance(1000);
    const original = (await f.arrive()).outcome.original;
    await app.deps.background.drain(); // deliver everything emitted so far while the notice is still off
    await enable(app, ['command.responding']);
    const perlita = await userIdOf(app, PERLITA);
    const confirm = async () => {
      const x = await okay('GET', c.path + '/admission', f.operator);
      return okay('POST', c.path + '/admission', f.operator, {
        client_uuid: randomUUID(),
        expected_version: x.case_version,
        expected_link_revision: x.link_revision,
        transport_history_id: x.anchors[0].history_id,
        family_id: f.familyId,
        aggregate_id: f.aggregateId,
        member_ids: [f.memberIds[0]!],
        source_contract: 'S06-ARRIVAL-1',
        original_command_uuid: original.client_uuid,
        event_association_source: 'SYNTHETIC explicit association',
        correction_reason: x.link_revision ? 'SYNTHETIC deliberate reconfirmation' : '',
        selection_attested: true,
      });
    };
    assert.equal((await confirm()).incident.phase, 'responding');
    assert.deepEqual(await caseNotes(app, perlita), [], 'responding to responding is not a phase change');
    const b = await okay('GET', c.path, f.operator),
      x = await okay('GET', c.path + '/admission', f.operator);
    const proposal = await okay('POST', c.path + '/closure', f.operator, {
      client_uuid: randomUUID(),
      expected_version: b.incident.version,
      expected_admission_revision: x.link_revision,
      closure: {
        outcome: 'resolved',
        summary: 'SYNTHETIC transport resolved',
        people: 1,
        evidence_ids: [],
        exception: 'SYNTHETIC justified exercise evidence exception',
        handoff_required: false,
        no_handoff_reason: 'Admission separately verified; no handoff requested',
        followup_owner_person_id: null,
        followup: '',
      },
    });
    assert.equal(proposal.incident.phase, 'closure_review');
    await app.deps.background.drain();
    assert.deepEqual(await caseNotes(app, perlita), [], 'closure_review is not enabled');
    assert.equal((await confirm()).incident.phase, 'responding');
    const notes = await caseNotes(app, perlita);
    assert.deepEqual(
      notes.map((n) => [n.kind, n.data['status']]),
      [['case.command.responding', 'Processing']],
    );
    const emitted = (await events(app, 'command.phase_changed')).filter((e) => e.payload['action'] === 'admission');
    assert.deepEqual(
      emitted.map((e) => [e.payload['previous_phase'], e.payload['phase']]),
      [['closure_review', 'responding']],
    );
  });

  it('every change to the setting leaves one audit row with before and after; an unchanged list leaves none', async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-09T01:00:00.000Z') });
    const rows = () => app.deps.store.repo(C.auditLog).all({ entity: 'system_setting', entity_id: CASE_NOTICE_SETTING });
    await app.deps.store.run((tx) => setEnabledCaseNotices(tx, ['command.closed', 'command.validated'], 'system (test)'));
    await app.deps.store.run((tx) => setEnabledCaseNotices(tx, ['command.validated', 'command.closed'], 'system (test)'));
    await app.deps.store.run((tx) => setEnabledCaseNotices(tx, [], 'system (test)'));
    // Four rows: the two boot rulings' (from nothing to the command keys, then those plus the fee and relief keys; the
    // review outcome ruling of E2E 10 Dec 2026 finds its key already on and changes nothing), then the two real changes.
    const audit = await rows();
    assert.equal(audit.length, 4);
    const ruling = audit.find((r) => r.before === null)!;
    assert.deepEqual([ruling.actor_name, ruling.after], ['system (owner ruling 2026-11-18)', { enabled: [...COMMAND_KEYS].sort() }]);
    assert.ok(
      audit.some(
        (r) =>
          JSON.stringify(r.before) === JSON.stringify({ enabled: [...COMMAND_KEYS].sort() }) &&
          JSON.stringify(r.after) === JSON.stringify({ enabled: BOOT_KEYS }),
      ),
    );
    const first = audit.find(
      (r) =>
        r.actor_name === 'system (test)' &&
        JSON.stringify(r.after) === JSON.stringify({ enabled: ['command.closed', 'command.validated'] }),
    )!;
    const second = audit.find((r) => JSON.stringify(r.after) === JSON.stringify({ enabled: [] }))!;
    assert.deepEqual(
      [first.action, first.actor_user_id, first.before],
      ['settings.resident_case_notices.update', null, { enabled: BOOT_KEYS }],
    );
    assert.deepEqual([second.before, second.after], [{ enabled: ['command.closed', 'command.validated'] }, { enabled: [] }]);
  });
});

describe('resident case notices: owner rulings of 18 Nov 2026 (command, fee and relief notices on)', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildDemoApp({}, { clock: new ManualClock('2026-11-18T01:00:00.000Z') });
  });
  afterEach(() => app.close());
  const enabledNow = async () =>
    ((await app.deps.store.repo(C.systemSettings).findOne({ key: CASE_NOTICE_SETTING }))!.value as { enabled: string[] }).enabled;

  it('a fresh backend turns on every command, relief and fee notice at boot and nothing else, and records each ruling once', async () => {
    assert.deepEqual(await enabledNow(), BOOT_KEYS);
    assert.deepEqual(FEE_AND_RELIEF_NOTICE_KEYS, [
      ...Object.keys(CASE_NOTICES).filter((k) => k.startsWith('relief.')),
      'request.fee_assessed',
    ]);
    assert.ok(
      COMMAND_KEYS.length === 10 &&
        COMMAND_KEYS.includes('command.responders_en_route') &&
        COMMAND_KEYS.includes('command.update_posted') &&
        COMMAND_KEYS.includes('command.closure_review') &&
        COMMAND_KEYS.includes('command.review_outcome') &&
        COMMAND_KEYS.includes('command.responders_arrived'),
    );
    const setting = caseNoticeRulingSetting(CASE_NOTICE_RULINGS[0]!);
    const row = (await app.deps.store.repo(C.systemSettings).findOne({ key: setting }))!;
    assert.equal((row.value as { decided: string }).decided, '2026-11-18');
    assert.deepEqual((row.value as { added: string[] }).added, COMMAND_KEYS);
    assert.equal(
      (await app.deps.store.repo(C.auditLog).all({ entity_id: setting })).map((r) => r.action).join(),
      `settings.${setting}.apply`,
    );
    const second = (await app.deps.store.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(CASE_NOTICE_RULINGS[1]!) }))!;
    assert.deepEqual((second.value as { added: string[] }).added, FEE_AND_RELIEF_NOTICE_KEYS);
    // E2E 10 Dec 2026: the review outcome ruling finds its notice already on (the command ruling turns on every command key).
    const third = (await app.deps.store.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(CASE_NOTICE_RULINGS[2]!) }))!;
    assert.deepEqual((third.value as { added: string[] }).added, []);
    // 11 Dec 2026: so does the arrival ruling.
    const fourth = (await app.deps.store.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(CASE_NOTICE_RULINGS[3]!) }))!;
    assert.deepEqual((fourth.value as { added: string[]; decided: string }).added, []);
    assert.equal((fourth.value as { decided: string }).decided, '2026-12-11');
    // 14 Dec 2026: so does the staff message ruling.
    const fifth = (await app.deps.store.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(CASE_NOTICE_RULINGS[4]!) }))!;
    assert.deepEqual((fifth.value as { added: string[] }).added, []);
    assert.equal((fifth.value as { decided: string }).decided, '2026-12-14');
    // 18 Dec 2026 (relief plan): the waiting-list notice is a relief notice, already on from fee_and_relief_notices.
    const sixth = (await app.deps.store.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(CASE_NOTICE_RULINGS[5]!) }))!;
    assert.equal(CASE_NOTICE_RULINGS[5]!.id, 'relief_waiting_notice');
    assert.deepEqual((sixth.value as { added: string[] }).added, []);
    assert.ok(BOOT_KEYS.includes('relief.waiting'));
    // A second boot changes nothing.
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
  });

  it("is additive and runs once: an administrator's keys stay, and a notice turned off afterwards stays off", async () => {
    const setting = caseNoticeRulingSetting(CASE_NOTICE_RULINGS[0]!);
    // As on an environment that had a notice on before the ruling: forget the ruling, list one other key.
    await app.deps.store.run(async (tx) => {
      const r = (await tx.repo(C.systemSettings).findOne({ key: setting }))!;
      await tx.repo(C.systemSettings).delete(r.id);
    });
    await enable(app, ['relief.approve', 'command.closed']);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [
      COMMAND_KEYS.filter((k) => k !== 'command.closed'),
      null,
      null,
      null,
      null,
      null,
    ]);
    assert.deepEqual(await enabledNow(), [...COMMAND_KEYS, 'relief.approve'].sort());
    await enable(app, []);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
    assert.deepEqual(await enabledNow(), []);
  });

  it('fee_and_relief_notices: an environment where the command ruling already ran gets them once; one turned off stays off', async () => {
    const setting = caseNoticeRulingSetting(CASE_NOTICE_RULINGS[1]!);
    assert.equal(CASE_NOTICE_RULINGS[1]!.id, 'fee_and_relief_notices');
    // As before this ruling: the command ruling ran, only the command keys are on.
    await app.deps.store.run(async (tx) => {
      const r = (await tx.repo(C.systemSettings).findOne({ key: setting }))!;
      await tx.repo(C.systemSettings).delete(r.id);
    });
    await enable(app, COMMAND_KEYS);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [
      null,
      FEE_AND_RELIEF_NOTICE_KEYS,
      null,
      null,
      null,
      null,
    ]);
    assert.deepEqual(await enabledNow(), BOOT_KEYS);
    await enable(
      app,
      BOOT_KEYS.filter((k) => k !== 'relief.approve'),
    );
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
    assert.ok(!(await enabledNow()).includes('relief.approve'), 'turned off afterwards stays off');
  });

  it('command_review_outcome_notice (E2E 10 Dec 2026): an environment where the earlier rulings ran gets it once; turned off stays off', async () => {
    const setting = caseNoticeRulingSetting(CASE_NOTICE_RULINGS[2]!);
    assert.equal(CASE_NOTICE_RULINGS[2]!.id, 'command_review_outcome_notice');
    assert.deepEqual(CASE_NOTICE_RULINGS[2]!.enables, ['command.review_outcome']);
    // As before this ruling: the two rulings of 18 Nov 2026 ran when the review outcome notice did not exist yet.
    await app.deps.store.run(async (tx) => {
      const r = (await tx.repo(C.systemSettings).findOne({ key: setting }))!;
      await tx.repo(C.systemSettings).delete(r.id);
    });
    await enable(
      app,
      BOOT_KEYS.filter((k) => k !== 'command.review_outcome'),
    );
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [
      null,
      null,
      ['command.review_outcome'],
      null,
      null,
      null,
    ]);
    assert.deepEqual(await enabledNow(), BOOT_KEYS);
    await enable(
      app,
      BOOT_KEYS.filter((k) => k !== 'command.review_outcome'),
    );
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
    assert.ok(!(await enabledNow()).includes('command.review_outcome'), 'turned off afterwards stays off');
  });

  it("command_arrival_notice (11 Dec 2026, the team on the owner's behalf): an environment where the earlier rulings ran gets it once", async () => {
    const ruling = CASE_NOTICE_RULINGS[3]!;
    assert.equal(ruling.id, 'command_arrival_notice');
    assert.deepEqual(ruling.enables, ['command.responders_arrived']);
    assert.ok(ruling.decision.includes("by the team on the owner's behalf"));
    // As before this ruling: the earlier rulings ran when the arrival notice did not exist yet.
    await app.deps.store.run(async (tx) => {
      const r = (await tx.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(ruling) }))!;
      await tx.repo(C.systemSettings).delete(r.id);
    });
    const without = BOOT_KEYS.filter((k) => k !== 'command.responders_arrived');
    await enable(app, without);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [
      null,
      null,
      null,
      ['command.responders_arrived'],
      null,
      null,
    ]);
    assert.deepEqual(await enabledNow(), BOOT_KEYS);
    await enable(app, without);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
    assert.ok(!(await enabledNow()).includes('command.responders_arrived'), 'turned off afterwards stays off');
  });

  it('command_staff_message_notice (14 Dec 2026, live Flow 2): an environment where the earlier rulings ran gets it once', async () => {
    const ruling = CASE_NOTICE_RULINGS[4]!;
    assert.equal(ruling.id, 'command_staff_message_notice');
    assert.deepEqual(ruling.enables, ['command.responders_en_route', 'command.update_posted']);
    // As before this ruling: the earlier rulings ran when these notices did not exist yet.
    await app.deps.store.run(async (tx) => {
      const r = (await tx.repo(C.systemSettings).findOne({ key: caseNoticeRulingSetting(ruling) }))!;
      await tx.repo(C.systemSettings).delete(r.id);
    });
    const without = BOOT_KEYS.filter((k) => !ruling.enables.includes(k));
    await enable(app, without);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, ruling.enables, null]);
    assert.deepEqual(await enabledNow(), BOOT_KEYS);
    await enable(app, without);
    assert.deepEqual(await applyCaseNoticeRulings(app.deps.store, app.deps.clock), [null, null, null, null, null, null]);
    assert.ok(!(await enabledNow()).includes('command.update_posted'), 'turned off afterwards stays off');
  });

  it('family evacuation notices stay off', async () => {
    const on = await enabledNow();
    assert.deepEqual(
      on.filter((k) => k.startsWith('evacuation.')),
      [],
    );
  });
});
