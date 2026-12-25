/**
 * Backend-only (NOT vendored). What access can be given on beyond the portal's own list (portal/nav.ts TAB_ITEMS): the
 * programs and documents the LGU made itself. Such a service is granted under the name it was made with (`ServiceRow.item`,
 * which never changes) and shown under the name it has now. They are read from the store each time, so one published a
 * moment ago counts at once, on every server process.
 */
import { C, type ServiceRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { TAB_ITEMS } from './engine.ts';
import type { MoreItems } from './grants.ts';

const listed = (tab: string, item: string) => (TAB_ITEMS[tab] ?? []).some((g) => g.items.includes(item));
/** A draft is its author's alone, so nobody can be given it yet. A paused or archived one still has requests to work on. */
const made = (s: ServiceRow) => s.published_version !== null && !listed(s.kind, s.item);

/** The names access is given under, per tab: what a grant may hold besides the portal's own list. */
export async function madeItems(tx: RepositoryFactory): Promise<MoreItems> {
  const out: Record<string, string[]> = {};
  for (const s of await tx.repo(C.services).all()) if (made(s)) (out[s.kind] ??= []).push(s.item);
  return out;
}

export interface MadeService {
  tab: string;
  /** What the grant is stored under. */
  item: string;
  /** Its name and group as residents see them now. */
  name: string;
  group: string;
  archived: boolean;
}

/** The same services with their present name and group, by name: for the list of ticks. */
export async function madeServices(tx: RepositoryFactory): Promise<MadeService[]> {
  const rows = (await tx.repo(C.services).all()).filter(made);
  if (!rows.length) return [];
  const versions = await tx.repo(C.serviceVersions).find({ in: { service_key: rows.map((s) => s.key) } });
  const live = (s: ServiceRow): Record<string, unknown> =>
    versions.find((v) => v.service_key === s.key && v.number === s.published_version)?.definition ?? {};
  const text = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  return rows
    .map((s) => ({
      tab: s.kind,
      item: s.item,
      name: text(live(s)['name'], s.item),
      group: text(live(s)['group'], 'Other'),
      archived: s.status === 'Archived',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A deleted service: nobody and no role keeps access to it, so a later service of the same name starts with nobody on it.
 * One of the portal's own list stays as it is: the next start adds that service again. Returns who had it.
 */
export async function dropMadeItem(tx: RepositoryFactory, tab: string, item: string): Promise<{ people: string[]; roles: string[] }> {
  const people: string[] = [],
    roles: string[] = [];
  if (listed(tab, item)) return { people, roles };
  const without = (items: Record<string, string[]>) => Object.fromEntries(Object.entries(items).filter(([i]) => i !== item));
  for (const g of await tx.repo(C.staffGrants).all({ tab })) {
    if (!Object.hasOwn(g.items, item)) continue;
    await tx.repo(C.staffGrants).update(g.id, { items: without(g.items) });
    // Their access changed: a form somebody has open on them is told so when it saves.
    people.push((await tx.repo(C.staffProfiles).update(g.staff_id, {})).person_id);
  }
  for (const r of await tx.repo(C.roles).all()) {
    const g = r.grant[tab];
    if (!g || !Object.hasOwn(g.items, item)) continue;
    await tx.repo(C.roles).update(r.id, { grant: { ...r.grant, [tab]: { subs: g.subs, items: without(g.items) } } });
    roles.push(r.key);
  }
  return { people, roles };
}
