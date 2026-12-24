/**
 * Sakuna step 4 (Kim, 19 Nov 2026): evacuation centre teams.
 *
 * - A team belongs to one centre for one disaster ("set up fresh every disaster"): one team leader and up to four
 *   members, five officers at most. Staff accounts only for now ("leave an option for barangay volunteers": members
 *   carry a `kind`, today always 'staff').
 * - An officer is on at most one centre's team per disaster, so nobody is counted at two centres.
 * - Every change is kept: the team's own history (who changed it, before and after) and the audit log.
 * - Reading teams and the personnel report: anyone who may see disasters, or who opens Centre profiles; centres only in
 *   their barangays. Assigning: whoever manages disasters (the MDRRMO head, the Super Admin), whole-municipality staff,
 *   signed in as themselves, while the disaster is not completed.
 */
import { isDeepStrictEqual } from 'node:util';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type CentreTeamMember, type CentreTeamRow, type EvacuationCentreRow, type StaffProfileRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { findWithin } from '../../lib/row-limits.ts';
import { exportFileName, fileSlug } from '../../lib/file-names.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { canOpenSub } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { toCsv } from '../reports/service.ts';
import { asDisaster, canManageDisasters } from './routes.ts';
import { canReadDisasters } from './access.ts';
import { listedCentres } from './listed-centres.ts';

const MAX_TEAM = 5;
const params = z.object({ id: z.uuid() });
const bearer = [{ bearerAuth: [] }];
const errors = errorResponses(400, 401, 403, 404, 409);
const base = { tags: ['Sakuna'], security: bearer };

const Member = z.object({
  kind: z.literal('staff'),
  person_id: z.string(),
  role: z.enum(['leader', 'member']),
  name: z.string(),
  title: z.string(),
});
const Team = z.object({ id: z.uuid(), version: z.number().int(), members: z.array(Member), updated_at: z.string() });
const CentreTeams = z.object({
  disaster: z.object({ id: z.uuid(), name: z.string(), state: z.string() }),
  can_assign: z.boolean(),
  centres: z.array(
    z.object({ centre: z.object({ id: z.string(), name: z.string(), barangay: z.string(), status: z.string() }), team: Team.nullable() }),
  ),
  staff: z
    .array(z.object({ person_id: z.string(), name: z.string(), title: z.string() }))
    .meta({ description: 'Staff who can be assigned; only for those who may assign' }),
  next_cursor: NextCursor,
});
/**
 * Centres and staff the team pages read before they refuse with 409 TOO_MANY_RECORDS (round 2, item 8). They used to
 * read the first 500 centres and the first 1,000 staff and drop the rest without a word.
 */
const CENTRES_MAX = 5000;
const STAFF_MAX = 5000;
const Put = z
  .object({
    expected_version: z.number().int().min(0).meta({ description: '0 for a center with no team yet' }),
    members: z.array(z.object({ person_id: z.string().min(1), role: z.enum(['leader', 'member']) }).strict()).max(MAX_TEAM),
  })
  .strict();
const History = z.object({
  items: z.array(z.object({ id: z.uuid(), recorded_at: z.string(), by: z.string(), before: z.array(Member), after: z.array(Member) })),
});

const opens = (p: Person) =>
  canReadDisasters(p) || canOpenSub(p, 'sakuna', 'centre-profiles') || canOpenSub(p, 'sakuna', 'evacuation-centres');

async function reader(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const ctx = await requireStaff(req);
  if (!opens(ctx.person)) throw new AppError(403, 'NO_ACCESS', 'You need access to disasters or evacuation centers to see center teams');
  const disaster = asDisaster(await tx.repo(C.damageEvents).require(id));
  const rows = await findWithin(tx.repo(C.evacuationCentres), {}, CENTRES_MAX, 'evacuation centers');
  const teams = await tx.repo(C.centreTeams).find({ where: { event_id: disaster.id } });
  const inScope = (list: EvacuationCentreRow[]) =>
    scopeList(ctx.person, 'sakuna', list, (c: EvacuationCentreRow) => c.barangay).sort(
      (a, b) => a.barangay.localeCompare(b.barangay) || a.name.localeCompare(b.name),
    );
  // `centres` is what is listed and counted; `all` also has the older rows, which a team can still be saved for or read.
  return { ctx, disaster, teams, centres: inScope(listedCentres(rows, teams)), all: inScope(rows) };
}
const canAssign = (p: Person) => canManageDisasters(p) && (p.superAdmin || p.scope === 'lgu');

