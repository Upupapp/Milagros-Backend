import { AppError } from '../../lib/errors.ts';
import { normaliseActions, TAB_ITEMS, TABS, tabByKey, itemsOf, type Person, type TabGrant } from './engine.ts';
import type { Scope } from './portal/types.ts';
import { withCurrentSubs } from './retired-subs.ts';

/**
 * Validates and normalises a grants tree sent by the Access editor, applying the portal's editing rules server-side:
 * - any action implies View; an item with no actions is dropped;
 * - on tabs granted per sub function (no item list), opening a sub function and View on it are the same tick;
 * - a tab opens with at least one sub function, so a tab left with none is dropped.
 * - a retired sub function (retired-subs.ts; an older portal tab may still send it) is stored as the page it merged into.
 * Unknown tabs, sub functions, items or actions → 400 INVALID_GRANT.
 */
export function normaliseGrantTree(tabs: Record<string, TabGrant>): Record<string, TabGrant> {
  const out: Record<string, TabGrant> = {};
  for (const [key, g] of Object.entries(withCurrentSubs(tabs))) {
    const tab = tabByKey(key);
    if (!tab) throw invalid(`Unknown tab "${key}"`, { tab: key });
    const slugs = new Set(tab.subs.map((s) => s.slug));
    const items = new Set(itemsOf(tab));
    const actions = new Set(tab.actions);
    const subs = new Set<string>();
    for (const s of g.subs) {
      if (!slugs.has(s)) throw invalid(`Unknown sub function "${s}" on ${tab.label}`, { tab: key, sub: s });
      subs.add(s);
    }
    const itemMap: Record<string, string[]> = {};
    for (const [item, acts] of Object.entries(g.items)) {
      if (!items.has(item)) throw invalid(`Unknown item "${item}" on ${tab.label}`, { tab: key, item });
      for (const a of acts) if (!actions.has(a)) throw invalid(`${tab.label} has no "${a}" action`, { tab: key, item, action: a });
      const norm = normaliseActions(acts);
      if (norm.length) itemMap[item] = tab.actions.filter((a) => norm.includes(a));
    }
    if (!TAB_ITEMS[key]) {
      for (const sub of tab.subs) {
        if (itemMap[sub.label]?.length) subs.add(sub.slug);
        else if (subs.has(sub.slug)) itemMap[sub.label] = ['View'];
      }
    }
    if (subs.size === 0) continue;
    out[key] = { subs: tab.subs.map((s) => s.slug).filter((s) => subs.has(s)), items: itemMap };
  }
  // Keep the portal's tab order.
  return Object.fromEntries(TABS.filter((t) => out[t.key]).map((t) => [t.key, out[t.key]!]));
}

function invalid(message: string, details: Record<string, unknown>) {
  return new AppError(400, 'INVALID_GRANT', message, details);
}

/** Flattens access into comparable atoms. */
function tabAtoms(tabs: Record<string, TabGrant>): Set<string> {
  const s = new Set<string>();
  for (const [k, g] of Object.entries(tabs)) {
    s.add(`tab:${k}`);
    for (const sub of g.subs) s.add(`sub:${k}:${sub}`);
    for (const [item, acts] of Object.entries(g.items)) for (const a of acts) s.add(`act:${k}:${item}:${a}`);
  }
  return s;
}

interface AccessDiff {
  added: string[];
  removed: string[];
}

/**
 * What a change gives and takes away. Giving needs Grant, taking needs Revoke (ACCESS_MODEL.md). Scope: going to
 * the whole LGU only gives; going from the whole LGU to chosen barangays only takes; between barangay lists, each
 * barangay added gives and each removed takes.
 */
export function accessDiff(
  before: { scope: Scope; tabs: Record<string, TabGrant> },
  after: { scope: Scope; tabs: Record<string, TabGrant> },
): AccessDiff {
  const a = tabAtoms(before.tabs);
  const b = tabAtoms(after.tabs);
  const added = [...b].filter((x) => !a.has(x));
  const removed = [...a].filter((x) => !b.has(x));
  const sb = before.scope;
  const sa = after.scope;
  if (sb === 'lgu' && sa !== 'lgu') removed.push('scope:lgu');
  else if (sb !== 'lgu' && sa === 'lgu') added.push('scope:lgu');
  else if (sb !== 'lgu' && sa !== 'lgu') {
    for (const x of sa) if (!sb.includes(x)) added.push(`scope:${x}`);
    for (const x of sb) if (!sa.includes(x)) removed.push(`scope:${x}`);
  }
  return { added, removed };
}

/**
 * The portal's applyRole: the role's title and access replace what the person had. A barangay role takes `barangays`
 * when given (barangay names, already checked), otherwise keeps the barangays they already had.
 */
export function applyRoleTo(
  p: Person,
  role: { key: string; title: string; scope: 'lgu' | 'barangay'; grant: Record<string, TabGrant> },
  barangays?: readonly string[],
): Person {
  return {
    ...p,
    role: role.title,
    roleKey: role.key,
    tabs: structuredClone(role.grant),
    scope: role.scope === 'lgu' ? 'lgu' : barangays ? [...barangays] : p.scope === 'lgu' ? [] : [...p.scope],
  };
}
