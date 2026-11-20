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
import { C, type DisasterSitrepRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { markNoChange } from '../audit/no-change.ts';
import { toCsv } from '../reports/service.ts';
import { SECTORS, SECTOR_LABEL, affected } from './affected.ts';
import { asDisaster, figures } from './routes.ts';
import { readSchedule, tierOf } from './sitrep.ts';

export const canGenerateSitrep = (p: Person) => p.superAdmin || (p.scope === 'lgu' && (can(p, 'sakuna', 'Reports & executive', 'Generate reports') || can(p, 'sakuna', 'Reports & executive', 'Manage disasters')));
const canReadSitreps = (p: Person) => p.superAdmin || can(p, 'sakuna', 'Reports & executive', 'Manage disasters') || (canOpenSub(p, 'sakuna', subSlug('Reports & executive')) && can(p, 'sakuna', 'Reports & executive', 'View'));

const Cell = z.union([z.number().int(), z.literal('<5'), z.null()]);
export const SitrepContent = z.object({
  disaster: z.object({ name: z.string(), hazard: z.string(), level: z.string(), state: z.string(), started_on: z.string(), ended_on: z.string().nullable() }),
  every_hours: z.number().int().nullable(),
  incidents: z.object({ total: z.number().int(), open: z.number().int() }).nullable(),
  damage: z.object({ assessments: z.number().int(), validated: z.number().int(), families: z.number().nullable(), people: z.number().nullable(), houses_total: z.number().nullable(), houses_partial: z.number().nullable() }).nullable(),
  affected: z.object({ families: z.number().int(), people: z.number().int(), sectors: z.record(z.string(), Cell) }).nullable(),
  teams: z.object({ centres: z.number().int(), with_team: z.number().int(), without_leader: z.number().int(), officers: z.number().int() }),
  relief: z.object({ cycles: z.number().int() }).nullable(),
  evacuees_recorded: z.object({ families: z.number().int(), people: z.number().int() }).nullable()
    .meta({ description: 'Evacuees on record (imported lists), kept apart from live centre counts; null without access or on SitReps saved before 20 Nov 2026' }),
});
type Content = z.infer<typeof SitrepContent>;
const SitrepOut = z.object({ id: z.uuid(), event_id: z.uuid(), number: z.number().int(), by_name: z.string(), from_at: z.string(), cutoff_at: z.string(), content: SitrepContent });
const out = (r: DisasterSitrepRow) => ({ id: r.id, event_id: r.event_id, number: r.number, by_name: r.by_name, from_at: r.from_at, cutoff_at: r.cutoff_at, content: { ...(r.content as Content), evacuees_recorded: (r.content as Partial<Content>).evacuees_recorded ?? null } });

const base = { tags: ['Sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404, 409);

async function reader(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  if (!canReadSitreps(ctx.person)) throw new AppError(403, 'NO_ACCESS', 'SitReps need access to Reports & executive');
  const row = await req.server.deps.store.repo(C.disasterSitreps).get(id);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'This SitRep can’t be found');
  return row;
}

export const disasterSitrepRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  app.post('/staff/disasters/:id/sitreps', {
    preHandler: staffGuard({ tab: 'sakuna' }),
    schema: { ...base, operationId: 'createDisasterSitrep', summary: 'Freeze the disaster’s own figures now as its next SitRep', params: z.object({ id: z.uuid() }), body: z.object({ client_uuid: z.uuid() }).strict(), response: { 201: SitrepOut, ...errors } },
  }, async (req, reply) => {
    const result = await store.run(async (tx) => {
      const ctx = await requireStaff(req);
      if (!canGenerateSitrep(ctx.person)) throw new AppError(403, 'NO_ACCESS', 'Generating a SitRep needs Generate reports or Manage disasters on Reports & executive, for the whole municipality');
      if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to generate a SitRep');
      const prior = await tx.repo(C.disasterSitreps).findOne({ actor_user_id: ctx.user.id, client_uuid: req.body.client_uuid });
      if (prior) {
        if (prior.event_id !== req.params.id) throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This request was already used for another disaster. Start again from the page.');
        markNoChange(req); return out(prior);
      }
      const d = asDisaster(await tx.repo(C.damageEvents).require(req.params.id));
      const p = ctx.person;
      const f = await figures(p, tx, d.id);
      const aff = await affected(p, tx, d.id);
      const teams = await tx.repo(C.centreTeams).find({ where: { event_id: d.id } });
      const centres = (await tx.repo(C.evacuationCentres).find({ limit: 500 })).length;
      const schedule = await readSchedule(tx);
      const tier = tierOf(d);
      const content: Content = {
        disaster: { name: d.name, hazard: d.hazard, level: d.level, state: d.state, started_on: d.started_on, ended_on: d.ended_on },
        every_hours: tier ? schedule[`${tier}_hours`] : null,
        incidents: f.incidents ? { total: f.incidents.total, open: f.incidents.open } : null,
        damage: f.damage ? { assessments: f.damage.assessments, validated: f.damage.validated, families: f.damage.families, people: f.damage.people, houses_total: f.damage.houses_total, houses_partial: f.damage.houses_partial } : null,
        affected: aff ? { families: aff.totals.families, people: aff.totals.people, sectors: Object.fromEntries(SECTORS.map((s) => [s, aff.totals[s]])) } : null,
        teams: {
          centres, with_team: teams.filter((t) => t.members.length).length,
          without_leader: centres - teams.filter((t) => t.members.some((m) => m.role === 'leader')).length,
          officers: teams.reduce((n, t) => n + t.members.length, 0),
        },
        relief: f.relief,
        evacuees_recorded: f.evacuees_recorded,
      };
      const reports = (await tx.repo(C.disasterReports).find({ where: { event_id: d.id } })).filter((r) => r.manifest.kind === 'situation');
      const own = await tx.repo(C.disasterSitreps).find({ where: { event_id: d.id } });
      const times = [...reports.map((r) => r.created_at), ...own.map((r) => r.cutoff_at)].sort();
      const now = clock.now().toISOString();
      const profile = await tx.repo(C.staffProfiles).findOne({ person_id: p.id });
      const saved = await tx.repo(C.disasterSitreps).insert({
        event_id: d.id, number: times.length + 1, client_uuid: req.body.client_uuid, actor_user_id: ctx.user.id, acting_person_id: p.id,
        by_name: profile?.display_name ?? p.name, from_at: times.at(-1) ?? d.created_at, cutoff_at: now, content,
      });
      await appendAudit(tx, req, { action: 'disaster.sitrep', entity: 'disaster_sitrep', entity_id: saved.id, after: { event_id: d.id, number: saved.number } });
      return out(saved);
    });
    return reply.code(201).send(result);
  });

  app.get('/staff/disaster-sitreps/:id', {
    preHandler: staffGuard({ tab: 'sakuna' }),
    schema: { ...base, operationId: 'getDisasterSitrep', summary: 'One saved SitRep of a disaster', params: z.object({ id: z.uuid() }), response: { 200: SitrepOut, ...errors } },
  }, async (req) => out(await reader(req, req.params.id)));

  app.get('/staff/disaster-sitreps/:id/export', {
    preHandler: staffGuard({ tab: 'sakuna' }),
    schema: { ...base, operationId: 'exportDisasterSitrep', summary: 'One saved SitRep as CSV (section, figure, value)', params: z.object({ id: z.uuid() }), response: { 200: z.string(), ...errors } },
  }, async (req, reply) => {
    const r = out(await reader(req, req.params.id)), c = r.content;
    const v = (x: unknown) => (x === null || x === undefined ? 'Not available' : x);
    const rows: unknown[][] = [
      ['SitRep', 'Number', r.number], ['SitRep', 'Disaster', c.disaster.name], ['SitRep', 'Covers', `${r.from_at} to ${r.cutoff_at}`], ['SitRep', 'Generated by', r.by_name],
      ['Disaster', 'Kind', c.disaster.hazard], ['Disaster', 'Signal level', c.disaster.level], ['Disaster', 'State', c.disaster.state], ['Disaster', 'SitRep every (hours)', v(c.every_hours)],
      ['Incidents', 'Linked', v(c.incidents?.total)], ['Incidents', 'Open', v(c.incidents?.open)],
      ['Damage', 'Assessments validated', c.damage ? `${c.damage.validated} of ${c.damage.assessments}` : 'Not available'], ['Damage', 'Families affected', v(c.damage?.families)], ['Damage', 'People affected', v(c.damage?.people)],
      ['Damage', 'Houses totally damaged', v(c.damage?.houses_total)], ['Damage', 'Houses partly damaged', v(c.damage?.houses_partial)],
      ['Affected people (named)', 'Families', v(c.affected?.families)], ['Affected people (named)', 'People', v(c.affected?.people)],
      ...SECTORS.map((s) => ['Affected people (named)', SECTOR_LABEL[s], v(c.affected?.sectors[s])]),
      ['Centre teams', 'Centres', c.teams.centres], ['Centre teams', 'Centres with a team', c.teams.with_team], ['Centre teams', 'Centres without a team leader', c.teams.without_leader], ['Centre teams', 'Officers assigned', c.teams.officers],
      ['Relief', 'Relief cycles', v(c.relief?.cycles)],
      ['Evacuees on record (imported lists)', 'Families', v(c.evacuees_recorded?.families)], ['Evacuees on record (imported lists)', 'People', v(c.evacuees_recorded?.people)],
    ];
    const slug = c.disaster.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'disaster';
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="sitrep-${r.number}-${slug}.csv"`).header('cache-control', 'private, no-store')
      .send(toCsv(['Section', 'Figure', 'Value'], rows));
  });
};
