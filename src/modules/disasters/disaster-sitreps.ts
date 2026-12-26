/**
 * Sakuna step 5b (Kim, 19 Nov 2026: "SitReps carry the disaster's own figures"): one click freezes a disaster's own
 * figures as its next SitRep, numbered with its other SitReps (sitrep.ts).
 *
 * What a SitRep holds, as the municipal staff member who generated it could see at the cut-off: the disaster (kind,
 * signal level, state), its linked incidents, its validated damage, who it affected by sector (totals; 1 to 4 shown as
 * "<5"; never names), its centre teams, and its relief cycles. It never changes after it is saved.
 *
 * Generating: municipal staff with Generate reports or Manage disasters on Reports & executive (the MDRRMO head), and
 * the Super Admin, signed in as themselves. Reading and downloading: whoever can open Reports & executive or manage
 * disasters.
 */
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type CommandCaseRow, type DisasterSitrepRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { projectWithin } from '../../lib/row-limits.ts';
import { manilaDays } from '../../lib/time.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { Cell as SectorCell, SECTORS, affected, hide } from './affected.ts';
import { casualtyFigures } from './casualties.ts';
import { checkedInBetween, insideNow } from './checked-in.ts';
import { TOTAL_FIELDS, canReadEvacueeRecords, evacueeTotals } from './evacuee-records.ts';
import { listedCentres } from './listed-centres.ts';
import { asDisaster, figures } from './routes.ts';
import { readSchedule, tierOf } from './sitrep.ts';
import { sitrepCsv, sitrepFileName, sitrepPdf, sitrepXlsx } from './sitrep-export.ts';

const canGenerateSitrep = (p: Person) =>
  p.superAdmin ||
  (p.scope === 'lgu' &&
    (can(p, 'sakuna', 'Reports & executive', 'Generate reports') || can(p, 'sakuna', 'Reports & executive', 'Manage disasters')));
const canReadSitreps = (p: Person) =>
  p.superAdmin ||
  can(p, 'sakuna', 'Reports & executive', 'Manage disasters') ||
  (canOpenSub(p, 'sakuna', subSlug('Reports & executive')) && can(p, 'sakuna', 'Reports & executive', 'View'));

