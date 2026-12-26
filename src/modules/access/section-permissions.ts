// Initialize historical role/sample grants before extending the catalog. Existing broad defaults must not
// automatically inherit access to newly introduced sensitive functionality. The portal's own nav.ts now lists Sakuna's 10
// sub functions and Household vulnerability, so roles.ts and people.ts build their defaults from ./portal/defaults.ts,
// which withholds those (P1-PRE-03); the registrations below add the backend-only ones and are no-ops for the rest.
import './portal/people.ts';
import './portal/roles.ts';
import { subSlug, tabByKey } from './portal/nav.ts';
import { RETIRED_SUBS } from './retired-subs.ts';

/** Add accepted section capabilities without rewriting the historical model or granting them to anyone. */
/**
 * Display names for permission actions whose stored name reads as developer wording (demo round). The stored name stays
 * the key in every grant; staff see the label (access catalogue `action_labels`, refusal messages).
 */
export const ACTION_LABELS: Readonly<Record<string, string>> = {
  'Edit review provenance': 'Edit review source',
  // Standards batch 3 (owner, 6 Dec 2026): American spelling in what staff see; the stored action names stay the keys.
  'Prepare centre readiness': 'Prepare center readiness',
  'Submit centre readiness': 'Submit center readiness',
  'Approve centre readiness': 'Approve center readiness',
  'Edit centre profiles': 'Edit center profiles',
  'Share centre profiles': 'Share center profiles',
  'View centre private': 'View center private',
  'View centre history': 'View center history',
  'Import centre profiles': 'Import center profiles',
  'Manage relief catalogue': 'Manage relief catalog',
};
export const actionLabel = (action: string) => ACTION_LABELS[action] ?? action;
/**
 * Display names for pages whose label is also the grant item name (Sakuna has no item list, so its page labels are its
 * items): the label stays the key, staff see this name.
 */
export const SUB_DISPLAY: Readonly<Record<string, string>> = {
  'synthetic-checkout': 'Sample checkout',
  'synthetic-arrival': 'Sample arrival',
  // Owner, 7 Dec 2026: Dokyu's Services catalogue and Requirements & forms are one page, shown as "Services" (the label,
  // and the slug made from it, stays the key in grants; the retired page reads as this one, retired-subs.ts).
  'services-catalogue': 'Services',
  'evacuation-centres': 'Evacuation centers',
  'centre-readiness': 'Center readiness',
  'centre-administrative-review': 'Center administrative review',
  'centre-configuration': 'Center configuration',
  'centre-profiles': 'Center profiles',
};
/** Standards batch 3: the ID is "Resident ID". The tab key (`digital-id`) and its label in the vendored nav stay as they are. */
export const TAB_DISPLAY: Readonly<Record<string, string>> = { 'digital-id': 'Resident ID' };
/** Display names for grant items whose stored name differs from what staff see (the stored name stays the key). */
export const ITEM_DISPLAY: Readonly<Record<string, string>> = { 'Milagros Resident ID': 'Resident ID' };
/** A tab as staff see it. */
export const tabLabel = (key: string) => TAB_DISPLAY[key] ?? tabByKey(key)?.label ?? key;
/** A grant item as staff see it: a Sakuna page item reads as its page's display name. */
export const itemLabel = (item: string) => ITEM_DISPLAY[item] ?? SUB_DISPLAY[subSlug(item)] ?? item;

