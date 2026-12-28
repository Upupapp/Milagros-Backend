/**
 * Sakuna history imports (Kim, 20 Nov 2026): the past evacuee lists imported for a disaster (kind `evacuees`, the LGU's
 * Pre-DisasterProfile form), read back. Who was listed, by centre and family, with totals; never mixed with the live
 * evacuation centre counts (those are admissions in Evacuee monitoring).
 *
 * Who may read: municipal staff who can open Evacuee monitoring, Damage & needs or Reports & executive (View), and the
 * Super Admin. The lists hold no barangay of their own, so barangay-scoped staff do not see them.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type EvacueeRecordRow } from '../../data/collections.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';
import { requireStaff, staffGuard } from '../access/service.ts';
import { fullName } from '../../lib/format-name.ts';

const SUBS = ['Evacuee monitoring', 'Damage & needs', 'Reports & executive'];
export const canReadEvacueeRecords = (p: Person) =>
  p.superAdmin || (p.scope === 'lgu' && SUBS.some((s) => canOpenSub(p, 'sakuna', subSlug(s)) && can(p, 'sakuna', s, 'View')));

/** Families and people on the imported lists of a disaster: one grouped count in the database (round 2, item 8). */
export async function evacueesRecorded(tx: RepositoryFactory, eventId: string): Promise<{ families: number; people: number }> {
  const byFamily = await tx.repo(C.evacueeRecords).countBy('family_key', { where: { event_id: eventId } });
  return { families: Object.keys(byFamily).length, people: Object.values(byFamily).reduce((n, v) => n + v, 0) };
}

/** The fields `evacueeTotals` counts with: a SitRep reads only these for every record of the disaster. */
export const TOTAL_FIELDS = ['centre', 'family_key', 'pwd', 'solo_parent', 'four_ps', 'pregnant', 'lactating', 'birthdate'] as const;
type TotalsRow = Pick<EvacueeRecordRow, (typeof TOTAL_FIELDS)[number]>;

const n = z.number().int();
const Record = z
  .object({
    id: z.string(),
    import_id: z.string(),
    centre: z.string(),
    family_key: z.string(),
    is_head: z.boolean(),
    name: z.string(),
    last_name: z.string(),
    first_name: z.string(),
    middle_name: z.string().nullable(),
    suffix: z.string().nullable(),
    relationship: z.string().nullable(),
    birthdate: z.string().nullable(),
    sex: z.enum(['Male', 'Female']).nullable(),
    place_of_birth: z.string().nullable(),
    civil_status: z.string().nullable(),
    education: z.string().nullable(),
    occupation: z.string().nullable(),
    contact: z.string().nullable(),
    address: z.string().nullable(),
    pregnant: z.boolean(),
    lactating: z.boolean(),
    pwd: z.boolean(),
    solo_parent: z.boolean(),
    four_ps: z.boolean(),
    person_link: z
      .object({ kind: z.enum(['individual', 'member']), id: z.string() })
      .nullable()
      .meta({
        description: 'The registry person (resident profile or household member) it is, when exactly one matched on name and date of birth',
      }),
  })
  .meta({ id: 'EvacueeRecord' });
const Totals = z
  .object({
    families: n,
    people: n,
    by_centre: z
      .array(z.object({ centre: z.string(), families: n, people: n }))
      .meta({ description: 'Most people first; "" is a row with no center named' }),
    sectors: z.object({
      pwd: n,
      solo_parents: n,
      four_ps: n,
      pregnant: n,
      lactating: n,
      seniors: n.meta({ description: '60 or older on the disaster’s start date (by date of birth)' }),
    }),
  })
  .meta({ description: 'The whole disaster’s imported lists (not narrowed by center or q)' });

