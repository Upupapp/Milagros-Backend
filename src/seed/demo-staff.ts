import type { Person } from '../modules/access/portal/types.ts';
import { PEOPLE } from '../modules/access/portal/people.ts';
import { roleByKey } from '../modules/access/portal/roles.ts';
import { withCurrentSubs } from '../modules/access/retired-subs.ts';

/** A synthetic demo staff member with exactly a vendored role's default access (role-named, no real people). */
function fromRole(id: string, name: string, roleKey: string, scope: Person['scope']): Person {
  const role = roleByKey(roleKey);
  if (!role) throw new Error(`demo staff ${id}: no role "${roleKey}" in core/roles.ts`);
  return { id, name, role: role.title, roleKey, superAdmin: false, scope, tabs: structuredClone(role.grant) };
}

/**
 * v1.1.6: server-side demo staff beyond the portal's PEOPLE (people.ts is vendored verbatim, so it cannot grow here).
 * Counter payments are a cashier function now (payments/cashier.ts), and PEOPLE has no Treasurer, so the demo gets one
 * municipal Treasurer and one Barangay Treasurer for Tawad.
 */
export const SERVER_DEMO_STAFF: Person[] = [
  fromRole('treasurer1', 'Municipal Treasurer 1', 'treasurer', 'lgu'),
  fromRole('tawadtreas', 'Brgy. Tawad Treasurer', 'barangay-treasurer', ['Tawad']),
  // BE-12 (owner, 17 Nov 2026): the two Dokyu documents are worked by the Civil Registrar and the MSWDO. PEOPLE has the
  // MSWDO Head since portal 7799c6d (FE-19) but no Civil Registrar, so the demo gets one Civil Registrar staff member.
  fromRole('mcr1', 'Civil Registrar Staff 1', 'civil-registrar-staff', 'lgu'),
  // Kim, 25 Dec 2026: the Municipal Civil Registrar approves the two documents, not the MSWDO, so the demo gets the head too.
  fromRole('mcr-head', 'Municipal Civil Registrar 1', 'civil-registrar', 'lgu'),
  // BE-13 (QA-03): the Information office's head and staff, whom QA had to create by hand. PEOPLE's `editor1` is a
  // hand-made sample, not either role.
  fromRole('mio1', 'Municipal Information Officer 1', 'information', 'lgu'),
  fromRole('miostaff1', 'Content Editor 2', 'information-staff', 'lgu'),
  // Sakuna step 7 (Kim, 20 Nov 2026): moves into and out of a barangay are approved by the MPDC head. PEOPLE has no MPDC,
  // so the demo gets one Municipal Planning and Development Coordinator.
  fromRole('mpdc1', 'Planning Officer 1', 'mpdc', 'lgu'),
];

/**
 * Every demo staff member: the portal's sample people, then the server-side additions. A retired sub function the
 * vendored lists may still name reads as the page it merged into (retired-subs.ts), so the seed, the sample sync and the
 * sample reset never store it.
 */
export const DEMO_STAFF: Person[] = [...PEOPLE, ...SERVER_DEMO_STAFF].map((p) => ({ ...p, tabs: withCurrentSubs(p.tabs) }));