const Cell = z.union([z.number().int(), z.literal('<5'), z.null()]);
const n = z.number().int();
const Known = z.number().nullable();
/** SitRep exports (Kim, 20 Nov 2026): the breakdowns behind the totals, frozen with them. */
const SitrepDetail = z.object({
  affected: z
    .object({
      by_barangay: z.array(
        z.object({
          barangay: z.string(),
          families: n,
          people: n,
          ...(Object.fromEntries(SECTORS.map((s) => [s, SectorCell])) as Record<(typeof SECTORS)[number], typeof SectorCell>),
        }),
      ),
    })
    .nullable(),
  incidents: z
    .object({
      by_barangay: z.array(z.object({ barangay: z.string(), total: n, open: n })),
      by_type: z.array(z.object({ type: z.string(), label: z.string(), total: n })),
    })
    .nullable(),
  damage: z
    .object({
      by_barangay: z.array(z.object({ barangay: z.string(), families: Known, people: Known, houses_total: Known, houses_partial: Known })),
    })
    .nullable(),
  teams: z.object({ by_centre: z.array(z.object({ centre: z.string(), barangay: z.string(), team_size: n, has_leader: z.boolean() })) }),
  evacuees_recorded: z
    .object({
      by_centre: z.array(z.object({ centre: z.string(), families: n, people: n })),
      sectors: z.object({
        pwd: SectorCell,
        solo_parents: SectorCell,
        four_ps: SectorCell,
        pregnant: SectorCell,
        lactating: SectorCell,
        seniors: SectorCell,
      }),
    })
    .nullable(),
});
const SitrepContent = z.object({
  disaster: z.object({
    name: z.string(),
    hazard: z.string(),
    level: z.string(),
    state: z.string(),
    started_on: z.string(),
    ended_on: z.string().nullable(),
  }),
  every_hours: z.number().int().nullable(),
  incidents: z.object({ total: z.number().int(), open: z.number().int() }).nullable(),
  damage: z
    .object({
      assessments: z.number().int(),
      validated: z.number().int(),
      families: z.number().nullable(),
      people: z.number().nullable(),
      houses_total: z.number().nullable(),
      houses_partial: z.number().nullable(),
    })
    .nullable(),
  affected: z.object({ families: z.number().int(), people: z.number().int(), sectors: z.record(z.string(), Cell) }).nullable(),
  teams: z.object({ centres: z.number().int(), with_team: z.number().int(), without_leader: z.number().int(), officers: z.number().int() }),
  relief: z.object({ cycles: z.number().int() }).nullable(),
  evacuees_recorded: z.object({ families: z.number().int(), people: z.number().int() }).nullable().meta({
    description:
      'Evacuees on record (imported lists), kept apart from live center counts; null without access or on SitReps saved before 20 Nov 2026',
  }),
  evacuees_checked_in: z
    .object({
      inside_now: z.object({ people: n, families: n, centres: n }),
      since_start: z.object({ people: n, families: n }).nullable(),
    })
    .nullable()
    .meta({
      description:
        'Check-ins at the evacuation centers (live test S2.51, 25 Dec 2026): people and families inside a center at the cut-off, and those checked in from the day the disaster started (each person once; since_start null past 5000 check-ins). ' +
        'A check-in names no disaster, so both are for the whole municipality; test centers are left out. Null without access (as evacuees_recorded) or on SitReps saved before 25 Dec 2026',
    }),
  casualties: z.object({ dead: n, injured: n, missing: n, list_number: n.nullable(), waiting: n }).nullable().optional().meta({
    description:
      'The dead, injured and missing people on the list the MDRRMO head approved last (S15, 26 Dec 2026), and how many are still to be checked or approved. Null when nobody was recorded; left out on SitReps saved before that',
  }),
  detail: SitrepDetail.nullable().meta({
    description:
      'Breakdowns by barangay, type and center (sector counts of 1 to 4 as "<5"); a part is null when the person who generated it could not see it; the whole is null on SitReps saved before 20 Nov 2026 (SitRep exports)',
  }),
});
type Content = z.infer<typeof SitrepContent>;
const TYPE_LABEL: Record<string, string> = {
  sos: 'SOS',
  rescue: 'Rescue',
  flood: 'Flooding',
  fire: 'Fire',
  landslide: 'Landslide',
  medical: 'Medical emergency',
  road: 'Road accident',
  other: 'Other concern',
};
export const SitrepOut = z.object({
  id: z.uuid(),
  event_id: z.uuid(),
  number: z.number().int(),
  by_name: z.string(),
  from_at: z.string(),
  cutoff_at: z.string(),
  content: SitrepContent,
});
const out = (r: DisasterSitrepRow) => ({
  id: r.id,
  event_id: r.event_id,
  number: r.number,
  by_name: r.by_name,
  from_at: r.from_at,
  cutoff_at: r.cutoff_at,
  content: {
    ...(r.content as Content),
    evacuees_recorded: (r.content as Partial<Content>).evacuees_recorded ?? null,
    evacuees_checked_in: (r.content as Partial<Content>).evacuees_checked_in ?? null,
    detail: (r.content as Partial<Content>).detail ?? null,
  },
});

