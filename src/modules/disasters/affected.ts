/**
 * Sakuna step 5b (Kim, 19 Nov 2026): who a disaster affected, by sector.
 *
 * "Affected" (Kim's choice, 19 Nov 2026): the families named in the disaster's validated damage assessments, and everyone
 * in them (the family head and the household members). Evacuees will count too once check-ins are tied to a disaster.
 * Each person is counted once, in the barangay of the assessment that named them, in every sector they belong to
 * (a person can be in several). Sectors come from the resident registry: senior citizen, PWD, solo parent, 4Ps,
 * farmer, fisherfolk.
 *
 * Privacy: a sector count of 1 to 4 is shown as "<5", in each barangay and in the totals, so nobody can be picked out.
 * The named list of farmers and fisherfolk (for BFAR and DA reports) is only for municipal staff who consolidate damage
 * assessments or manage disasters, and its export is logged (counts only, never names).
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type DamageRow, type FamilyMemberRow, type FamilyRow, type IndividualRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, scopeList, staffGuard } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { damageOffices } from '../damage/access.ts';
import { toCsv } from '../reports/service.ts';
import { householdsOnPaper } from '../registry/people.ts';
import { currentFamily } from '../residents/households.ts';
import { asDisaster } from './routes.ts';
import { fullName } from '../../lib/format-name.ts';
import { exportFileName, fileSlug } from '../../lib/file-names.ts';

export const SECTORS = ['seniors', 'pwd', 'solo_parents', 'four_ps', 'farmers', 'fisherfolk'] as const;
type Sector = (typeof SECTORS)[number];
export const SECTOR_LABEL: Record<Sector, string> = {
  seniors: 'Senior citizens',
  pwd: 'PWD',
  solo_parents: 'Solo parents',
  four_ps: '4Ps',
  farmers: 'Farmers',
  fisherfolk: 'Fisherfolk',
};
const FLAG: Record<Sector, string> = {
  seniors: 'is_senior_citizen',
  pwd: 'is_pwd',
  solo_parents: 'is_solo_parent',
  four_ps: 'is_four_ps_beneficiary',
  farmers: 'is_farmer',
  fisherfolk: 'is_fisherfolk',
};

/** A sector count: the number, or "<5" for 1 to 4. */
export const Cell = z.union([z.number().int(), z.literal('<5')]);
type CellType = z.infer<typeof Cell>;
export const hide = (n: number): CellType => (n > 0 && n < 5 ? '<5' : n);
const SectorCells = z.object(Object.fromEntries(SECTORS.map((s) => [s, Cell])) as Record<Sector, typeof Cell>);
const Row = SectorCells.extend({ barangay: z.string(), families: z.number().int(), people: z.number().int() });
const Affected = z.object({
  coverage: z.object({
    assessments_validated: z.number().int(),
    families_named: z.number().int(),
    people_named: z.number().int(),
    families_reported: z.number().int().nullable().meta({ description: 'Families the validated assessments reported, named or not' }),
    people_reported: z.number().int().nullable(),
  }),
  by_barangay: z.array(Row),
  totals: SectorCells.extend({ families: z.number().int(), people: z.number().int() }),
  farmers_fisherfolk: z
    .array(
      z.object({
        name: z.string(),
        barangay: z.string(),
        farmer: z.boolean(),
        fisherfolk: z.boolean(),
        rsbsa_no: z.string().nullable(),
        fishr_no: z.string().nullable(),
      }),
    )
    .nullable()
    .meta({ description: 'Named farmers and fisherfolk; null for staff who may not see names' }),
});
type AffectedType = z.infer<typeof Affected>;

const opens = (p: Person, sub: string) => p.superAdmin || (canOpenSub(p, 'sakuna', subSlug(sub)) && can(p, 'sakuna', sub, 'View'));
/** Who may see names: municipal staff who consolidate damage assessments or manage disasters, and the Super Admin. */
const seesNames = (p: Person) =>
  p.superAdmin ||
  (p.scope === 'lgu' &&
    (can(p, 'sakuna', 'Damage & needs', 'Consolidate assessments') || can(p, 'sakuna', 'Reports & executive', 'Manage disasters')));
const current = (r: DamageRow) => r.status === 'validated' && r.validated_revision === r.content_revision;
const flagged = (row: Record<string, unknown>, s: Sector) => row[FLAG[s]] === true;

/** Rows fetched per query when the families of a disaster are read (round 2, item 8). */
const CHUNK = 500;

