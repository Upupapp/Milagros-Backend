/**
 * Sakuna step 3 (Kim, 19 Nov 2026): when a disaster's situation report (SitRep) is due.
 *
 * - The interval follows the disaster: Signal no. 3 to 5 is the highest level, every hour; Signal no. 1 and 2 the middle
 *   level, every 6 hours; a disaster with no signal yet, or marked Monitoring, every 12 hours; a completed one has none.
 *   The hours are the owner's defaults; the MDRRMO head and the Super Admin change them (Manage disasters on Reports &
 *   executive), stored in system_settings `sitrep_schedule`.
 * - A SitRep is the disaster's own (`POST /staff/disasters/:id/sitreps`, step 5b: its figures frozen at a cut-off), or a
 *   situation report saved in the report builder (`POST /staff/disaster-reports`, kind `situation`) filed under it. Both
 *   count, numbered together in time order. The next one is due one interval after the latest (or after the disaster
 *   was recorded, before the first).
 * - Who sees the SitRep list: those who can open Reports & executive, and only the reports whose offices and barangays
 *   they can see (the library's own rule). The due time is shown to them too; it says nothing about anyone.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type DisasterReportRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { findWithin } from '../../lib/row-limits.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, visibleBarangays } from '../access/engine.ts';
import { subSlug, tabByKey } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';

export const SITREP_SETTING = 'sitrep_schedule';
export const Tier = z.enum(['highest', 'middle', 'monitoring']);
type TierType = z.infer<typeof Tier>;
const Hours = z.number().int().min(1).max(48);
export const Schedule = z.object({ highest_hours: Hours, middle_hours: Hours, monitoring_hours: Hours });
type ScheduleType = z.infer<typeof Schedule>;
/** Kim, 19 Nov 2026: 1 hour at the highest level, 6 at the middle, 12 while monitoring. */
export const DEFAULT_SCHEDULE: ScheduleType = { highest_hours: 1, middle_hours: 6, monitoring_hours: 12 };
/** Kim, 19 Nov 2026: the highest level starts at Signal no. 3. */
export const TIER_LEVELS: Record<TierType, readonly string[]> = {
  highest: ['signal_3', 'signal_4', 'signal_5'],
  middle: ['signal_1', 'signal_2'],
  monitoring: ['none'],
};

export function tierOf(d: { state: string; level: string }): TierType | null {
  if (d.state === 'completed') return null;
  if (d.state === 'monitoring') return 'monitoring';
  return (Object.keys(TIER_LEVELS) as TierType[]).find((t) => TIER_LEVELS[t].includes(d.level)) ?? 'monitoring';
}
export async function readSchedule(tx: RepositoryFactory): Promise<ScheduleType & { version: number }> {
  const row = await tx.repo(C.systemSettings).findOne({ key: SITREP_SETTING });
  const parsed = Schedule.safeParse(row?.value);
  return { ...(parsed.success ? parsed.data : DEFAULT_SCHEDULE), version: row?.version ?? 0 };
}

export const Sitrep = z
  .object({
    tier: Tier.nullable().meta({ description: 'Null for a completed disaster' }),
    every_hours: z.number().int().nullable(),
    count: z.number().int().meta({ description: 'Situation reports filed under this disaster, all of them' }),
    last_at: z.string().nullable(),
    next_due_at: z.string().nullable(),
    overdue: z.boolean(),
    reports: z
      .array(
        z.object({
          id: z.uuid(),
          number: z.number().int(),
          created_at: z.string(),
          kind: z.enum(['sitrep', 'report']).meta({
            description: "sitrep: the disaster's own (GET /staff/disaster-sitreps/{id}); report: a situation report in the report library",
          }),
        }),
      )
      .meta({ description: 'The latest 12 the person can open, newest first; number counts all of them from the first' }),
  })
  .nullable()
  .meta({ description: 'SitRep schedule; null without access to Reports & executive' });

const opensReports = (p: Person) =>
  p.superAdmin || (canOpenSub(p, 'sakuna', subSlug('Reports & executive')) && can(p, 'sakuna', 'Reports & executive', 'View'));