const base = { tags: ['Sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409);
/** Evacuation centres a SitRep counts before it refuses with 409 TOO_MANY_RECORDS (never a silent first 500). */
const CENTRES_MAX = 5000;

async function reader(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  if (!canReadSitreps(ctx.person)) throw new AppError(403, 'NO_ACCESS', 'SitReps need access to Reports & executive');
  const row = await req.server.deps.store.repo(C.disasterSitreps).get(id);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'This SitRep can’t be found');
  return row;
}

export const disasterSitrepRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  app.post(
    '/staff/disasters/:id/sitreps',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'createDisasterSitrep',
        summary: 'Freeze the disaster’s own figures now as its next SitRep',
        params: z.object({ id: z.uuid() }),
        body: z
          .object({
            client_uuid: z.uuid().meta({ description: 'The same id again from the same person answers with the SitRep it made' }),
            last_number: z
              .number()
              .int()
              .nonnegative()
              .optional()
              .meta({
                description:
                  'The `sitrep.count` of the disaster the page showed. When another was filed since, 409 SITREP_ALREADY_MADE and none is made; ' +
                  'left out, one is always made',
              }),
          })
          .strict(),
        response: { 201: SitrepOut, ...errors },
      },
    },
    async (req, reply) => {
      const result = await store.run(async (tx) => {
        const ctx = await requireStaff(req);
        if (!canGenerateSitrep(ctx.person))
          throw new AppError(
            403,
            'NO_ACCESS',
            'Generating a SitRep needs Generate reports or Manage disasters on Reports & executive, for the whole municipality',
          );
        if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to generate a SitRep');
        const prior = await tx.repo(C.disasterSitreps).findOne({ actor_user_id: ctx.user.id, client_uuid: req.body.client_uuid });
        if (prior) {
          if (prior.event_id !== req.params.id)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This request was already used for another disaster. Start again from the page.',
            );
          markNoChange(req);
          return out(prior);
        }
        const d = asDisaster(await tx.repo(C.damageEvents).require(req.params.id));
        const p = ctx.person;
        const reports = (await tx.repo(C.disasterReports).find({ where: { event_id: d.id } })).filter(
          (r) => r.manifest.kind === 'situation',
        );
        const own = await tx.repo(C.disasterSitreps).find({ where: { event_id: d.id } });
        const times = [...reports.map((r) => r.created_at), ...own.map((r) => r.cutoff_at)].sort();
        const seen = req.body.last_number;
        // Edge test X2 (25 Dec 2026): two tabs, or two people, each pressing Generate on the same page made two SitReps.
        if (seen !== undefined && seen < times.length) {
          const last = own
            .filter((r) => r.number > seen)
            .sort((a, b) => a.number - b.number)
            .at(-1);
          throw new AppError(
            409,
            'SITREP_ALREADY_MADE',
            'Another SitRep was filed for this disaster after this page was opened. Open it, or read the page again to make a new one.',
            {
              count: times.length,
              latest: last ? { id: last.id, number: last.number, by_name: last.by_name, cutoff_at: last.cutoff_at } : null,
            },
          );
        }
        const f = await figures(p, tx, d.id);
        const aff = await affected(p, tx, d.id);
        const teams = await tx.repo(C.centreTeams).find({ where: { event_id: d.id } });
        // Every centre (round 2, item 8: it counted the first 500 and dropped the rest); past CENTRES_MAX, 409 TOO_MANY_RECORDS.
        const centreRows = listedCentres(
          await projectWithin(
            tx.repo(C.evacuationCentres),
            {},
            ['id', 'name', 'barangay', 'managed_profile'],
            CENTRES_MAX,
            'evacuation centers',
          ),
          teams,
        ).sort((a, b) => a.barangay.localeCompare(b.barangay) || a.name.localeCompare(b.name));
        const centres = centreRows.length;
        let byType: { type: string; label: string; total: number }[] = [];
        if (f.incidents) {
          const cases = scopeList(
            p,
            'sakuna',
            await tx.repo(C.commandCases).project({ where: { event_id: d.id } }, ['barangay', 'assessment']),
            (r: Pick<CommandCaseRow, 'barangay'>) => r.barangay,
          );
          const by = new Map<string, number>();
          for (const c of cases) by.set(c.assessment.type, (by.get(c.assessment.type) ?? 0) + 1);
          byType = [...by]
            .map(([type, total]) => ({ type, label: TYPE_LABEL[type] ?? type, total }))
            .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
        }
        let evacuees: z.infer<typeof SitrepDetail>['evacuees_recorded'] = null;
        if (f.evacuees_recorded) {
          const t = evacueeTotals(await tx.repo(C.evacueeRecords).project({ where: { event_id: d.id } }, TOTAL_FIELDS), d.started_on);
          const sc = t.sectors;
          evacuees = {
            by_centre: t.by_centre,
            sectors: {
              pwd: hide(sc.pwd),
              solo_parents: hide(sc.solo_parents),
              four_ps: hide(sc.four_ps),
              pregnant: hide(sc.pregnant),
              lactating: hide(sc.lactating),
              seniors: hide(sc.seniors),
            },
          };
        }
        // Live test S2.51 (25 Dec 2026): the check-ins, not only the imported lists, so a SitRep filed upward counts the
        // people in the centers tonight. Same access as the imported lists; counts only.
        const checkedIn = canReadEvacueeRecords(p)
          ? { inside_now: await insideNow(tx), since_start: await checkedInBetween(tx, manilaDays(d.started_on, d.ended_on)) }
          : null;
        const schedule = await readSchedule(tx);
        const tier = tierOf(d);
        const content: Content = {
          disaster: { name: d.name, hazard: d.hazard, level: d.level, state: d.state, started_on: d.started_on, ended_on: d.ended_on },
          every_hours: tier ? schedule[`${tier}_hours`] : null,
          incidents: f.incidents ? { total: f.incidents.total, open: f.incidents.open } : null,
          damage: f.damage
            ? {
                assessments: f.damage.assessments,
                validated: f.damage.validated,
                families: f.damage.families,
                people: f.damage.people,
                houses_total: f.damage.houses_total,
                houses_partial: f.damage.houses_partial,
              }
            : null,
          affected: aff
            ? {
                families: aff.totals.families,
                people: aff.totals.people,
                sectors: Object.fromEntries(SECTORS.map((s) => [s, aff.totals[s]])),
              }
            : null,
          teams: {
            centres,
            with_team: teams.filter((t) => t.members.length).length,
            without_leader: centres - teams.filter((t) => t.members.some((m) => m.role === 'leader')).length,
            officers: teams.reduce((n, t) => n + t.members.length, 0),
          },
          relief: f.relief,
          evacuees_recorded: f.evacuees_recorded,
          evacuees_checked_in: checkedIn,
          casualties: await casualtyFigures(tx, d.id),
          detail: {
            affected: aff ? { by_barangay: aff.by_barangay } : null,
            incidents: f.incidents ? { by_barangay: f.incidents.by_barangay, by_type: byType } : null,
            damage: f.damage ? { by_barangay: f.damage.by_barangay } : null,
            teams: {
              by_centre: centreRows.map((c) => {
                const t = teams.find((x) => x.centre_id === c.id);
                return {
                  centre: c.name,
                  barangay: c.barangay,
                  team_size: t?.members.length ?? 0,
                  has_leader: !!t?.members.some((m) => m.role === 'leader'),
                };
              }),
            },
            evacuees_recorded: evacuees,
          },
        };
        const now = clock.now().toISOString();
        const profile = await tx.repo(C.staffProfiles).findOne({ person_id: p.id });
        const saved = await tx.repo(C.disasterSitreps).insert({
          event_id: d.id,
          number: times.length + 1,
          client_uuid: req.body.client_uuid,
          actor_user_id: ctx.user.id,
          acting_person_id: p.id,
          by_name: profile?.display_name ?? p.name,
          from_at: times.at(-1) ?? d.created_at,
          cutoff_at: now,
          content,
        });
        await appendAudit(tx, req, {
          action: 'disaster.sitrep',
          entity: 'disaster_sitrep',
          entity_id: saved.id,
          after: { event_id: d.id, number: saved.number },
        });
        return out(saved);
      });
      return reply.code(201).send(result);
    },
  );

  app.get(
    '/staff/disaster-sitreps/:id',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'getDisasterSitrep',
        summary: 'One saved SitRep of a disaster',
        params: z.object({ id: z.uuid() }),
        response: { 200: SitrepOut, ...errors },
      },
    },
    async (req) => out(await reader(req, req.params.id)),
  );

  app.get(
    '/staff/disaster-sitreps/:id/export',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'exportDisasterSitrep',
        summary: 'One saved SitRep as CSV, Excel (.xlsx) or PDF',
        description:
          'format=csv (default): long format, one figure per row (Section, Item, Figure, Value). format=xlsx: a workbook with a Summary sheet and one sheet per breakdown. ' +
          'format=pdf: the written report (A4) with an executive summary, charts and tables. All three hold the same frozen figures; sector counts of 1 to 4 stay "<5". ' +
          'SitReps saved before 20 Nov 2026 have no breakdowns, and the files say so.',
        params: z.object({ id: z.uuid() }),
        querystring: z.object({ format: z.enum(['csv', 'xlsx', 'pdf']).default('csv') }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errors },
      },
    },
    async (req, reply) => {
      const r = out(await reader(req, req.params.id));
      const format = req.query.format;
      const body = format === 'pdf' ? Buffer.from(await sitrepPdf(r)) : format === 'xlsx' ? sitrepXlsx(r) : sitrepCsv(r);
      const type =
        format === 'pdf'
          ? 'application/pdf'
          : format === 'xlsx'
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'text/csv; charset=utf-8';
      return reply
        .header('content-type', type)
        .header('content-disposition', `attachment; filename="${sitrepFileName(r, format)}"`)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .send(body);
    },
  );
};