async function people(tx: RepositoryFactory) {
  const profiles = await findWithin(tx.repo(C.staffProfiles), {}, STAFF_MAX, 'staff profiles');
  const users = new Map(
    (await findWithin(tx.repo(C.users), { where: { kind: 'staff' } }, STAFF_MAX, 'staff accounts')).map((u) => [u.id, u]),
  );
  return new Map(profiles.map((p) => [p.person_id, { profile: p, active: !users.get(p.user_id)?.disabled_at }]));
}
/** BE-27: the centre's reported status as its profile says (as Evacuation centres and the app show it); the older row's status only when it has no profile. */
const reportedStatus = (c: EvacuationCentreRow) => c.profile_state?.profile.reported_status ?? c.status;
const named = (m: CentreTeamMember, who: Map<string, { profile: StaffProfileRow }>) => ({
  ...m,
  name: who.get(m.person_id)?.profile.display_name ?? 'Unknown staff',
  title: who.get(m.person_id)?.profile.role_title ?? '',
});
const ordered = (ms: CentreTeamMember[]) => [...ms.filter((m) => m.role === 'leader'), ...ms.filter((m) => m.role === 'member')];
/**
 * The same team: the same leader and the same members in the same order. Compared field by field, never as JSON text:
 * Postgres keeps members as jsonb, which reorders each member's keys, so the stored and the sent text never matched.
 */
export const sameTeam = (a: readonly CentreTeamMember[], b: readonly CentreTeamMember[]) => {
  const norm = (ms: readonly CentreTeamMember[]) => ordered([...ms]).map((m) => ({ kind: m.kind, person_id: m.person_id, role: m.role }));
  return isDeepStrictEqual(norm(a), norm(b));
};

