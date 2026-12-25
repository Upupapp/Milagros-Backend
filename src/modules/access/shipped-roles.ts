/**
 * Backend-only (NOT vendored). The built-in roles as this version of the server brings them (portal/roles.ts), in the shape
 * they are stored: what the reference seed writes, and what a role that staff changed can go back to (POST …/reset).
 */
import type { RoleRow } from '../../data/collections.ts';
import { ROLES } from './portal/roles.ts';
import { withCurrentSubs } from './retired-subs.ts';

type ShippedRole = Pick<RoleRow, 'title' | 'office' | 'group' | 'level' | 'basis' | 'listed' | 'scope' | 'note' | 'grant'>;

const stored = (r: (typeof ROLES)[number]): ShippedRole => ({
  title: r.title,
  office: r.office,
  group: r.group,
  level: r.level,
  basis: r.basis,
  listed: r.listed,
  scope: r.scope,
  note: r.note ?? null,
  // A retired sub function the vendored list may still name is stored as the page it merged into (retired-subs.ts).
  grant: withCurrentSubs(structuredClone(r.grant)),
});

export const shippedRoles = () => ROLES.map((r) => ({ key: r.key, ...stored(r) }));

/** Null for a key that is no built-in role (any more). */
export function shippedRole(key: string): ShippedRole | null {
  const role = ROLES.find((r) => r.key === key);
  return role ? stored(role) : null;
}
