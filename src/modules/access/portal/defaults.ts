/**
 * Backend-only (NOT vendored). The tab list the vendored role list (roles.ts) and sample staff (people.ts) build their
 * default grants from: the portal's TABS (nav.ts) with WITHHELD_FROM_DEFAULTS taken out. roles.ts and people.ts import
 * from here instead of from nav.ts; that import line is their only behavioural vendoring edit, and
 * test/unit/portal-parity.test.ts maps it back before comparing with the portal.
 *
 * Why: the portal's nav.ts lists Sakuna's 10 sub functions and Residents › Household vulnerability, so its broad
 * defaults (the Mayor's, the Municipal Administrator's and the View-only auditor's `everyTab`, and the sample `viewer`)
 * would give View on Command & response, Relief & logistics and the other disaster-response functions. The backend has
 * never given those to any built-in role or sample person (src/modules/access/section-permissions.ts registered them
 * "without granting them to anyone"), and who gets them is an owner and LGU decision: roadmap P1-PRE-03, blocked on
 * Q-01, Q-02, Q-03 and Q-15; the portal's own PENDING.md item 13 and docs/ROLES.md record the same open question.
 * Until it is decided, they stay out of every default grant here. The Super Admin still has them, and anyone can be
 * given them under Access control › Permissions. To apply a decision, shorten this list; explicit role
 * lines change in the portal's roles.ts and are re-vendored.
 */
import { TABS as PORTAL_TABS, TAB_ITEMS, roleDefaultItems, type Tab } from './nav.ts';

export { TAB_ITEMS, roleDefaultItems, type Tab };

/** Tab key → sub function labels no default grant includes (see above). */
export const WITHHELD_FROM_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  residents: ['Household vulnerability'],
  sakuna: ['Barangay preparedness', 'Command & response', 'Evacuee monitoring', 'Relief & logistics', 'Damage & needs', 'Reports & executive'],
};

/** The portal's tabs, in its order, without the withheld sub functions (a copy: the live nav.ts tabs are untouched). */
export const TABS: Tab[] = PORTAL_TABS.map((t) => {
  const withheld = WITHHELD_FROM_DEFAULTS[t.key];
  return withheld ? { ...t, actions: [...t.actions], subs: t.subs.filter((s) => !withheld.includes(s.label)) } : t;
});

export const tabByKey = (key: string) => TABS.find((t) => t.key === key);