export const teamRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;

  app.get(
    '/staff/disasters/:id/teams',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'listCentreTeams',
        summary: 'Each center in the person’s barangays with its team for this disaster',
        description:
          'Every center in the person’s barangays that is on the Evacuation centers page, and any older one with a team for this disaster (round 2, 23 Nov 2026: never the first 500 only). Without `limit` or `cursor` all of them come back as before; with them the centers are paged in the same order (barangay, then name) and `next_cursor` leads on. Past 5,000 centers or staff: 409 TOO_MANY_RECORDS.',
        params,
        querystring: z.object(PageQuery),
        response: { 200: CentreTeams, ...errors },
      },
    },
    async (req) =>
      store.read(async (tx) => {
        const { ctx, disaster, centres, teams: rows } = await reader(req, tx, req.params.id);
        const page = optionalPageAfterId(centres, req.query.cursor, req.query.limit);
        const teams = new Map(rows.map((t) => [t.centre_id, t]));
        const who = await people(tx);
        const assign = canAssign(ctx.person) && disaster.state !== 'completed';
        return {
          disaster: { id: disaster.id, name: disaster.name, state: disaster.state },
          can_assign: assign,
          next_cursor: page.next_cursor,
          centres: page.items.map((c) => {
            const t = teams.get(c.id);
            return {
              centre: { id: c.id, name: c.name, barangay: c.barangay, status: reportedStatus(c) },
              team: t
                ? { id: t.id, version: t.version, updated_at: t.updated_at, members: ordered(t.members).map((m) => named(m, who)) }
                : null,
            };
          }),
          staff: assign
            ? [...who.values()]
                .filter((w) => w.active)
                .map((w) => ({ person_id: w.profile.person_id, name: w.profile.display_name, title: w.profile.role_title }))
                .sort((a, b) => a.name.localeCompare(b.name))
            : [],
        };
      }),
  );

  app.put(
    '/staff/disasters/:id/teams/:centreId',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'putCentreTeam',
        summary: 'Set a center’s team for this disaster: one leader and up to 4 members, each on one center only',
        params: z.object({ id: z.uuid(), centreId: z.string().min(1) }),
        body: Put,
        response: { 200: Team, ...errors },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { ctx, disaster, all: centres, teams: all } = await reader(req, tx, req.params.id);
        if (!canAssign(ctx.person))
          throw new AppError(403, 'NO_ACCESS', 'Only staff who manage disasters, for the whole municipality, can assign center teams');
        if (ctx.viewingAs) throw new AppError(403, 'ACTUAL_ACTOR_REQUIRED', 'Return to your own account to assign center teams');
        if (disaster.state === 'completed')
          throw new AppError(409, 'DISASTER_COMPLETED', 'This disaster is completed. Reopen it to change its teams.');
        const centre = centres.find((c) => c.id === req.params.centreId);
        if (!centre) throw new AppError(404, 'NOT_FOUND', 'This center is not in your barangays');
        const members = req.body.members.map((m): CentreTeamMember => ({ kind: 'staff', person_id: m.person_id, role: m.role }));
        if (new Set(members.map((m) => m.person_id)).size !== members.length)
          throw new AppError(400, 'TEAM_DUPLICATE', 'The same officer is listed twice');
        const leaders = members.filter((m) => m.role === 'leader').length;
        if (members.length && leaders !== 1) throw new AppError(400, 'TEAM_LEADER', 'A team needs exactly one team leader');
        const who = await people(tx);
        for (const m of members) {
          const w = who.get(m.person_id);
          if (!w) throw new AppError(400, 'TEAM_UNKNOWN_STAFF', 'Choose officers from the staff accounts');
          if (!w.active) throw new AppError(409, 'TEAM_STAFF_DISABLED', `${w.profile.display_name}’s account is turned off`);
        }
        const old = all.find((t) => t.centre_id === centre.id) ?? null;
        assertVersion('centre_team', old ?? { id: centre.id, version: 0 }, req.body.expected_version);
        for (const t of all) {
          if (t.centre_id === centre.id) continue;
          const clash = t.members.find((m) => members.some((n) => n.person_id === m.person_id));
          if (clash) {
            const other = await tx.repo(C.evacuationCentres).get(t.centre_id);
            throw new AppError(
              409,
              'OFFICER_ALREADY_ASSIGNED',
              `${who.get(clash.person_id)?.profile.display_name ?? 'An officer'} is already on the team at ${other?.name ?? 'another center'} for this disaster`,
            );
          }
        }
        if (old && sameTeam(old.members, members)) {
          markNoChange(req);
          return { id: old.id, version: old.version, updated_at: old.updated_at, members: ordered(old.members).map((m) => named(m, who)) };
        }
        if (!old && !members.length) throw new AppError(400, 'TEAM_EMPTY', 'Add at least the team leader');
        const saved: CentreTeamRow = old
          ? await tx.repo(C.centreTeams).update(old.id, { members }, old.version)
          : await tx.repo(C.centreTeams).insert({ event_id: disaster.id, centre_id: centre.id, members });
        const seq = (await tx.repo(C.centreTeamHistory).find({ where: { team_id: saved.id } })).length + 1;
        await tx.repo(C.centreTeamHistory).insert({
          seq,
          team_id: saved.id,
          event_id: disaster.id,
          centre_id: centre.id,
          actor_user_id: ctx.user.id,
          acting_person_id: ctx.person.id,
          before: old?.members ?? [],
          after: members,
          recorded_at: clock.now().toISOString(),
        });
        await appendAudit(tx, req, { action: 'centre_team.set', entity: 'centre_team', entity_id: saved.id, before: old, after: saved });
        return {
          id: saved.id,
          version: saved.version,
          updated_at: saved.updated_at,
          members: ordered(saved.members).map((m) => named(m, who)),
        };
      }),
  );

  app.get(
    '/staff/disasters/:id/teams/:centreId/history',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'listCentreTeamHistory',
        summary: 'Every change to a center’s team for this disaster, newest first',
        params: z.object({ id: z.uuid(), centreId: z.string().min(1) }),
        response: { 200: History, ...errors },
      },
    },
    async (req) =>
      store.read(async (tx) => {
        const { disaster, all: centres } = await reader(req, tx, req.params.id);
        if (!centres.some((c) => c.id === req.params.centreId))
          throw new AppError(404, 'NOT_FOUND', 'This center is not in your barangays');
        const rows = (await tx.repo(C.centreTeamHistory).find({ where: { event_id: disaster.id } }))
          .filter((h) => h.centre_id === req.params.centreId)
          .sort((a, b) => b.recorded_at.localeCompare(a.recorded_at) || b.seq - a.seq);
        const who = await people(tx);
        return {
          items: rows.map((h) => ({
            id: h.id,
            recorded_at: h.recorded_at,
            by: who.get(h.acting_person_id)?.profile.display_name ?? 'Unknown staff',
            before: ordered(h.before).map((m) => named(m, who)),
            after: ordered(h.after).map((m) => named(m, who)),
          })),
        };
      }),
  );

  app.get(
    '/staff/disasters/:id/teams/export',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'exportCentreTeams',
        summary: 'Personnel report: every center in the person’s barangays with its leader and members for this disaster (CSV)',
        params,
        response: { 200: z.string(), ...errors },
      },
    },
    async (req, reply) => {
      const { disaster, rows } = await store.read(async (tx) => {
        const { disaster, centres, teams: saved } = await reader(req, tx, req.params.id);
        const teams = new Map(saved.map((t) => [t.centre_id, t]));
        const who = await people(tx);
        const rows: unknown[][] = [];
        for (const c of centres) {
          const t = teams.get(c.id);
          if (!t || !t.members.length) {
            rows.push([c.name, c.barangay, 'No team yet', '', '']);
            continue;
          }
          for (const m of ordered(t.members)) {
            const n = named(m, who);
            rows.push([c.name, c.barangay, m.role === 'leader' ? 'Team leader' : 'Member', n.name, n.title]);
          }
        }
        return { disaster, rows };
      });
      const file = exportFileName(`center-teams-${fileSlug(disaster.name) || 'disaster'}`, 'csv', { date: clock.now() });
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${file}"`)
        .header('cache-control', 'private, no-store')
        .send(toCsv(['Center', 'Barangay', 'Role', 'Name', 'Position'], rows));
    },
  );
};
