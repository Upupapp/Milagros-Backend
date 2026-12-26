/**
 * Sakuna step 2 (Kim, 19 Nov 2026; Sakuna restructure Option A): disasters as the place staff work in during a typhoon.
 * A disaster is the existing `damage_events` row (the record damage assessments, incidents, relief cycles and reports
 * already point at through `event_id`), now with a hazard, a PAGASA signal level, a state (Active, Monitoring, Completed)
 * and an end date. These routes list them with their figures, start one, change its level or state, and read one.
 *
 * Who may do what:
 * - Read: anyone who can open Reports & executive, Damage & needs, Command & response or Incident reports. Each figure
 *   is shown only to those who can see its source page, and only for their barangays (counts only, never people).
 * - Start, change (its start date too) or close: "Manage disasters" on Reports & executive, or "Consolidate assessments" on Damage & needs
 *   (who could add a disaster event before), with municipal scope.
 */
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type CommandCaseRow, type DamageEventRow, type DamageRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { formatDate } from '../../lib/format-date.ts';
import { NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { manilaDate } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can } from '../access/engine.ts';
import { requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { damageOffices } from '../damage/access.ts';
import { DisasterState, Event, Hazard, Level } from '../damage/schemas.ts';
import { EARLIEST_START, hash, startsTooEarly } from '../damage/service.ts';
import { CasualtyFigures, casualtyFiguresFor } from './casualties.ts';
import { Sitrep, readSchedule, sitrep } from './sitrep.ts';
import { canReadEvacueeRecords, evacueesRecorded } from './evacuee-records.ts';
import type { Person } from '../access/portal/types.ts';
import { disasterKey } from './key.ts';
import { canReadDisasters, noticeDisasterStarted, opensSakuna } from './access.ts';
import { recordsAfter, recordsBefore } from './record-dates.ts';

const MANAGE_DISASTERS = 'Manage disasters';
const opens = opensSakuna;
export const canManageDisasters = (p: Person) =>
  p.superAdmin ||
  can(p, 'sakuna', 'Reports & executive', MANAGE_DISASTERS) ||
  can(p, 'sakuna', 'Damage & needs', 'Consolidate assessments');

const params = z.object({ id: z.uuid() });
const bearer = [{ bearerAuth: [] }];
const errors = errorResponses(400, 401, 403, 404, 409);
const base = { tags: ['Sakuna'], security: bearer };

const Disaster = Event.omit({ request_hash: true, key: true }).extend({
  hazard: Hazard,
  level: Level,
  state: DisasterState,
  ended_on: z.iso.date().nullable(),
  completed_at: z.iso.datetime().nullable().meta({
    description:
      'When it was marked completed (not its end date). Kept when its dates are corrected later; null while it is not completed, and when not known (completed before 25 Dec 2026, or added by an import)',
  }),
});
type DisasterOut = z.infer<typeof Disaster>;
const Count = z.number().int();
const Known = z.number().nullable().meta({ description: 'Sum of the records that state it; null when none do' });
export const Figures = z.object({
  incidents: z
    .object({ total: Count, open: Count, by_barangay: z.array(z.object({ barangay: z.string(), total: Count, open: Count })) })
    .nullable()
    .meta({ description: 'Incident reports linked to this disaster in the barangays the person sees; null without access to incidents' }),
  damage: z
    .object({
      assessments: Count,
      validated: Count,
      families: Known,
      people: Known,
      houses_total: Known,
      houses_partial: Known,
      by_barangay: z.array(z.object({ barangay: z.string(), families: Known, people: Known, houses_total: Known, houses_partial: Known })),
    })
    .nullable()
    .meta({ description: 'Damage assessments for this disaster; affected families and people come from validated assessments only' }),
  relief: z.object({ cycles: Count }).nullable().meta({ description: 'Relief cycles filed under this disaster' }),
  evacuees_recorded: z.object({ families: Count, people: Count }).nullable().meta({
    description:
      'Evacuees on record (imported lists): families and people on the past evacuee lists imported for this disaster, never the live center counts; null without access (municipal staff who can open Evacuee monitoring, Damage & needs or Reports & executive)',
  }),
  casualties: CasualtyFigures.nullable().meta({
    description:
      'The dead, injured and missing of the list the MDRRMO head approved last, and what waits for this person; null for barangay staff and while nobody was recorded',
  }),
});
const Item = z.object({ disaster: Disaster, figures: Figures, sitrep: Sitrep });
const Create = z
  .object({
    client_uuid: z.uuid(),
    name: z.string().trim().min(1).max(200),
    hazard: Hazard,
    level: Level,
    state: z.enum(['active', 'monitoring']),
    started_on: z.iso.date(),
    source: z
      .string()
      .trim()
      .max(1000)
      .nullable()
      .optional()
      .meta({ description: 'Optional (owner, 23 Nov 2026). Omitted, null or blank is stored as null' }),
  })
  .strict();
const Update = z
  .object({
    expected_version: z.number().int().min(1),
    /**
     * Sakuna review (23 Dec 2026): a disaster saved with the wrong type (or as "Other") can be corrected. Not once it is
     * completed (portal batch, 25 Dec 2026): its final reports were made with these.
     */
    hazard: Hazard.optional().meta({
      description: 'Not changed on a completed disaster (409 DISASTER_COMPLETED); sending the one it has is no change',
    }),
    level: Level.optional().meta({
      description: 'Not changed on a completed disaster (409 DISASTER_COMPLETED); sending the one it has is no change',
    }),
    state: DisasterState.optional(),
    started_on: z.iso
      .date()
      .optional()
      .meta({
        description:
          'Server items (25 Dec 2026): correct the day the disaster began. Not in the future (400 INVALID_EVENT_DATE), not before 2000 (400 DISASTER_START_TOO_EARLY), not after its end ' +
          '(400 INVALID_END_DATE), not the name and day of another disaster (409 EVENT_ALREADY_EXISTS), and not after a record it ' +
          'already has (409 RECORDS_BEFORE_START, with how many of each)',
      }),
    ended_on: z.iso
      .date()
      .nullable()
      .optional()
      .meta({
        description:
          'The day it ended, with `state: completed` or on a completed disaster (today when a disaster is completed without one). Not before its ' +
          'start and not in the future (400 INVALID_END_DATE), and not before a record it would cut off (409 RECORDS_AFTER_END, with how many) ' +
          'unless it is the date it had before it was reopened (`previous_ended_on`)',
      }),
  })
  .strict();

const startsInFuture = () =>
  new AppError(400, 'INVALID_EVENT_DATE', 'A disaster can’t start in the future', { field: 'started_on', reason: 'IN_FUTURE' });

/** A stored event as a disaster; an event from before step 2 is an active "other" with no signal. */
export function asDisaster(e: z.infer<typeof Event>): DisasterOut {
  const { request_hash: _h, key: _k, ...rest } = e;
  void _h;
  void _k;
  return {
    ...rest,
    hazard: e.hazard ?? 'other',
    level: e.level ?? 'none',
    state: e.state ?? 'active',
    ended_on: e.ended_on ?? null,
    completed_at: e.completed_at ?? null,
  };
}

/** The key of a disaster whose start is corrected to `day`, or why it can't be: a namesake that day, or records before it. */
async function newStart(tx: RepositoryFactory, d: DamageEventRow, day: string): Promise<string> {
  const key = disasterKey(d.name, day);
  const same = await tx.repo(C.damageEvents).findOne({ key });
  if (same && same.id !== d.id)
    throw new AppError(409, 'EVENT_ALREADY_EXISTS', 'A disaster with this name and start date already exists. Open that one.', {
      field: 'started_on',
    });
  const { earliest, ...records } = day > d.started_on ? await recordsBefore(tx, d.id, day) : { earliest: null };
  if (earliest)
    throw new AppError(
      409,
      'RECORDS_BEFORE_START',
      `This disaster has records from ${formatDate(earliest)}, before that start date. Choose a start date on or before ${formatDate(earliest)}.`,
      { field: 'started_on', earliest, records },
    );
  return key;
}

/** An earlier end date is refused when it would cut off a damage report or a SitRep of the disaster still going on. */
async function assertNothingAfter(tx: RepositoryFactory, eventId: string, day: string) {
  const { latest, ...records } = await recordsAfter(tx, eventId, day);
  if (latest)
    throw new AppError(
      409,
      'RECORDS_AFTER_END',
      `This disaster has records from ${formatDate(latest)}, after that end date. Choose an end date on or after ${formatDate(latest)}.`,
      { field: 'ended_on', latest, records },
    );
}

const sumOf = (vals: (number | null)[]) => (vals.every((v) => v === null) ? null : vals.reduce<number>((a, v) => a + (v ?? 0), 0));
const current = (r: DamageRow) => r.status === 'validated' && r.validated_revision === r.content_revision;

/**
 * The figures one person may see for one disaster: counts only, in their barangays. Counted in the database (round 2,
 * item 8): incidents by barangay and phase, relief cycles and evacuee families are grouped counts, so a disaster with
 * thousands of reports is counted in full without loading them.
 */
export async function figures(person: Person, tx: RepositoryFactory, eventId: string): Promise<z.infer<typeof Figures>> {
  let incidents: z.infer<typeof Figures>['incidents'] = null;
  if (opens(person, 'Incident reports') || opens(person, 'Command & response')) {
    const cases = tx.repo(C.commandCases);
    const total = await cases.countBy('barangay', { where: { event_id: eventId } });
    const closed = await cases.countBy('barangay', { where: { event_id: eventId }, in: { phase: CLOSED_PHASES } });
    const by = scopeList(person, 'sakuna', Object.keys(total), (b) => b).map((barangay) => ({
      barangay,
      total: total[barangay]!,
      open: total[barangay]! - (closed[barangay] ?? 0),
    }));
    incidents = {
      total: by.reduce((n, b) => n + b.total, 0),
      open: by.reduce((n, b) => n + b.open, 0),
      by_barangay: by.sort((a, b) => b.total - a.total || a.barangay.localeCompare(b.barangay)),
    };
  }
  let damage: z.infer<typeof Figures>['damage'] = null;
  if (opens(person, 'Damage & needs')) {
    let rows = scopeList(
      person,
      'sakuna',
      await tx.repo(C.damageAssessments).find({ where: { event_id: eventId } }),
      (r: DamageRow) => r.barangay,
    );
    const offices = await damageOffices(tx, person);
    if (offices) rows = rows.filter((r) => offices.includes(r.office_id));
    const valid = rows.filter(current);
    const by = new Map<string, DamageRow[]>();
    for (const r of valid) by.set(r.barangay, [...(by.get(r.barangay) ?? []), r]);
    damage = {
      assessments: rows.length,
      validated: valid.length,
      families: sumOf(valid.map((r) => r.data.families)),
      people: sumOf(valid.map((r) => r.data.people)),
      houses_total: sumOf(valid.map((r) => r.data.houses_total)),
      houses_partial: sumOf(valid.map((r) => r.data.houses_partial)),
      by_barangay: [...by]
        .map(([barangay, rs]) => ({
          barangay,
          families: sumOf(rs.map((r) => r.data.families)),
          people: sumOf(rs.map((r) => r.data.people)),
          houses_total: sumOf(rs.map((r) => r.data.houses_total)),
          houses_partial: sumOf(rs.map((r) => r.data.houses_partial)),
        }))
        .sort((a, b) => (b.families ?? -1) - (a.families ?? -1) || a.barangay.localeCompare(b.barangay)),
    };
  }
  let relief: z.infer<typeof Figures>['relief'] = null;
  if (opens(person, 'Relief & logistics')) relief = { cycles: await tx.repo(C.reliefCycles).count({ event_id: eventId }) };
  const evacuees = canReadEvacueeRecords(person) ? await evacueesRecorded(tx, eventId) : null;
  return { incidents, damage, relief, evacuees_recorded: evacuees, casualties: await casualtyFiguresFor(tx, person, eventId) };
}

async function reader(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  if (!canReadDisasters(ctx.person))
    throw new AppError(403, 'NO_ACCESS', 'You need access to Reports & executive, Damage & needs or Incident reports to see disasters');
  return ctx;
}
async function manager(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  if (!canManageDisasters(ctx.person))
    throw new AppError(403, 'NO_ACCESS', 'You need the Manage disasters permission on Reports & executive to start or change a disaster');
  if (!ctx.person.superAdmin && ctx.person.scope !== 'lgu')
    throw new AppError(403, 'MUNICIPAL_REVIEW_REQUIRED', 'Only staff who cover the whole municipality can start or change a disaster');
  return ctx;
}
const order = { active: 0, monitoring: 1, completed: 2 } as const;
const CLOSED_PHASES: CommandCaseRow['phase'][] = ['closed', 'legacy_closed'];
/**
 * Disasters the list reads before it refuses with 409 TOO_MANY_RECORDS (round 2, item 8). It used to read the first 500
 * and drop the rest without a word. Every disaster is listed now; `limit`/`cursor` page it, and only the page's
 * disasters have their figures counted.
 */
const DISASTERS_MAX = 5000;
/** One disaster per name and start date (the damage_events `key`). */

export const disasterRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  app.get(
    '/staff/disasters',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'listDisasters',
        summary: 'Disasters with the figures the person may see: active first, then monitoring, then completed; newest first within each',
        description:
          'Every disaster (round 2, 23 Nov 2026: never the first 500 only). Without `limit` or `cursor` the whole list comes back as before; with them it is paged in the same order and `next_cursor` leads on. Past 5,000 disasters: 409 TOO_MANY_RECORDS.',
        querystring: z.object(PageQuery),
        response: { 200: z.object({ items: z.array(Item), next_cursor: NextCursor }), ...errors },
      },
    },
    async (req) =>
      store.read(async (tx) => {
        const ctx = await reader(req);
        const rows = (await findWithin(tx.repo(C.damageEvents), {}, DISASTERS_MAX, 'disasters'))
          .map(asDisaster)
          .sort(
            (a, b) =>
              order[a.state] - order[b.state] ||
              b.started_on.localeCompare(a.started_on) ||
              b.created_at.localeCompare(a.created_at) ||
              a.id.localeCompare(b.id),
          );
        const page = optionalPageAfterId(rows, req.query.cursor, req.query.limit);
        const schedule = await readSchedule(tx),
          now = clock.now();
        const items = await Promise.all(
          page.items.map(async (d) => ({
            disaster: d,
            figures: await figures(ctx.person, tx, d.id),
            sitrep: await sitrep(ctx.person, tx, d, schedule, now),
          })),
        );
        return { items, next_cursor: page.next_cursor };
      }),
  );

  app.get(
    '/staff/disasters/:id',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'getDisaster',
        summary: 'One disaster and the figures the person may see',
        params,
        response: { 200: Item, ...errors },
      },
    },
    async (req) => {
      const ctx = await reader(req);
      const d = asDisaster(await store.repo(C.damageEvents).require(req.params.id));
      return {
        disaster: d,
        figures: await figures(ctx.person, store, d.id),
        sitrep: await sitrep(ctx.person, store, d, await readSchedule(store), clock.now()),
      };
    },
  );

  app.post(
    '/staff/disasters',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'createDisaster',
        summary: 'Start a disaster record (one per name and start date). A start before 2000 is 400 DISASTER_START_TOO_EARLY',
        body: Create,
        response: { 201: Disaster, ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run(async (tx) => {
        const ctx = await manager(req);
        const b = req.body;
        const digest = hash({ ...b, acting_person_id: ctx.person.id });
        const old = await tx.repo(C.damageEvents).findOne({ client_uuid: b.client_uuid });
        if (old) {
          if (old.request_hash !== digest)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This disaster was already sent with different details. Start again from the page.',
            );
          markNoChange(req);
          return asDisaster(old);
        }
        if (b.started_on > manilaDate(clock.now())) throw startsInFuture();
        if (b.started_on < EARLIEST_START) throw startsTooEarly();
        const key = disasterKey(b.name, b.started_on);
        if (await tx.repo(C.damageEvents).findOne({ key }))
          throw new AppError(409, 'EVENT_ALREADY_EXISTS', 'A disaster with this name and start date already exists. Open that one.');
        const saved = await tx.repo(C.damageEvents).insert({ ...b, source: b.source || null, key, request_hash: digest, ended_on: null });
        await appendAudit(tx, req, { action: 'disaster.create', entity: 'damage_event', entity_id: saved.id, after: saved });
        await noticeDisasterStarted(tx, saved, { user_id: ctx.user.id, role: ctx.actor.role });
        return asDisaster(saved);
      });
      return reply.code(201).send(result);
    },
  );

  app.patch(
    '/staff/disasters/:id',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'updateDisaster',
        summary:
          'Change a disaster’s type, signal level or state, or correct the day it began or ended; completing it records the end date (today if none is given). A completed one keeps its type and signal level (409 DISASTER_COMPLETED); its dates can still be corrected',
        params,
        body: Update,
        response: { 200: Disaster, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        await manager(req);
        const old = await tx.repo(C.damageEvents).require(req.params.id);
        assertVersion('damage_event', old, req.body.expected_version);
        const was = asDisaster(old);
        const state = req.body.state ?? was.state;
        const level = req.body.level ?? was.level;
        const hazard = req.body.hazard ?? was.hazard;
        const started = req.body.started_on ?? was.started_on;
        // Its reports were made with this kind and signal level. The change that makes it active again may carry new ones.
        const changed = hazard !== was.hazard ? 'hazard' : level !== was.level ? 'level' : null;
        if (changed && was.state === 'completed' && state === 'completed')
          throw new AppError(
            409,
            'DISASTER_COMPLETED',
            'This disaster is completed, so its kind and signal level stay as they were. Mark it as active again first to change them.',
            { field: changed },
          );
        let ended = req.body.ended_on !== undefined ? req.body.ended_on : was.ended_on;
        if (state === 'completed') ended ??= manilaDate(clock.now());
        else ended = null;
        const moved = started !== was.started_on;
        if (moved && started > manilaDate(clock.now())) throw startsInFuture();
        // One already saved with an older day keeps it, so its other details can still be changed.
        if (moved && started < EARLIEST_START) throw startsTooEarly();
        if (ended && ended < started)
          throw new AppError(400, 'INVALID_END_DATE', 'A disaster can’t end before it started', {
            field: moved && req.body.ended_on === undefined ? 'started_on' : 'ended_on',
          });
        if (ended && ended > manilaDate(clock.now()))
          throw new AppError(400, 'INVALID_END_DATE', 'A disaster can’t end in the future', { field: 'ended_on' });
        if (
          !moved &&
          state === was.state &&
          level === was.level &&
          hazard === was.hazard &&
          ended === was.ended_on &&
          old.state !== undefined
        ) {
          markNoChange(req);
          return was;
        }
        // The date it had before it was reopened can always be put back: damage seen after the end was added on purpose.
        if (ended && ended !== was.ended_on && ended !== was.previous_ended_on) await assertNothingAfter(tx, old.id, ended);
        // Edge test L3: reopening clears the end date. The one it had is kept, so it can be put back, until it is.
        const before = was.state === 'completed' && state !== 'completed' ? was.ended_on : (was.previous_ended_on ?? null);
        const previous_ended_on = before === ended ? null : before;
        // A page asks "was the final SitRep made since?", which updated_at can't answer: a later correction moves it.
        const completed_at = state !== 'completed' ? null : was.state === 'completed' ? was.completed_at : clock.now().toISOString();
        const start = moved ? { started_on: started, key: await newStart(tx, old, started) } : {};
        const saved = await tx
          .repo(C.damageEvents)
          .update(old.id, { hazard, level, state, ended_on: ended, completed_at, previous_ended_on, ...start }, old.version);
        await appendAudit(tx, req, { action: 'disaster.update', entity: 'damage_event', entity_id: saved.id, before: old, after: saved });
        return asDisaster(saved);
      }),
  );
};