/**
 * The families named in `valid`, their heads and their members, read a chunk of ids at a time: a few queries for a
 * disaster that named thousands of families, where it used to be three queries per family (inside the SitRep's write
 * unit, holding the write lock all the while). Every family is read; nothing is cut.
 * `now`: the family that has the people of a named one today, when its household was combined into another (2 Jan 2027).
 * `own`: the own record of somebody whose family was named beside the one they are listed in. Their own is empty then, so it is
 * not a second family: they count in the other one (registry/people.ts `householdsOnPaper`), with what their own record says.
 */
async function namedFamilies(tx: RepositoryFactory, valid: DamageRow[]) {
  const ids = [...new Set(valid.flatMap((r) => r.data.family_ids))];
  const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));
  const families = new Map<string, FamilyRow>();
  for (const part of chunks(ids)) for (const f of await tx.repo(C.families).find({ in: { id: part } })) families.set(f.id, f);
  const now = new Map<string, string>();
  for (const named of [...families.values()]) {
    if (!named.combined_into) continue;
    const family = await currentFamily(tx, named.id);
    if (!family || family.id === named.id) continue;
    now.set(named.id, family.id);
    families.delete(named.id);
    families.set(family.id, family);
  }
  const heads = new Map<string, IndividualRow>();
  for (const part of chunks([...new Set([...families.values()].map((f) => f.head_individual_id))]))
    for (const h of await tx.repo(C.individuals).find({ in: { id: part } })) heads.set(h.id, h);
  const own = new Map<string, IndividualRow>();
  const atHome = new Map([...families.values()].map((f) => [f.household_id, f]));
  for (const part of chunks([...new Set([...families.values()].map((f) => f.owner_account_id))]))
    for (const [id, { lives_in }] of await householdsOnPaper(tx, part)) {
      const family = atHome.get(id);
      if (!family || !atHome.has(lives_in)) continue;
      const head = heads.get(family.head_individual_id);
      if (head) own.set(head.account_id, head);
      families.delete(family.id);
    }
  const members = new Map<string, FamilyMemberRow[]>();
  for (const part of chunks([...families.keys()])) {
    for (const m of await tx.repo(C.familyMembers).find({ in: { family_id: part } }))
      members.set(m.family_id, [...(members.get(m.family_id) ?? []), m]);
  }
  return { families, heads, members, now, own };
}

/** Who the disaster affected, as this person may see it; null without access to Damage & needs. */
export async function affected(person: Person, tx: RepositoryFactory, eventId: string): Promise<AffectedType | null> {
  if (!opens(person, 'Damage & needs')) return null;
  let rows = scopeList(
    person,
    'sakuna',
    await tx.repo(C.damageAssessments).find({ where: { event_id: eventId } }),
    (r: DamageRow) => r.barangay,
  );
  const offices = await damageOffices(tx, person);
  if (offices) rows = rows.filter((r) => offices.includes(r.office_id));
  const valid = rows.filter(current).sort((a, b) => a.barangay.localeCompare(b.barangay));
  const named = await namedFamilies(tx, valid);
  const names = seesNames(person);
  const seen = new Set<string>();
  const acc = new Map<string, { families: number; people: number } & Record<Sector, number>>();
  const list: NonNullable<AffectedType['farmers_fisherfolk']> = [];
  let familiesReported: number | null = null,
    peopleReported: number | null = null;
  for (const r of valid) {
    if (r.data.families !== null) familiesReported = (familiesReported ?? 0) + r.data.families;
    if (r.data.people !== null) peopleReported = (peopleReported ?? 0) + r.data.people;
    const a = acc.get(r.barangay) ?? {
      families: 0,
      people: 0,
      ...(Object.fromEntries(SECTORS.map((s) => [s, 0])) as Record<Sector, number>),
    };
    acc.set(r.barangay, a);
    for (const id of r.data.family_ids) {
      const fid = named.now.get(id) ?? id;
      if (seen.has('family:' + fid)) continue;
      seen.add('family:' + fid);
      const family = named.families.get(fid);
      if (!family) continue;
      a.families++;
      const head = named.heads.get(family.head_individual_id);
      const members = named.members.get(fid) ?? [];
      const people: { key: string; name: string; row: Record<string, unknown> }[] = [];
      if (head)
        people.push({
          key: 'account:' + head.account_id,
          // The full name, as the members' names in this list are (standards batch 2).
          name: fullName(head),
          row: head as unknown as Record<string, unknown>,
        });
      for (const m of members)
        people.push({
          key: m.linked_account_id ? 'account:' + m.linked_account_id : 'member:' + m.id,
          name: m.full_name,
          row: (named.own.get(m.linked_account_id ?? '') ?? m) as unknown as Record<string, unknown>,
        });
      for (const p of people) {
        if (seen.has(p.key)) continue;
        seen.add(p.key);
        a.people++;
        for (const s of SECTORS) if (flagged(p.row, s)) a[s]++;
        const farmer = flagged(p.row, 'farmers'),
          fisher = flagged(p.row, 'fisherfolk');
        if (names && (farmer || fisher))
          list.push({
            name: p.name,
            barangay: r.barangay,
            farmer,
            fisherfolk: fisher,
            rsbsa_no: (p.row['rsbsa_no'] as string | null | undefined) ?? null,
            fishr_no: (p.row['fishr_no'] as string | null | undefined) ?? null,
          });
      }
    }
  }
  const total = { families: 0, people: 0, ...(Object.fromEntries(SECTORS.map((s) => [s, 0])) as Record<Sector, number>) };
  for (const a of acc.values()) {
    total.families += a.families;
    total.people += a.people;
    for (const s of SECTORS) total[s] += a[s];
  }
  const cells = (a: Record<Sector, number>) => Object.fromEntries(SECTORS.map((s) => [s, hide(a[s])])) as Record<Sector, CellType>;
  return {
    coverage: {
      assessments_validated: valid.length,
      families_named: total.families,
      people_named: total.people,
      families_reported: familiesReported,
      people_reported: peopleReported,
    },
    by_barangay: [...acc].map(([barangay, a]) => ({ barangay, families: a.families, people: a.people, ...cells(a) })),
    totals: { families: total.families, people: total.people, ...cells(total) },
    farmers_fisherfolk: names ? list.sort((x, y) => x.barangay.localeCompare(y.barangay) || x.name.localeCompare(y.name)) : null,
  };
}

