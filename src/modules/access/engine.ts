/**
 * The Admin Portal access rules (core/access.ts, docs/ACCESS_MODEL.md), enforced on the server.
 * Pure functions over the portal's Person shape so the portal's own spec cases port 1:1.
 */
import { TAB_ITEMS, TABS, tabByKey, type Tab } from './portal/nav.ts';
import { itemsOf } from './portal/people.ts';
import type { Person, TabGrant } from './portal/types.ts';
import { currentSubSlug } from './retired-subs.ts';

export { itemsOf, tabByKey, TABS, TAB_ITEMS };
export type { Person, TabGrant };

/** Any action also gives View; removing View removes everything. */
export function toggleAction(current: string[], action: string): string[] {
  const has = current.includes(action);
  if (has) return action === 'View' ? [] : current.filter((a) => a !== action);
  return Array.from(new Set([...current, action, 'View']));
}

/** Normalises an action list: any action implies View; no View means nothing. */
export function normaliseActions(actions: string[]): string[] {
  const set = new Set(actions);
  if (set.size > 0) set.add('View');
  return [...set];
}

export function canOpenTab(p: Person, tabKey: string): boolean {
  return p.superAdmin || tabKey in p.tabs;
}

export function canOpenSub(p: Person, tabKey: string, slug: string): boolean {
  if (p.superAdmin) return true;
  // A retired sub function (retired-subs.ts) asks for the page it merged into.
  return p.tabs[tabKey]?.subs.includes(currentSubSlug(tabKey, slug)) ?? false;
}

export function can(p: Person, tabKey: string, item: string, action: string): boolean {
  if (p.superAdmin) return true;
  return p.tabs[tabKey]?.items[item]?.includes(action) ?? false;
}

/** True if the person holds `action` on at least one item of the tab. */
export function canAny(p: Person, tabKey: string, action: string): boolean {
  if (p.superAdmin) return true;
  return Object.values(p.tabs[tabKey]?.items ?? {}).some((acts) => acts.includes(action));
}

/** Barangays whose data the person may see; `null` means all 27. */
export function visibleBarangays(p: Person, tab?: Tab): string[] | null {
  if (p.superAdmin || p.scope === 'lgu') return null;
  if (tab?.lguOnly) return null;
  return p.scope;
}

/** Tabs whose lists are also narrowed to the items a person can View (Dokyu, Tulong, Digital ID). */
const ITEM_SCOPED_TABS = new Set(Object.keys(TAB_ITEMS));

/** Items of a tab the person can View; `null` means all (super admin, or a tab without items). */
export function visibleItems(p: Person, tabKey: string): string[] | null {
  if (p.superAdmin || !ITEM_SCOPED_TABS.has(tabKey)) return null;
  return Object.entries(p.tabs[tabKey]?.items ?? {})
    .filter(([, acts]) => acts.includes('View'))
    .map(([item]) => item);
}

export function inScope(p: Person, tabKey: string, barangay: string | null | undefined): boolean {
  const visible = visibleBarangays(p, tabByKey(tabKey));
  return visible === null || (!!barangay && visible.includes(barangay));
}

/** The tabs (and their sub functions) the person sees: the server-side sidebar. */
export function sidebar(p: Person) {
  return TABS.filter((t) => canOpenTab(p, t.key)).map((t) => ({
    key: t.key,
    label: t.label,
    cluster: t.cluster,
    lgu_only: t.lguOnly,
    actions: t.actions,
    subs: t.subs.filter((s) => canOpenSub(p, t.key, s.slug)),
    visible_barangays: visibleBarangays(p, t),
  }));
}
