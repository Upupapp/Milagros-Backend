/**
 * Who can take the next step (people.ts). Two questions, one answer:
 * - `GET /staff/who-can/:step/:id`: a record waits; who can decide it, and did I do the step before it?
 * - `GET /staff/who-can?tab&item&actions`: a page has no button for me; who has that right, and who does what here?
 * Names and roles of staff only, for staff who may open the record or the page themselves.
 */
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, canOpenSub, inScope, itemsOf, TABS, visibleBarangays } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { subSlug, tabByKey } from '../access/portal/nav.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { scoped as advisory } from '../alerts/access.ts';
import { advisoryWaits } from '../alerts/service.ts';
import { readable as barangayUpdate, updateWaits } from '../barangay-updates/access.ts';
import { scoped as incident } from '../command/access.ts';
import { closureWaits } from '../command/admission.ts';
import { scoped as damageReport } from '../damage/access.ts';
import { reportWaits } from '../damage/service.ts';
import { casualtyToCheck, casualtyWaits } from '../disasters/casualties.ts';
import { barangayWaits } from '../preparedness/routes.ts';
import { requestWaits } from '../relief-coverage/decision.ts';
import { staffDetail } from '../relief-intake/service.ts';
import { handOutWaits, openListWaits } from '../relief-lists/service.ts';
import { nextPeople, type Member, type Waits } from './people.ts';

/** Each step that needs somebody else: the record, read by the rule of its own page, and what it waits for. */
const STEPS = {
  'barangay-update': async (req, tx, id) => updateWaits((await barangayUpdate(req, tx, id)).row),
  advisory: async (req, tx, id) => advisoryWaits(tx, (await advisory(req, tx, id)).advisory),
  closure: async (req, tx, id) => closureWaits(tx, (await incident(req, tx, id)).incident),
  'damage-report': async (req, tx, id) => reportWaits(tx, (await damageReport(req, tx, id)).row),
  casualty: async (req, tx, id) => casualtyWaits(await casualtyToCheck(req, tx, id)),
  preparedness: barangayWaits,
  'relief-request': async (req, tx, id) => {
    await staffDetail(req, tx, id);
    return requestWaits(req, tx, id);
  },
  'relief-list': openListWaits,
  'relief-hand-out': handOutWaits,
} satisfies Record<string, (req: FastifyRequest, tx: RepositoryFactory, id: string) => Promise<Waits>>;
type Step = keyof typeof STEPS;

/** People named at most; `total` says how many there are. */
const NAMED = 12;
const people = z
  .array(
    z.object({
      name: z.string(),
      role: z.string(),
      super_admin: z.boolean(),
      barangays: z.array(z.string()).nullable().meta({ description: 'The barangays they work in; null: the whole municipality' }),
    }),
  )
  .meta({ description: `Who can, at most ${NAMED}: those who aren’t Super Admins first, each group by name` });
const total = z.number().int().meta({ description: 'How many can' });
const Needs = z.object({ item: z.string(), action: z.string() }).meta({
  description: 'The right the step needs, as Access control names it',
  example: { item: 'Barangay updates', action: 'Approve moves' },
});
const WhoCan = z
  .object({
    waiting: z.boolean().meta({ description: 'False when the record isn’t waiting for this step (any more); then nobody is named' }),
    mine: z.boolean().meta({ description: 'You did the step before this one, so somebody else takes this one' }),
    needs: Needs,
    people,
    total: total.meta({ description: 'How many can. 0: nobody else can yet, so somebody has to get the right first' }),
  })
  .meta({ id: 'WhoCan' });
const WhoHas = z.object({ rights: z.array(z.object({ action: z.string(), people, total })) }).meta({ id: 'WhoHas' });

const named = (members: Member[]) => ({
  people: members
    .slice(0, NAMED)
    .map(({ person: p }) => ({ name: p.name, role: p.role, super_admin: p.superAdmin, barangays: visibleBarangays(p) })),
  total: members.length,
});

/** The Sakuna pages that also ask for an office of that area: the right alone opens nothing there. Who has one, by person. */
const OFFICES: Readonly<Record<string, (tx: RepositoryFactory) => Promise<string[]>>> = {
  'Command & response': async (tx) => assigned(await tx.repo(C.commandAccess).find({})),
  'Advisories & alerts': async (tx) => assigned(await tx.repo(C.alertAccess).find({})),
  'Damage & needs': async (tx) => assigned(await tx.repo(C.damageAccess).find({})),
  'Relief & logistics': async (tx) => assigned(await tx.repo(C.reliefAccess).find({})),
  'Evacuee monitoring': async (tx) =>
    (await tx.repo(C.evacuationAccess).find({}))
      .filter((a) => a.office_ids.length || a.receiving_centre_ids.length)
      .map((a) => a.person_id),
  'Coordination directory': async (tx) =>
    (await tx.repo(C.directoryAccess).find({}))
      .filter((a) => a.lgu || a.office_ids.length || a.barangay_ids.length || a.event_ids.length || a.centre_ids.length)
      .map((a) => a.person_id),
};
/**
 * What happens in a warehouse needs one of your own, a Super Admin too: the packs are in it (relief-physical/authority.ts `lotView`,
 * relief/stock.ts `explicitlyAssigned`). Only receiving stock is open to a Super Admin everywhere (relief/service.ts `warehouse`).
 */
