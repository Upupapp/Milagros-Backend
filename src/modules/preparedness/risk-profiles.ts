import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C, type AssessmentRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { manilaDate } from '../../lib/time.ts';
import { canOpenSub, canOpenTab, visibleBarangays, type Person } from '../access/engine.ts';
import { subSlug, tabByKey } from '../access/portal/nav.ts';
import { assertInScope, requireStaff, scopeIn, staffGuard } from '../access/service.ts';
import { loadRegistry, type Registry } from '../registry/people.ts';
import { incidentAnalytics } from '../sakuna-insights/analytics.ts';
import { Domain, Group, Risk } from './schemas.ts';
import { assessmentGroup, ensureAssessment, freshness } from './service.ts';
import { Detail, incidentPins, riskDetail } from './risk-detail.ts';

/**
 * Barangay risk profiles (owner, 11 Dec 2026, Approach A): one row per barangay for the Risk profiles overview and the
 * barangay page. Read-only and built from what is already recorded: the preparedness assessment and its five planning
 * checks, registry counts (Residents › Resident registry access only) and incidents in the last 12 months (Incident
 * reports or Command & response access only). A part the person may not see is null, never zero.
 *
 * Readiness is the number of Complete planning checks of the five, counted only for a validated assessment whose review
 * date has not passed. No calculated hazard score; population, incidents and capacity never enter it.
 */
const item = 'Barangay preparedness';
const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
const n = z.number().int();

const People = z
  .object({
    people: n,
    households: n,
    families: n,
    children: n.meta({ description: 'Aged 0 to 17' }),
    seniors: n.meta({ description: 'Sector mark or aged 60 and over, as the Population Summary counts them' }),
    pwd: n,
    solo_parent: n,
    four_ps: n,
    farmer: n,
    fisherfolk: n,
    households_with: z.object({ senior: n, pwd: n, four_ps: n, solo_parent: n }),
  })
  .meta({ description: 'Living people in the registry; null without Residents › Resident registry, or outside your Residents barangays' });

const Row = z.object({
  barangay_id: z.string(),
  barangay: z.string(),
  group: Group,
  risk: Risk,
  freshness: z.enum(['current', 'stale', 'unknown']),
  validation: z.enum(['draft', 'pending', 'validated']),
  hazard: z.string(),
  assessed_on: z.string().nullable(),
  expires_on: z.string().nullable(),
  exposed_households: n.nullable(),
  capacity: n.nullable(),
  capacity_source: z.string(),
  assets: z.string(),
  gaps: z.string(),
  checks: z.array(z.object({ domain: Domain, owner: z.string(), status: z.enum(['unknown', 'open', 'complete']) })),
  readiness: z.object({
    counted: z.boolean().meta({ description: 'True only for a validated assessment within its review date' }),
    complete: n,
    open: n,
    unknown: n,
  }),
  people: People.nullable(),
  incidents_12mo: n.nullable().meta({ description: 'Incidents received in the last 365 days; null without incident access' }),
});
const Trend = z.object({ bucket: z.literal('month'), points: z.array(z.object({ start: z.string(), count: n })) });

type RowOut = z.infer<typeof Row>;
type PeopleOut = z.infer<typeof People>;

const canPeople = (p: Person) => canOpenTab(p, 'residents') && canOpenSub(p, 'residents', subSlug('Resident registry'));

function peopleOf(reg: Registry, barangay: string): PeopleOut {
  const people = reg.people.filter((p) => p.life === 'living' && p.barangay === barangay);
  const households = reg.households.filter((h) => h.barangay === barangay);
  const has = (s: string) => people.filter((p) => p.sectors.includes(s as never));
  const homes = (list: typeof people) => new Set(list.map((p) => p.household_id).filter(Boolean)).size;
  return {
    people: people.length,
    households: households.length,
    families: households.reduce((s, h) => s + h.families, 0),
    children: people.filter((p) => p.age !== null && p.age <= 17).length,
    seniors: has('senior').length,
    pwd: has('pwd').length,
    solo_parent: has('solo_parent').length,
    four_ps: has('four_ps').length,
    farmer: has('farmer').length,
    fisherfolk: has('fisherfolk').length,
    households_with: {
      senior: homes(has('senior')),
      pwd: homes(has('pwd')),
      four_ps: homes(has('four_ps')),
      solo_parent: homes(has('solo_parent')),
    },
  };
}

function rowOf(a: AssessmentRow, today: string, people: PeopleOut | null, incidents: number | null): RowOut {
  const group = assessmentGroup(a, today);
  const count = (s: string) => a.actions.filter((c) => c.status === s).length;
  return {
    barangay_id: a.barangay_id,
    barangay: a.barangay,
    group,
    risk: a.risk,
    freshness: freshness(a, today),
    validation: a.validation.state,
    hazard: a.hazard,
    assessed_on: a.assessed_on,
    expires_on: a.expires_on,
    exposed_households: a.exposed_households,
    capacity: a.capacity,
    capacity_source: a.capacity_source,
    assets: a.assets,
    gaps: a.gaps,
    checks: a.actions.map((c) => ({ domain: c.domain, owner: c.owner, status: c.status })),
    readiness: { counted: group === 'validated', complete: count('complete'), open: count('open'), unknown: count('unknown') },
    people,
    incidents_12mo: incidents,
  };
}

const minusDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

type Analytics = Awaited<ReturnType<typeof incidentAnalytics>>;
/** The incident analytics as the person may read them, or null (no access, or neither store available). */
async function incidents(req: FastifyRequest, q: { from: string; to: string; barangay_id?: string }): Promise<Analytics | null> {
  try {
    const r = await incidentAnalytics(req, q);
    return r.command.data === null && r.legacy.data === null ? null : r;
  } catch (e) {
    if (e instanceof AppError && e.statusCode === 403) return null;
    throw e;
  }
}
const stats = <T>(d: T | { excluded_by_filter: true } | null): T | null =>
  d && !('excluded_by_filter' in (d as object)) ? (d as T) : null;

export const riskProfileRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock } = app.deps;
  app.get(
    '/staff/barangay-risk-profiles',
    {
      preHandler: staffGuard(guard),
      schema: {
        tags: ['sakuna'],
        operationId: 'listBarangayRiskProfiles',
        summary: 'Risk profile per barangay you cover: recorded category, readiness checks, registry counts and recent incidents',
        description:
          'Read-only, under Sakuna › Barangay preparedness View. Readiness counts Complete planning checks of five for a validated, current assessment only; no calculated hazard score. `people` needs Residents › Resident registry and `incidents_12mo` Incident reports or Command & response: without them they are null. With `barangay_id`, one barangay, `trend` (incidents by calendar month) and `detail` (past disasters, incident pins, centers, response teams and contacts, each null without its own access).',
        security: [{ bearerAuth: [] }],
        querystring: z.object({ barangay_id: z.uuid().optional() }),
        response: {
          200: z.object({
            as_of: z.string(),
            access: z.object({ people: z.boolean(), incidents: z.boolean() }),
            items: z.array(Row),
            trend: Trend.nullable(),
            detail: Detail.nullable().meta({ description: 'With barangay_id only: the lower row of the barangay page' }),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const { person } = await requireStaff(req);
      const today = manilaDate(clock.now());
      const one = req.query.barangay_id;
      const { assessments, reg, more, place } = await store.run(async (tx) => {
        let barangays = await tx.repo(C.barangays).find({ in: scopeIn(person, 'sakuna', { barangay: 'name' }) });
        if (one) {
          const b = await tx.repo(C.barangays).get(one);
          if (!b) throw new AppError(404, 'NOT_FOUND', 'No such registered barangay');
          assertInScope(person, 'sakuna', b.name);
          barangays = [b];
        }
        const assessments: AssessmentRow[] = [];
        for (const b of barangays) assessments.push(await ensureAssessment(tx, b));
        const reg = canPeople(person) ? await loadRegistry(tx, person, today, one ? barangays[0]!.name : undefined) : null;
        const more = one ? await riskDetail(req, tx, barangays[0]!) : null;
        return { assessments, reg, more, place: one ? barangays[0]! : null };
      });
      const visible = visibleBarangays(person, tabByKey('residents'));
      const year = await incidents(req, { from: minusDays(today, 364), to: today, ...(one ? { barangay_id: one } : {}) });
      const byName = new Map<string, number>();
      if (year) {
        for (const x of stats(year.command.data)?.by_barangay ?? []) byName.set(x.barangay, (byName.get(x.barangay) ?? 0) + x.count);
        for (const x of stats(year.legacy.data)?.by_barangay ?? []) byName.set(x.barangay, (byName.get(x.barangay) ?? 0) + x.count);
      }
      let trend: z.infer<typeof Trend> | null = null;
      if (one && year) {
        // Above 731 days the analytics count by calendar month; the last 12 months are kept.
        const long = await incidents(req, { from: minusDays(today, 735), to: today, barangay_id: one });
        if (long) {
          const sum = new Map<string, number>();
          for (const t of [stats(long.command.data)?.trend, stats(long.legacy.data)?.trend])
            if (t?.bucket === 'month') for (const p of t.points) sum.set(p.start, (sum.get(p.start) ?? 0) + p.count);
          const points = [...sum.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .slice(-12)
            .map(([start, count]) => ({ start, count }));
          trend = { bucket: 'month', points };
        }
      }
      const items = assessments
        .map((a) =>
          rowOf(
            a,
            today,
            reg && (visible === null || visible.includes(a.barangay)) ? peopleOf(reg, a.barangay) : null,
            year ? (byName.get(a.barangay) ?? 0) : null,
          ),
        )
        .sort((a, b) => a.barangay.localeCompare(b.barangay));
      const detail =
        more && place ? { ...more, incidents: await incidentPins(req, place, { from: minusDays(today, 364), to: today }) } : null;
      return { as_of: today, access: { people: reg !== null, incidents: year !== null }, items, trend, detail };
    },
  );
};
