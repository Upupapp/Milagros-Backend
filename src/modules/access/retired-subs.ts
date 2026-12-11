/**
 * Backend-only (NOT vendored). Sub functions the Admin Portal retired by merging them into another page. A grant that
 * still names a retired one (stored rows, edited roles, an older portal tab sending it) reads as the page it merged into,
 * so a person who had either keeps the page, and nothing writes the retired name again:
 * - reads: `loadPerson` (GET /staff/me and every access check), the role list, `canOpenSub`;
 * - writes: `normaliseGrantTree` (PUT /staff/users/{id}/grants, role create and edit, apply-role) accepts the retired
 *   slug or label and stores the new one;
 * - catalogue: `registerSectionPermissions` drops a retired page from the live tab list, so the sidebar, the access
 *   catalogue and search never list it, whether or not the vendored nav.ts still does;
 * - stored data: the seeds map the vendored roles and samples, and `normaliseRetiredSubs` rewrites stored grants once
 *   at boot (idempotent).
 * The list names its pages itself, so it works the same before and after the vendored nav.ts drops the retired page.
 */
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { DataStore } from '../../ports/repository.ts';
import type { TabGrant } from './portal/types.ts';

interface RetiredSub {
  tab: string;
  /** The retired page, as the portal's nav.ts named it (its label is also its grant item on tabs without items). */
  label: string;
  slug: string;
  /** The page it merged into. */
  into: { label: string; slug: string };
  /** The owner's decision, as recorded. */
  decided: string;
}

export const RETIRED_SUBS: readonly RetiredSub[] = [
  {
    tab: 'dokyu',
    label: 'Requirements & forms',
    slug: 'requirements-and-forms',
    into: { label: 'Services catalogue', slug: 'services-catalogue' },
    decided: 'Owner, 7 Dec 2026: Dokyu Services catalogue and Requirements & forms are one page, Services.',
  },
];

const retired = (tab: string, sub: string) => RETIRED_SUBS.find((r) => r.tab === tab && (r.slug === sub || r.label === sub));

/** The sub function a slug (or the retired page's label) names now. */
export function currentSubSlug(tab: string, sub: string): string {
  return retired(tab, sub)?.into.slug ?? sub;
}

/** A tab's sub function slugs with retired ones read as the page they merged into, in their order, without duplicates. */
export function currentSubs(tab: string, subs: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of subs) {
    const now = currentSubSlug(tab, s);
    if (!out.includes(now)) out.push(now);
  }
  return out;
}

/**
 * A grant tree with retired sub functions read as the pages they merged into, without duplicates. An item keyed by a
 * retired page's label (tabs without an item list) joins the new page's item, actions merged. Returns the input itself
 * when nothing in it is retired.
 */
export function withCurrentSubs<T extends Record<string, TabGrant>>(tabs: T): T {
  if (!Object.entries(tabs).some(([tab, g]) => namesRetired(tab, g))) return tabs;
  const out: Record<string, TabGrant> = {};
  for (const [tab, g] of Object.entries(tabs)) {
    if (!namesRetired(tab, g)) {
      out[tab] = g;
      continue;
    }
    const retiredItem = (item: string) => RETIRED_SUBS.find((x) => x.tab === tab && x.label === item);
    const items: Record<string, string[]> = Object.fromEntries(Object.entries(g.items).filter(([item]) => !retiredItem(item)));
    for (const [item, actions] of Object.entries(g.items)) {
      const key = retiredItem(item)?.into.label;
      if (key) items[key] = [...(items[key] ?? []), ...actions.filter((a) => !items[key]?.includes(a))];
    }
    out[tab] = { subs: currentSubs(tab, g.subs), items };
  }
  return out as T;
}

function namesRetired(tab: string, g: TabGrant): boolean {
  return RETIRED_SUBS.some((r) => r.tab === tab && (g.subs.includes(r.slug) || g.subs.includes(r.label) || r.label in g.items));
}

/**
 * Once at boot, after the reference seed: stored staff grants and roles that still name a retired sub function are
 * rewritten as the page it merged into (what every read already shows, so nobody's access changes). A staff grant row is
 * written fresh, as the sample sync does (seed/demo.ts), so an untouched sample still reads as untouched. Idempotent: a
 * later boot finds nothing. One system audit row when anything changed. Returns the roles and people rewritten.
 */
export async function normaliseRetiredSubs(store: DataStore): Promise<{ roles: string[]; staff: string[] }> {
  return store.run(async (tx) => {
    const roles: string[] = [];
    const staff: string[] = [];
    for (const role of await tx.repo(C.roles).all()) {
      const grant = withCurrentSubs(role.grant);
      if (grant === role.grant) continue;
      await tx.repo(C.roles).update(role.id, { grant });
      roles.push(role.key);
    }
    const grants = tx.repo(C.staffGrants);
    for (const tab of new Set(RETIRED_SUBS.map((r) => r.tab))) {
      for (const row of await grants.all({ tab })) {
        const next = withCurrentSubs({ [tab]: { subs: row.subs, items: row.items } })[tab]!;
        if (isDeepStrictEqual(next, { subs: row.subs, items: row.items })) continue;
        await grants.delete(row.id);
        await grants.insert({ staff_id: row.staff_id, tab, subs: [...next.subs], items: structuredClone(next.items) });
        const profile = await tx.repo(C.staffProfiles).get(row.staff_id);
        staff.push(profile?.person_id ?? row.staff_id);
      }
    }
    if (roles.length || staff.length)
      await tx.repo(C.auditLog).insert({
        actor_user_id: null,
        actor_person_id: null,
        actor_name: 'system',
        viewing_as_person_id: null,
        viewing_as_name: null,
        action: 'access.retired_subs.normalise',
        entity: 'staff_user',
        entity_id: null,
        before: null,
        after: { retired: RETIRED_SUBS.map((r) => ({ tab: r.tab, from: r.slug, to: r.into.slug })), roles, staff },
        request_id: null,
        ip: null,
      });
    return { roles, staff };
  });
}