export function registerSectionPermissions(): void {
  // Retired pages (retired-subs.ts) leave the live tab list, so the sidebar, the access catalogue and search never list
  // them, whether or not the vendored nav.ts still does. Their grants read as the page they merged into.
  for (const r of RETIRED_SUBS) {
    const subs = tabByKey(r.tab)?.subs;
    const at = subs?.findIndex((s) => s.slug === r.slug) ?? -1;
    if (subs && at >= 0) subs.splice(at, 1);
  }
  const readinessTab = tabByKey('sakuna')!;
  if (!readinessTab.subs.some((s) => s.slug === 'centre-readiness'))
    readinessTab.subs.push({ label: 'Centre readiness', slug: 'centre-readiness' });
  for (const a of [
    'View readiness private',
    'Prepare centre readiness',
    'Submit centre readiness',
    'Approve centre readiness',
    'View readiness history',
  ])
    if (!readinessTab.actions.includes(a)) readinessTab.actions.push(a);
  const arrivalTab = tabByKey('sakuna')!;
  if (!arrivalTab.subs.some((s) => s.slug === 'synthetic-checkout'))
    arrivalTab.subs.push({ label: 'Synthetic checkout', slug: 'synthetic-checkout' });
  for (const a of [
    'View checkout private',
    'Prepare checkout',
    'Observe checkout',
    'Execute checkout',
    'Recover checkout outcomes',
    'Close checkout commands',
  ])
    if (!arrivalTab.actions.includes(a)) arrivalTab.actions.push(a);
  if (!arrivalTab.subs.some((s) => s.slug === 'synthetic-arrival'))
    arrivalTab.subs.push({ label: 'Synthetic arrival', slug: 'synthetic-arrival' });
  for (const a of [
    'View arrival private',
    'Prepare arrival',
    'Confirm arrival',
    'Execute arrival',
    'Recover arrival outcomes',
    'Close arrival commands',
  ])
    if (!arrivalTab.actions.includes(a)) arrivalTab.actions.push(a);
  const residents = tabByKey('residents')!;
  if (!residents.subs.some((s) => s.slug === 'household-vulnerability')) {
    residents.subs.push({ label: 'Household vulnerability', slug: 'household-vulnerability' });
  }
  // Sakuna step 7 (Kim, 20 Nov 2026): barangay updates (births, deaths, moves). The portal's nav.ts lists them since this
  // step, so these are no-ops there; the defaults withhold the page from the broad roles (defaults.ts), and the role
  // lines in roles.ts give it to the barangay hall, the Civil Registrar and the MPDC (role-rulings.ts).
  if (!residents.subs.some((s) => s.slug === 'barangay-updates'))
    residents.subs.push({ label: 'Barangay updates', slug: 'barangay-updates' });
  for (const a of ['Submit barangay updates', 'Approve births and deaths', 'Approve moves'])
    if (!residents.actions.includes(a)) residents.actions.push(a);
  // Historical imports (Kim, 20 Nov 2026): importing existing records from a file. Given to no role here (the Super Admin
  // has every action); who else gets them is set under Access control, or by the portal's role lines.
  if (!residents.actions.includes('Import residents')) residents.actions.push('Import residents');
  const tulong = tabByKey('tulong')!;
  if (!tulong.actions.includes('Import past records')) tulong.actions.push('Import past records');
  const sakuna = tabByKey('sakuna')!;
  if (!sakuna.subs.some((s) => s.slug === 'evacuation-planning'))
    sakuna.subs.push({ label: 'Evacuation planning', slug: 'evacuation-planning' });
  for (const a of ['View planning private', 'Compare evacuation plans']) if (!sakuna.actions.includes(a)) sakuna.actions.push(a);
  if (!sakuna.subs.some((s) => s.slug === 'centre-administrative-review'))
    sakuna.subs.push({ label: 'Centre administrative review', slug: 'centre-administrative-review' });
  for (const a of [
    'View review private',
    'View review history',
    'Edit review provenance',
    'Prepare administrative review',
    'Submit administrative review',
    'Decide administrative review',
    'Revoke administrative review',
  ])
    if (!sakuna.actions.includes(a)) sakuna.actions.push(a);
  if (!sakuna.subs.some((s) => s.slug === 'centre-configuration'))
    sakuna.subs.push({ label: 'Centre configuration', slug: 'centre-configuration' });
  for (const action of [
    'Edit configuration inventory',
    'Record configuration evidence',
    'View private configuration evidence',
    'Edit configuration policy',
    'Submit configuration proposal',
    'View configuration history',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  if (!sakuna.subs.some((s) => s.slug === 'centre-profiles')) sakuna.subs.push({ label: 'Centre profiles', slug: 'centre-profiles' });
  for (const action of [
    'Edit centre profiles',
    'Share centre profiles',
    'View centre private',
    'View centre history',
    'Import centre profiles',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  if (!sakuna.subs.some((s) => s.slug === 'coordination-directory'))
    sakuna.subs.push({ label: 'Coordination directory', slug: 'coordination-directory' });
  for (const action of [
    'Edit coordination contacts',
    'Verify coordination contacts',
    'Publish coordination contacts',
    'Revoke coordination contacts',
    'Report contact availability',
    'View coordination private',
    'View coordination audit',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  if (!sakuna.subs.some((s) => s.slug === 'relief-and-logistics'))
    sakuna.subs.push({ label: 'Relief & logistics', slug: 'relief-and-logistics' });
  for (const action of [
    'Manage relief catalogue',
    'Declare opening stock',
    'Receive stock',
    'Adjust stock',
    'Request relief',
    'Approve relief',
    // Relief plan 4.6 (owner's decision D6, 18 Dec 2026): the second person who approves a make-up pack.
    'Approve make-up packs',
    'Release relief',
    'Distribute relief',
    'Receive relief',
    'View relief notes',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  if (!sakuna.subs.some((s) => s.slug === 'evacuee-monitoring'))
    sakuna.subs.push({ label: 'Evacuee monitoring', slug: 'evacuee-monitoring' });
  for (const action of ['Register evacuees', 'Manage evacuation', 'Receive evacuation', 'Record evacuee assistance', 'View evacuee needs'])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  if (!sakuna.subs.some((s) => s.slug === 'barangay-preparedness')) {
    sakuna.subs.push({ label: 'Barangay preparedness', slug: 'barangay-preparedness' });
  }
  if (!sakuna.actions.includes('Edit')) sakuna.actions.push('Edit');
  if (!sakuna.subs.some((s) => s.slug === 'damage-and-needs')) sakuna.subs.push({ label: 'Damage & needs', slug: 'damage-and-needs' });
  for (const action of ['Edit assessment', 'Submit assessment', 'Validate assessment', 'Consolidate assessments']) {
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  }
  if (!sakuna.subs.some((s) => s.slug === 'reports-and-executive'))
    sakuna.subs.push({ label: 'Reports & executive', slug: 'reports-and-executive' });
  // Sakuna step 2 (Kim, 19 Nov 2026): start, change or close a disaster. Given to no role by default; the Super Admin grants it.
  for (const action of ['Generate reports', 'Export reports', 'Edit improvements', 'Close improvements', 'Manage disasters'])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  // S15 (26 Dec 2026): the dead, injured and missing people of a disaster (disasters/casualties.ts).
  for (const action of [
    'Record casualties',
    'Check dead and injured',
    'Certify missing people',
    'Approve casualty list',
    'View casualty names',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  // Sakuna history imports (Kim, 20 Nov 2026; restructure step 8): past disasters, incident reports and evacuee lists from a
  // file, on Reports & executive. Given to no role here (the Super Admin has every action); Access control grants it.
  if (!sakuna.actions.includes('Import records')) sakuna.actions.push('Import records');
  if (!sakuna.subs.some((s) => s.slug === 'command-and-response'))
    sakuna.subs.push({ label: 'Command & response', slug: 'command-and-response' });
  for (const action of ['Edit', 'Verify', 'Dispatch', 'Respond', 'Close'])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
  for (const action of [
    'Edit advisory',
    'Review advisory',
    'Approve advisory',
    'Send advisory',
    'Manage advisory targeting',
    'Record outreach',
    'Manage advisory followup',
  ])
    if (!sakuna.actions.includes(action)) sakuna.actions.push(action);
}