const ageOn = (birthdate: string, day: string) => {
  const [by, bm, bd] = birthdate.split('-').map(Number) as [number, number, number];
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
};
/** The totals of a disaster's imported lists: families, people, by centre (most people first) and by sector. */
export function evacueeTotals(all: TotalsRow[], startedOn: string): z.infer<typeof Totals> {
  const centres = new Map<string, { families: Set<string>; people: number }>();
  for (const r of all) {
    const c = centres.get(r.centre) ?? { families: new Set(), people: 0 };
    c.families.add(r.family_key);
    c.people++;
    centres.set(r.centre, c);
  }
  const count = (f: (r: TotalsRow) => boolean) => all.filter(f).length;
  return {
    families: new Set(all.map((r) => r.family_key)).size,
    people: all.length,
    by_centre: [...centres]
      .map(([centre, c]) => ({ centre, families: c.families.size, people: c.people }))
      .sort((a, b) => b.people - a.people || a.centre.localeCompare(b.centre)),
    sectors: {
      pwd: count((r) => r.pwd),
      solo_parents: count((r) => r.solo_parent),
      four_ps: count((r) => r.four_ps),
      pregnant: count((r) => r.pregnant),
      lactating: count((r) => r.lactating),
      seniors: count((r) => !!r.birthdate && ageOn(r.birthdate, startedOn) >= 60),
    },
  };
}
const nameOf = (r: EvacueeRecordRow) => fullName(r);

export const evacueeRecordRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;
  app.get(
    '/staff/disasters/:id/evacuee-records',
    {
      preHandler: staffGuard({ tab: 'sakuna' }),
      schema: {
        tags: ['Sakuna'],
        security: [{ bearerAuth: [] }],
        operationId: 'listDisasterEvacueeRecords',
        summary: 'The past evacuee lists imported for a disaster (Pre-DisasterProfile form), by center and family, with totals',
        description:
          'Imported lists only (kind `evacuees`), never the live center admissions. Municipal staff who can open Evacuee monitoring, Damage & needs or Reports & executive (View), ' +
          'and the Super Admin; others 403. `centre` narrows to one center (exact, "" for none named); `q` searches names. Items in center, family and file order, the head first.',
        params: z.object({ id: z.uuid() }),
        querystring: z.object({
          centre: z.string().max(200).optional(),
          q: z.string().trim().max(100).optional(),
          cursor: z.string().max(200).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({ items: z.array(Record), next_cursor: z.string().nullable(), totals: Totals }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req, reply) => {
      const { person } = await requireStaff(req);
      if (!canReadEvacueeRecords(person))
        throw new AppError(
          403,
          'NO_ACCESS',
          'Past evacuee lists need Evacuee monitoring, Damage & needs or Reports & executive, for the whole municipality',
        );
      const ev = await store.repo(C.damageEvents).get(req.params.id);
      if (!ev) throw new AppError(404, 'NOT_FOUND', 'This disaster can’t be found');
      const all = (await store.repo(C.evacueeRecords).find({ where: { event_id: ev.id } })).sort(
        (a, b) =>
          a.centre.localeCompare(b.centre) ||
          a.family_key.localeCompare(b.family_key) ||
          Number(b.is_head) - Number(a.is_head) ||
          a.file_row - b.file_row ||
          a.id.localeCompare(b.id),
      );
      const totals = evacueeTotals(all, ev.started_on);
      const q = req.query.q?.toLowerCase();
      const rows = all.filter((r) => (req.query.centre === undefined || r.centre === req.query.centre) && (!q || hasWords(nameOf(r), q)));
      const page = pageAfterId(rows, req.query.cursor, req.query.limit);
      reply.header('cache-control', 'private, no-store');
      return {
        items: page.items.map((r) => ({
          id: r.id,
          import_id: r.import_id,
          centre: r.centre,
          family_key: r.family_key,
          is_head: r.is_head,
          name: nameOf(r),
          last_name: r.last_name,
          first_name: r.first_name,
          middle_name: r.middle_name,
          suffix: r.suffix,
          relationship: r.relationship,
          birthdate: r.birthdate,
          sex: r.sex,
          place_of_birth: r.place_of_birth,
          civil_status: r.civil_status,
          education: r.education,
          occupation: r.occupation,
          contact: r.contact,
          address: r.address,
          pregnant: r.pregnant,
          lactating: r.lactating,
          pwd: r.pwd,
          solo_parent: r.solo_parent,
          four_ps: r.four_ps,
          person_link: r.person_link,
        })),
        next_cursor: page.next_cursor,
        totals,
      };
    },
  );
};
