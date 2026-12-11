/**
 * Backend-only (NOT vendored). What the vendored role list (roles.ts) and sample staff (people.ts) import instead of
 * nav.ts; that import line is their only behavioural vendoring edit, and test/unit/portal-parity.test.ts maps it back
 * before comparing with the portal.
 *
 * Everything here is nav.ts as is, except TABS, which leaves out WITHHELD_FROM_DEFAULTS. Only the broad defaults walk
 * TABS: `everyTab` in roles.ts (the Mayor, the Municipal Administrator and the View-only auditor) and the sample
 * `viewer` in people.ts. Every explicit role line and sample grant looks its tab up with `tabByKey`, which is the
 * portal's own, so withholding can never take anything from an office role.
 * test/unit/access-defaults.test.ts pins the list and checks that the grants differ from the portal's only there.
 *
 * Why: the portal's nav.ts lists Sakuna's 10 sub functions and Residents › Household vulnerability, so its broad
 * defaults would give View on Command & response, Relief & logistics and the other disaster-response functions. The
 * backend has never given those to any built-in role or sample person (src/modules/access/section-permissions.ts
 * registered them "without granting them to anyone"), and who gets them is an owner and LGU decision: roadmap
 * P1-PRE-03, blocked on Q-01, Q-02, Q-03 and Q-15; the portal's own PENDING.md item 13 and docs/ROLES.md record the
 * same open question. Until it is decided, the broad defaults leave them out. The Super Admin still has them, and anyone
 * can be given them under Access control › Permissions. To apply a decision, shorten this list (and the pinned copy in
 * the test); explicit role lines change in the portal's roles.ts and are re-vendored.
 */
import { TABS as PORTAL_TABS, TAB_ITEMS, roleDefaultItems, subSlug, tabByKey, type Tab } from './nav.ts';

export { TAB_ITEMS, roleDefaultItems, subSlug, tabByKey, type Tab };

/** Tab key → sub function labels the broad defaults leave out (see above). */
export const WITHHELD_FROM_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  // Sakuna step 7 (Kim, 20 Nov 2026): Barangay updates (births, deaths, moves; death certificates among the proof) go to
  // the roles the decision names (the barangay hall, the Civil Registrar, the MPDC) by explicit role lines, not to the broad defaults.
  residents: ['Household vulnerability', 'Barangay updates'],
  sakuna: [
    'Barangay preparedness',
    'Command & response',
    'Evacuee monitoring',
    'Relief & logistics',
    'Damage & needs',
    'Reports & executive',
  ],
};

/** The portal's tabs, in its order, without the withheld sub functions (a copy: the live nav.ts tabs are untouched). */
export const TABS: Tab[] = PORTAL_TABS.map((t) => {
  const withheld = WITHHELD_FROM_DEFAULTS[t.key];
  return withheld ? { ...t, actions: [...t.actions], subs: t.subs.filter((s) => !withheld.includes(s.label)) } : t;
});