const params = z.object({ id: z.uuid() });
const base = { tags: ['Sakuna'], security: [{ bearerAuth: [] }] };
const errors = errorResponses(400, 401, 403, 404);

export const affectedRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.get(
    '/staff/disasters/:id/affected',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'getDisasterAffected',
        summary: 'Who the disaster affected, by barangay and sector (people in its validated damage assessments); 1 to 4 shown as "<5"',
        params,
        response: { 200: Affected, ...errors },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      asDisaster(await store.repo(C.damageEvents).require(req.params.id));
      const out = await affected(ctx.person, store, req.params.id);
      if (!out) throw new AppError(403, 'NO_ACCESS', 'Affected people need access to Damage & needs');
      return out;
    },
  );
  app.get(
    '/staff/disasters/:id/affected/export',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        ...base,
        operationId: 'exportDisasterAffected',
        summary:
          'The sector report (part=sectors) or the named farmers and fisherfolk (part=farmers), as CSV. A names export is logged with its count.',
        params,
        querystring: z.object({ part: z.enum(['sectors', 'farmers']).default('sectors') }),
        response: { 200: z.string(), ...errors },
      },
    },
    async (req, reply) => {
      const { csv, file } = await store.run(async (tx) => {
        const ctx = await requireStaff(req);
        const d = asDisaster(await tx.repo(C.damageEvents).require(req.params.id));
        const out = await affected(ctx.person, tx, req.params.id);
        if (!out) throw new AppError(403, 'NO_ACCESS', 'Affected people need access to Damage & needs');
        const slug = fileSlug(d.name) || 'disaster';
        const today = req.server.deps.clock.now();
        let csv: string, file: string;
        if (req.query.part === 'farmers') {
          if (!out.farmers_fisherfolk)
            throw new AppError(
              403,
              'NO_ACCESS',
              'Only municipal staff who consolidate damage assessments or manage disasters can download names',
            );
          csv = toCsv(
            ['Name', 'Barangay', 'Farmer', 'Fisherfolk', 'RSBSA number', 'FishR number'],
            out.farmers_fisherfolk.map((p) => [
              p.name,
              p.barangay,
              p.farmer ? 'Yes' : '',
              p.fisherfolk ? 'Yes' : '',
              p.rsbsa_no ?? '',
              p.fishr_no ?? '',
            ]),
          );
          file = exportFileName(`farmers-fisherfolk-${slug}`, 'csv', { date: today });
          await appendAudit(tx, req, {
            action: 'disaster.affected_export',
            entity: 'damage_event',
            entity_id: d.id,
            after: { part: 'farmers', rows: out.farmers_fisherfolk.length },
          });
        } else {
          const head = ['Barangay', 'Families', 'People', ...SECTORS.map((s) => SECTOR_LABEL[s])];
          csv = toCsv(head, [
            ...out.by_barangay.map((r) => [r.barangay, r.families, r.people, ...SECTORS.map((s) => r[s])]),
            ['All barangays', out.totals.families, out.totals.people, ...SECTORS.map((s) => out.totals[s])],
          ]);
          file = exportFileName(`affected-by-sector-${slug}`, 'csv', { date: today });
        }
        return { csv, file };
      });
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${file}"`)
        .header('cache-control', 'private, no-store')
        .send(csv);
    },
  );
};