const IN_A_WAREHOUSE = ['Receive stock', 'Adjust stock', 'Release relief', 'Distribute relief', 'Receive relief'];
/** Deciding a family's request needs a relief program of your own, a Super Admin too (relief-rules/service.ts `reliefDeciders`). */
const OF_A_PROGRAM = ['Approve relief', 'Approve make-up packs'];
async function inRelief(tx: RepositoryFactory, item: string, actions: string[]): Promise<((p: Person, action: string) => boolean) | null> {
  if (item !== 'Relief & logistics' || !actions.some((a) => IN_A_WAREHOUSE.includes(a) || OF_A_PROGRAM.includes(a))) return null;
  const stores = new Set((await tx.repo(C.reliefAccess).find({})).filter((a) => a.warehouse_ids.length).map((a) => a.person_id)),
    programs = new Set((await tx.repo(C.reliefIntakeAssignments).find({ where: { active: true } })).map((a) => a.person_id));
  return (p, action) =>
    IN_A_WAREHOUSE.includes(action)
      ? stores.has(p.id) || (action === 'Receive stock' && p.superAdmin)
      : !OF_A_PROGRAM.includes(action) || programs.has(p.id);
}
/**
 * On Reports & executive only a report and its improvements ask for an office there (executive/access.ts `scope`); recording a
 * disaster or a casualty list doesn't.
 */
const OF_A_REPORT = ['Generate reports', 'Export reports', 'Edit improvements', 'Close improvements'];
async function withReportOffice(tx: RepositoryFactory, item: string, actions: string[]): Promise<Set<string> | null> {
  if (item !== 'Reports & executive' || !actions.some((a) => OF_A_REPORT.includes(a))) return null;
  return new Set(assigned(await tx.repo(C.reportAccess).find({})));
}
const assigned = (rows: { person_id: string; office_ids: string[] }[]) => rows.filter((a) => a.office_ids.length).map((a) => a.person_id);
async function withOffice(tx: RepositoryFactory, tab: string, item: string): Promise<Set<string> | null> {
  const read = tab === 'sakuna' ? OFFICES[item] : undefined;
  return read ? new Set(await read(tx)) : null;
}

export const nextPersonRoutes: FastifyPluginAsyncZod = async (app) => {
  const base = { tags: ['access'], security: [{ bearerAuth: [] }] };
  const { store } = app.deps;

  app.get(
    '/staff/who-can/:step/:id',
    {
      schema: {
        ...base,
        operationId: 'whoCanTakeStep',
        summary: 'Who can take the step this record waits for',
        description:
          'For a page that waits for somebody else: the people who can decide the record now, by the same rules as the decision itself (right, barangay, office, and never the person who did the step before). ' +
          'Whoever may open the record may ask. `id`: the record’s id; for `preparedness` the barangay’s id.',
        params: z.object({ step: z.enum(Object.keys(STEPS) as [Step, ...Step[]]), id: z.string().min(1).max(100) }),
        response: { 200: WhoCan, ...errorResponses(401, 403, 404, 409) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const w = await STEPS[req.params.step](req, tx, req.params.id),
          ctx = await requireStaff(req);
        return {
          waiting: w.waiting,
          mine: w.waiting && w.did({ user_id: ctx.user.id, person: ctx.person }),
          needs: w.needs,
          ...named(await nextPeople(tx, w)),
        };
      }),
  );

  app.get(
    '/staff/who-can',
    {
      schema: {
        ...base,
        operationId: 'whoHasRights',
        summary: 'Who has which right on a page',
        description:
          'For "who can do what here", and for a page without a button for the signed-in person: the staff who have each right (in Sakuna also an office of that area). ' +
          'Whoever may see the page may ask; 400 UNKNOWN_RIGHT for a page or right that Access control doesn’t have.',
        querystring: z.object({
          tab: z.enum(TABS.map((t) => t.key) as [string, ...string[]]),
          item: z
            .string()
            .min(1)
            .max(100)
            .meta({ description: 'The page, or the item of a tab that has items', example: 'Barangay updates' }),
          barangay: z
            .string()
            .min(1)
            .max(100)
            .optional()
            .meta({ description: 'Only the staff whose area has this barangay', example: 'Tawad' }),
          actions: z
            .string()
            .min(1)
            .max(2000)
            .meta({ description: 'The rights, separated by |', example: 'Submit barangay updates|Approve moves' })
            .transform((v) => [...new Set(v.split('|').map((a) => a.trim()))].filter(Boolean)),
        }),
        response: { 200: WhoHas, ...errorResponses(400, 401, 403) },
      },
    },
    (req) =>
      store.run(async (tx) => {
        const { tab, item, actions, barangay } = req.query,
          known = tabByKey(tab)!,
          // In a tab without items of its own (Residents, Sakuna) the page is the item.
          page = known.subs.some((s) => s.label === item);
        if (!itemsOf(known).includes(item) || actions.some((a) => !known.actions.includes(a)))
          throw new AppError(400, 'UNKNOWN_RIGHT', 'Access control has no such page or right.');
        const ctx = await requireStaff(req);
        if (page) assertSub(ctx.person, tab, item);
        assertCan(ctx.person, tab, item, 'View');
        const offices = await withOffice(tx, tab, item),
          relief = tab === 'sakuna' ? await inRelief(tx, item, actions) : null,
          reports = tab === 'sakuna' ? await withReportOffice(tx, item, actions) : null,
          staff = await nextPeople(tx, {
            waiting: true,
            needs: { item, action: 'View' },
            may: (p) =>
              (!page || canOpenSub(p, tab, subSlug(item))) &&
              (!barangay || inScope(p, tab, barangay)) &&
              (!offices || p.superAdmin || offices.has(p.id) || (item === 'Damage & needs' && p.scope !== 'lgu')),
            did: () => false,
          });
        const has = (p: Person, action: string) =>
          can(p, tab, item, action) &&
          (!relief || relief(p, action)) &&
          (!reports || p.superAdmin || !OF_A_REPORT.includes(action) || reports.has(p.id));
        return { rights: actions.map((action) => ({ action, ...named(staff.filter((m) => has(m.person, action))) })) };
      }),
  );
};