/** The SitRep block for one disaster, as one person may see it. */
export async function sitrep(
  person: Person,
  tx: RepositoryFactory,
  d: { id: string; state: string; level: string; created_at: string },
  schedule: ScheduleType,
  now: Date,
): Promise<z.infer<typeof Sitrep>> {
  if (!opensReports(person)) return null;
  const reportsOf = (await tx.repo(C.disasterReports).find({ where: { event_id: d.id } })).filter((r) => r.manifest.kind === 'situation');
  const own = await tx.repo(C.disasterSitreps).find({ where: { event_id: d.id } });
  const all = [
    ...reportsOf.map((r) => ({ kind: 'report' as const, id: r.id, created_at: r.created_at, row: r })),
    ...own.map((r) => ({ kind: 'sitrep' as const, id: r.id, created_at: r.cutoff_at, row: null })),
  ].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const tier = tierOf(d);
  const every = tier ? schedule[`${tier}_hours`] : null;
  const last = all.at(-1)?.created_at ?? null;
  const due = every ? new Date(Date.parse(last ?? d.created_at) + every * 3600_000).toISOString() : null;
  let seen = all;
  if (!person.superAdmin) {
    // A builder report shows only to those who could open it in the library; the disaster's own SitReps to everyone here.
    const acl = await tx.repo(C.reportAccess).findOne({ person_id: person.id });
    const offices = acl?.office_ids ?? [];
    const brgys = visibleBarangays(person, tabByKey('sakuna'));
    const byId = new Map((await findWithin(tx.repo(C.barangays), {}, 1000, 'barangays')).map((b) => [b.id, b.name]));
    const opens = (r: DisasterReportRow) =>
      r.office_ids.every((o) => offices.includes(o)) && (brgys === null || r.barangay_ids.every((b) => brgys.includes(byId.get(b) ?? '')));
    seen = all.filter((r) => r.kind === 'sitrep' || opens(r.row!));
  }
  const number = new Map(all.map((r, i) => [r.id, i + 1]));
  return {
    tier,
    every_hours: every,
    count: all.length,
    last_at: last,
    next_due_at: due,
    overdue: !!due && now.getTime() > Date.parse(due),
    reports: seen
      .slice(-12)
      .reverse()
      .map((r) => ({ id: r.id, number: number.get(r.id)!, created_at: r.created_at, kind: r.kind })),
  };
}

const bearer = [{ bearerAuth: [] }];
const errors = errorResponses(400, 401, 403, 409);
const base = { tags: ['Sakuna'], security: bearer };
const ScheduleOut = Schedule.extend({
  version: z.number().int(),
  levels: z.object({ highest: z.array(z.string()), middle: z.array(z.string()), monitoring: z.array(z.string()) }),
});
const out = (s: ScheduleType & { version: number }) => ({
  ...s,
  levels: { highest: [...TIER_LEVELS.highest], middle: [...TIER_LEVELS.middle], monitoring: [...TIER_LEVELS.monitoring] },
});
/** Kim, 19 Nov 2026: the MDRRMO head and the Super Admin set the schedule. */
export const canSetSchedule = (p: Person) => p.superAdmin || can(p, 'sakuna', 'Reports & executive', 'Manage disasters');

export const sitrepRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.get(
    '/staff/sitrep-schedule',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'getSitrepSchedule',
        summary: 'Hours between SitReps at each level, and which signal levels each covers',
        response: { 200: ScheduleOut, ...errors },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      if (!opensReports(ctx.person) && !canSetSchedule(ctx.person))
        throw new AppError(403, 'NO_ACCESS', 'You need access to Reports & executive to see the SitRep schedule');
      return out(await readSchedule(store));
    },
  );
  app.put(
    '/staff/sitrep-schedule',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'putSitrepSchedule',
        summary: 'Set the hours between SitReps at each level (MDRRMO head and Super Admin)',
        body: Schedule.extend({ expected_version: z.number().int().min(0) }).strict(),
        response: { 200: ScheduleOut, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const ctx = await requireStaff(req);
        if (!canSetSchedule(ctx.person))
          throw new AppError(403, 'NO_ACCESS', 'Only the MDRRMO head and the Super Admin can change the SitRep schedule');
        const row = await tx.repo(C.systemSettings).findOne({ key: SITREP_SETTING });
        const cur = await readSchedule(tx);
        if ((row?.version ?? 0) !== req.body.expected_version)
          throw new AppError(409, 'VERSION_CONFLICT', 'Someone changed the SitRep schedule since you opened it. Reload it and try again.', {
            current_version: row?.version ?? 0,
          });
        const { expected_version: _v, ...next } = req.body;
        void _v;
        if (
          cur.highest_hours === next.highest_hours &&
          cur.middle_hours === next.middle_hours &&
          cur.monitoring_hours === next.monitoring_hours
        ) {
          markNoChange(req);
          return out(cur);
        }
        const saved = row
          ? await tx.repo(C.systemSettings).update(row.id, { value: next }, row.version)
          : await tx.repo(C.systemSettings).insert({ key: SITREP_SETTING, value: next });
        await appendAudit(tx, req, {
          action: 'sitrep.schedule',
          entity: 'system_setting',
          entity_id: saved.id,
          before: row ?? null,
          after: saved,
        });
        return out({ ...next, version: saved.version });
      }),
  );
};
