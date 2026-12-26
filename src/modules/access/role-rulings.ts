/**
 * Backend-only (NOT vendored). Owner rulings that change a built-in role people may already hold. The role itself changes
 * in the Admin Portal's roles.ts and is re-vendored (portal/roles.ts); the stored roles follow on the next boot
 * (seed/reference.ts). But giving a role copies its grant to the person (grants.ts applyRoleTo), so people who already
 * hold it keep the old access until the role is applied again. A ruling here names what changed, read from the vendored
 * role list (never written out by hand), and applyRoleRulings brings existing holders up to it once per environment.
 *
 * A ruling is an owner decision, recorded with its date. It is not a legal source: which office does what in this app is
 * the owner's and the LGU's call (portal docs/ROLES.md, "What does NOT come from a source").
 */
import { isDeepStrictEqual } from 'node:util';
import { C } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';
import { SERVER_ADVISORY_ACTIONS, roleByKey } from './portal/roles.ts';
import { TABS, subSlug, tabByKey } from './portal/nav.ts';
import type { RoleOffices, StaffProfileRow } from '../../data/collections.ts';
import { registerSectionPermissions } from './section-permissions.ts';
import { withCurrentSubs } from './retired-subs.ts';
import type { Person, TabGrant } from './portal/types.ts';

type Grant = Record<string, TabGrant>;
type OfficeKind = 'alert' | 'command' | 'evacuation' | 'damage' | 'directory' | 'report' | 'relief';

interface RoleRuling {
  /** Stable id; the setting `access_ruling_<id>` records that existing holders were brought up to it. */
  id: string;
  /** The day the owner decided (YYYY-MM-DD). */
  decided: string;
  /** The decision, as recorded. */
  decision: string;
  /** Role key → the part of its (vendored) grant the ruling added. */
  adds: Record<string, Grant>;
  /**
   * What the ruling gives every role, also the ones staff made, and every person who already holds some access. Someone with
   * no access at all is left without.
   */
  everyone?: Grant;
  /**
   * True when the items stay another office's: working them lets the role answer their chats with that office's quick
   * replies, but not edit that office's quick replies, office hours or automatic reply (request-chat/offices.ts).
   */
  officeToolsStay: boolean;
  /**
   * The role's own office (by `offices.key`), assigned once to the holders the ruling brings up, for the office-scoped
   * functions it names: `alert` = advisory offices (PUT /staff/alert-office-access), `command` = Command & response offices
   * (PUT /staff/command-office-access), `evacuation` = Evacuee monitoring offices (PUT /staff/evacuation-office-access; its
   * receiving centres are left as they are). Only ever the office the role belongs to; anything else stays the Super
   * Admin's deliberate step. Giving the role later assigns it too (admin.ts applyRole, assignRoleRulingOffices).
   * `damage` (owner, 21 Nov 2026) = damage assessment offices (PUT /staff/damage-office-access), and the one exception:
   * every office, because an assessment is filed under whichever office its author was assigned (or, for the Super
   * Admin, picked), and the MDRRMO head consolidates the municipality's assessments. Offices already assigned stay.
   * `directory` (owner, 21 Nov 2026) is not an office: it is the Coordination directory's object scope (PUT
   * /staff/coordination-access), given as the whole LGU (`wholeLguDirectory`), and only to someone with no directory
   * scope row at all, so a scope a Super Admin set (even an empty one) is never replaced.
   * `report` (owner, 15 Dec 2026) = Reports & executive offices (PUT /staff/report-office-access); `relief` = relief offices
   * (the relief scope's office_ids; its warehouses stay the Super Admin's assignment, so an existing row keeps them).
   */
  offices?: { key: string; kinds: ReadonlyArray<OfficeKind> };
  /**
   * True when the ruling adds actions to items the holder already works and nothing else (no new item or sub function):
   * an item someone does not hold, or was given only part of, is left as it is (BE-18).
   */
  heldItemsOnly?: boolean;
  /**
   * Role key → tab → items the ruling takes away, for a decision that reverses an earlier one (Kim, 25 Dec 2026). The role
   * and each holder lose those items with all their actions; their sub functions and every other item stay.
   */
  removes?: Record<string, Record<string, readonly string[]>>;
  /**
   * Built-in roles that are no longer shipped. A stored one nobody holds is marked as removed, as deleting it in the portal
   * does. One that somebody still holds stays, with their access, until a person gives them another role: a ruling never
   * leaves staff without the role they work with.
   */
  retires?: readonly string[];
}

/** The two Dokyu documents the owner kept (DOKYU-TWO-SERVICES.md), by their portal item; roles.ts called them MSWDO_CIVIL. */
export const CIVIL_DOCS_FOR_MSWDO = ['Live Birth copy', 'Death Certificate copy'] as const;
/** The Dokyu sub functions the MSWDO works them in: the request queue and pickup. */
const MSWDO_DOKYU_SUBS = ['Request queue', 'Release & pickup'];

/** The vendored role's grant narrowed to the given Dokyu items and sub functions. */
function dokyuPart(roleKey: string, items: readonly string[], subs: string[]): Grant {
  const g = roleByKey(roleKey)?.grant['dokyu'];
  if (!g) return {};
  const slugs = tabByKey('dokyu')!
    .subs.filter((s) => subs.includes(s.label))
    .map((s) => s.slug);
  return {
    dokyu: {
      subs: g.subs.filter((s) => slugs.includes(s)),
      items: Object.fromEntries(items.filter((i) => g.items[i]).map((i) => [i, [...g.items[i]!]])),
    },
  };
}

/**
 * Proposed 17 Nov 2026 (QA-04 H1/H3/H4/H5; portal FE-22 a446300), approved by the owner, 19 Nov 2026: the Sakuna sub functions the
 * MDRRMO roles gain, Command & response and those the backend registers (Coordination directory, Centre profiles, Centre
 * readiness), and the advisory actions (Edit/Review/Approve/Send advisory, targeting, outreach, follow-up).
 */
// The backend sub functions the proposal named, frozen: SERVER_SAKUNA_SUBS has since grown (owner, 15 Dec 2026), and that
// ruling's grant is ruling mdrrmo_full_sakuna's.
const MDRRMO_NEW_SUBS = ['Command & response', 'Coordination directory', 'Centre profiles', 'Centre readiness'];

/** The vendored MDRRMO role's Sakuna grant narrowed to what the proposal adds (the rest the role already had). */
function mdrrmoPart(roleKey: string): Grant {
  const g = roleByKey(roleKey)?.grant['sakuna'];
  if (!g) return {};
  const slugs = MDRRMO_NEW_SUBS.map(subSlug);
  const items: Record<string, string[]> = Object.fromEntries(MDRRMO_NEW_SUBS.filter((i) => g.items[i]).map((i) => [i, [...g.items[i]!]]));
  const advisory = (g.items['Advisories & alerts'] ?? []).filter((a) => SERVER_ADVISORY_ACTIONS.includes(a));
  if (advisory.length) items['Advisories & alerts'] = advisory;
  return { sakuna: { subs: g.subs.filter((s) => slugs.includes(s)), items } };
}

/**
 * The vendored role's items on a tab that hold `action`, each with that action only (BE-18). Used with `heldItemsOnly`, so
 * a holder gains the action on the items they already work and nothing more.
 */
function actionPart(roleKey: string, tab: string, action: string): Grant {
  const g = roleByKey(roleKey)?.grant[tab];
  if (!g) return {};
  const items = Object.fromEntries(
    Object.entries(g.items)
      .filter(([, a]) => a.includes(action))
      .map(([i]) => [i, [action]]),
  );
  return Object.keys(items).length ? { [tab]: { subs: [], items } } : {};
}
const combine = (...parts: Grant[]): Grant => Object.assign({}, ...parts);

/**
 * The vendored role's grant narrowed to one Sakuna sub function, with its actions (BE-22), or only those in `only`: the
 * actions a ruling added on its day, since the role has grown since (owner, 15 Dec 2026, ruling mdrrmo_full_sakuna).
 */
function sakunaSubPart(roleKey: string, sub: string, only?: readonly string[]): Grant {
  return subPart(roleKey, 'sakuna', sub, only);
}

/** The vendored role's grant narrowed to one sub function of a tab without items (Residents), with its actions (Sakuna step 7). */
function subPart(roleKey: string, tab: string, sub: string, only?: readonly string[]): Grant {
  const g = roleByKey(roleKey)?.grant[tab];
  if (!g?.items[sub]) return {};
  const actions = g.items[sub]!.filter((a) => !only || only.includes(a));
  return { [tab]: { subs: g.subs.filter((s) => s === subSlug(sub)), items: { [sub]: actions } } };
}

/** The vendored role's whole Sakuna grant (owner, 15 Dec 2026: the MDRRMO has all of Sakuna). */
function sakunaPart(roleKey: string): Grant {
  const g = roleByKey(roleKey)?.grant['sakuna'];
  return g ? { sakuna: structuredClone(g) } : {};
}

/** Owner, 21 Nov 2026: the Coordination directory scope an MDRRMO role holder gets, the whole LGU with no narrower boundary. */
const wholeLguDirectory = () => ({
  lgu: true,
  office_ids: [] as string[],
  barangay_ids: [] as string[],
  event_ids: [] as string[],
  centre_ids: [] as string[],
});

export const ROLE_RULINGS: readonly RoleRuling[] = [
  {
    id: 'mswdo_dokyu_civil_docs',
    decided: '2026-11-17',
    decision:
      'Owner, 17 Nov 2026: "Dokyu should only be for birth and death cert" and "it is also part of MSWDO". MSWDO staff process ' +
      'the Certificate of Live Birth (Certified Copy) and Death Certificate (Certified Copy) requests; the issuing office stays ' +
      "the Office of the Municipal Civil Registrar on the request, the catalog, the resident's screens, chat and notices. " +
      'Portal roles.ts (FE-19, 7799c6d): the MSWDO head gets View, Process, Approve and Release on them, its staff View, ' +
      'Process and Release, on the Request queue and Release & pickup. The Civil Registrar roles are unchanged.',
    adds: Object.fromEntries(['mswdo', 'mswdo-staff'].map((k) => [k, dokyuPart(k, CIVIL_DOCS_FOR_MSWDO, MSWDO_DOKYU_SUBS)])),
    officeToolsStay: true,
  },
  {
    id: 'mdrrmo_incident_response_advisories',
    decided: '2026-11-17',
    decision:
      'Proposed 17 Nov 2026, QA-04 H1/H3/H4/H5, approved by the owner, 19 Nov 2026: the MDRRMO works the incident reports the app files, ' +
      'composes and publishes advisories, keeps the hotlines the app shows and the centers it lists. Portal roles.ts (FE-22, ' +
      'a446300): the MDRRMO head gets Command & response (View, Edit, Verify, Dispatch, Respond, Close), the advisory actions, ' +
      'the Coordination directory, Center profiles and Center readiness; its staff the same without the deciding actions. ' +
      'Holders are assigned the MDRRMO office for advisories and Command & response (the office the app files reports under). ' +
      'A run already applied stays (additive).',
    adds: Object.fromEntries(['mdrrmo', 'mdrrmo-staff'].map((k) => [k, mdrrmoPart(k)])),
    officeToolsStay: false,
    offices: { key: 'mdrrmo', kinds: ['alert', 'command'] },
  },
  {
    id: 'mio_close_problem_reports',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026 (recommended and adopted): MIO staff and its head can close a problem report they handle, with a short ' +
      'closing note the resident sees; the Super Admin keeps it. Portal roles.ts (FE-26): the Municipal Information Officer and ' +
      'the Content editor (MIO staff) hold View, Reply and Close on Support > Problem reports (Help & FAQ stays View and Reply). ' +
      'Holders who work Problem reports get Close on it; nothing else changes.',
    adds: Object.fromEntries(['information', 'information-staff'].map((k) => [k, actionPart(k, 'support', 'Close')])),
    officeToolsStay: false,
    heldItemsOnly: true,
  },
  {
    id: 'mswdo_staff_approve',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026: "anyone [in MSWDO] can approve for now, but it should be head only later". Portal roles.ts (FE-26): ' +
      'MSWDO staff keep Approve (Approve and Reject) on the Tulong and Dokyu items the MSWDO works; the head already had it. ' +
      'Holders get Approve on the items they already work there; nothing else changes. Becoming head only later is the ' +
      "portal's PENDING.md item 16; this ruling only adds, so taking it back is a separate step.",
    adds: { 'mswdo-staff': combine(actionPart('mswdo-staff', 'tulong', 'Approve'), actionPart('mswdo-staff', 'dokyu', 'Approve')) },
    officeToolsStay: false,
    heldItemsOnly: true,
  },
  {
    id: 'mdrrmo_evacuee_roster',
    decided: '2026-11-18',
    decision:
      'Owner, 18 Nov 2026: "MDRRMO may print the evacuee roster." Portal roles.ts (FE-29): the MDRRMO head and its staff open ' +
      'Sakuna > Evacuee monitoring with View, View evacuee needs and Export reports, what the family registry, the roster ' +
      'download and Print roster need, and no write action on evacuee records. With the rest of the MDRRMO roles (ruling ' +
      'mdrrmo_incident_response_advisories), approved by the owner, 19 Nov 2026. Holders get the new sub function in their own scope, and the MDRRMO ' +
      'office for Evacuee monitoring (the office the evacuation registry records families under). Additive.',
    adds: Object.fromEntries(
      ['mdrrmo', 'mdrrmo-staff'].map((k) => [k, sakunaSubPart(k, 'Evacuee monitoring', ['View', 'View evacuee needs', 'Export reports'])]),
    ),
    officeToolsStay: false,
    offices: { key: 'mdrrmo', kinds: ['evacuation'] },
  },
  {
    id: 'mdrrmo_head_manage_disasters',
    decided: '2026-11-19',
    decision:
      'Owner, 19 Nov 2026 (Sakuna restructure step 2): the MDRRMO head starts, changes and closes disasters. Manage disasters ' +
      'is the action this backend registers on Reports & executive (section-permissions.ts), so the head also reads Reports & ' +
      'executive. Portal roles.ts (headLines): the MDRRMO head gets View and Manage disasters there; MDRRMO staff get neither. ' +
      'Holders of the head role get that sub function in their own scope. Additive.',
    adds: { mdrrmo: sakunaSubPart('mdrrmo', 'Reports & executive', ['View', 'Manage disasters']) },
    officeToolsStay: false,
  },
  {
    id: 'barangay_updates',
    decided: '2026-11-20',
    decision:
      'Owner, 20 Nov 2026 (Sakuna restructure step 7, "decide it yourself"; decided on the owner’s behalf): barangay updates. The barangay ' +
      'hall sends births, deaths and moves for its own barangay; the municipality reviews them before the registry changes. Portal ' +
      'roles.ts: the Barangay Secretary and the Punong Barangay get Residents > Barangay updates with View and Submit barangay updates ' +
      '(their own barangay, by their existing barangay scope); the Municipal Civil Registrar and the Civil Registrar staff View and ' +
      'Approve births and deaths; the planning office (MPDC) moves, until ruling moves_to_civil_registrar. The broad defaults (Mayor, ' +
      'Administrator, auditor) do not get it (defaults.ts). Holders get the new sub function in their own scope. Additive.',
    adds: Object.fromEntries(
      ['punong-barangay', 'barangay-secretary', 'civil-registrar', 'civil-registrar-staff'].map((k) => [
        k,
        subPart(k, 'residents', 'Barangay updates', ['View', 'Submit barangay updates', 'Approve births and deaths']),
      ]),
    ),
    officeToolsStay: false,
  },
  {
    id: 'historical_imports',
    decided: '2026-11-20',
    decision:
      'Owner, 20 Nov 2026 (historical data import; "decide it yourself", decided on the owner’s behalf): bringing past records in from a file. ' +
      'Portal roles.ts: the MSWDO head gets Import past records on Tulong > Applications; the MDRRMO head gets Import records on Sakuna > ' +
      'Reports & executive (next to Manage disasters). Import residents is given to no role (the Super Admin has every action and can ' +
      'grant it). Staff of those offices do not get it. Additive.',
    adds: {
      mswdo: subPart('mswdo', 'tulong', 'Applications'),
      mdrrmo: subPart('mdrrmo', 'sakuna', 'Reports & executive', ['View', 'Import records']),
    },
    officeToolsStay: false,
  },
  {
    id: 'mdrrmo_head_damage_needs',
    decided: '2026-11-21',
    decision:
      "Owner, 21 Nov 2026: the MDRRMO head gets Sakuna > Damage & needs, so the head's SitReps, the disaster figures and Affected " +
      'people carry the damage assessments instead of "Not available". Portal roles.ts (headLines, MDRRMO_HEAD_DAMAGE): View, ' +
      'Validate assessment, Consolidate assessments and Export reports; no Edit or Submit assessment (field work); MDRRMO staff get ' +
      "none of it. Damage reads are limited to the person's damage offices, and an assessment is filed under whichever office its " +
      'author was assigned, so holders of the head role are assigned every office for damage assessments (the head consolidates ' +
      "the municipality's assessments; a Super Admin can narrow it under Office assignments). Nobody else's access changes. Additive.",
    adds: {
      mdrrmo: sakunaSubPart('mdrrmo', 'Damage & needs', ['View', 'Validate assessment', 'Consolidate assessments', 'Export reports']),
    },
    officeToolsStay: false,
    offices: { key: 'mdrrmo', kinds: ['damage'] },
  },
  {
    id: 'mdrrmo_directory_scope',
    decided: '2026-11-21',
    decision:
      'Owner, 21 Nov 2026: "all of the mdrrmo should be able to edit the hotlines." The MDRRMO roles already hold the Coordination ' +
      'directory actions (ruling mdrrmo_incident_response_advisories), but contacts are listed and changed only inside a directory ' +
      'scope, which only a Super Admin assigned (403 DIRECTORY_OBJECT_SCOPE). Holders of the MDRRMO head and staff roles get a ' +
      "whole-LGU directory scope, unless they already have a scope row (a Super Admin's assignment is kept as it is). No grant " +
      "changes: Publish and Revoke coordination contacts stay the head's.",
    adds: { mdrrmo: {}, 'mdrrmo-staff': {} },
    officeToolsStay: false,
    offices: { key: 'mdrrmo', kinds: ['directory'] },
  },
  {
    id: 'mdrrmo_full_sakuna',
    decided: '2026-12-15',
    decision:
      'Owner, 15 Dec 2026: "MDRRMO should have full access of sakuna features"; the head gets everything, the staff everything ' +
      'but the deciding actions. Portal roles.ts (MDRRMO_SAKUNA, DECIDING): both roles open every Sakuna sub function except the ' +
      'two sample tools; the head holds every action, the staff all but Publish, Close, approving or sending an advisory, ' +
      'publishing or revoking a contact, sharing a centre profile, approving readiness or relief, validating an assessment, ' +
      'managing disasters, closing improvements, and deciding or revoking an administrative review. Holders get the MDRRMO office ' +
      'for Reports & executive and relief, and every office for damage assessments (as the head did on 21 Nov). Centre ' +
      "assignments and relief warehouses stay the Super Admin's step. Additive.",
    adds: { mdrrmo: sakunaPart('mdrrmo'), 'mdrrmo-staff': sakunaPart('mdrrmo-staff') },
    officeToolsStay: false,
    offices: { key: 'mdrrmo', kinds: ['damage', 'report', 'relief'] },
  },
  {
    id: 'mdrrmo_staff_damage_capture',
    decided: '2026-12-17',
    decision:
      'Owner, 17 Dec 2026: "staff create and send, head validates and can do everything the staff can" (Sakuna > Damage & needs). ' +
      'Ruling mdrrmo_full_sakuna already gives this, with every office for damage assessments; kept as its own entry because it was ' +
      'decided on its own and staging was brought up to it that day, under this id, before the wider ruling reached it. Additive.',
    adds: Object.fromEntries(
      ['mdrrmo', 'mdrrmo-staff'].map((k) => [k, sakunaSubPart(k, 'Damage & needs', ['View', 'Edit assessment', 'Submit assessment'])]),
    ),
    officeToolsStay: false,
  },
  {
    id: 'relief_make_up_approver',
    decided: '2026-12-18',
    decision:
      "Owner, 18 Dec 2026 (relief plan decision D6, the recommended default): a make-up pack, given outside a family's allowance, " +
      'is approved by a second person. Portal roles.ts (b9f9668): the new action Approve make-up packs on Relief & logistics, a ' +
      'deciding action, so the MDRRMO head holds it and its staff do not. Holders who work Relief & logistics get it; nothing else changes.',
    adds: { mdrrmo: actionPart('mdrrmo', 'sakuna', 'Approve make-up packs') },
    officeToolsStay: false,
    heldItemsOnly: true,
  },
  {
    id: 'mswdo_no_civil_docs',
    decided: '2026-12-25',
    decision:
      'Kim, 25 Dec 2026, reversing ruling mswdo_dokyu_civil_docs: "Civil Registrar Documents: These should be approved by the ' +
      'Municipal Civil Registrar (MCR) or authorized Civil Registry personnel, not the MSWDO, MIO, or MDRRMO." Portal roles.ts: ' +
      'the MSWDO roles keep the Senior Citizen ID only. Holders lose the Certificate of Live Birth and Death Certificate ' +
      'copies (every action); the Civil Registrar roles are unchanged.',
    adds: {},
    removes: Object.fromEntries(['mswdo', 'mswdo-staff'].map((k) => [k, { dokyu: CIVIL_DOCS_FOR_MSWDO }])),
    officeToolsStay: false,
  },
  {
    id: 'support_work_queue',
    decided: '2026-12-25',
    decision:
      "Full test, 25 Dec 2026 (dash-03, SUP-02), decided on the owner's behalf: the people who answer problem reports and privacy " +
      'requests were not told of new ones. Portal roles.ts: the Municipal Information Officer, the Content editor and the Data ' +
      'Protection Officer get View on Dashboard > My work queue, which also fills their bell. Nothing else in those roles changes. Additive.',
    adds: Object.fromEntries(['information', 'information-staff', 'dpo'].map((k) => [k, subPart(k, 'dashboard', 'My work queue')])),
    officeToolsStay: false,
  },
  {
    id: 'barangay_first_damage_report',
    decided: '2026-12-26',
    decision:
      "Question S14 of the Sakuna review, decided 26 Dec 2026 on the owner's behalf: the barangay may send the first damage report. " +
      'Portal roles.ts: the Punong Barangay and the Barangay Secretary get View, Edit assessment and Submit assessment on Sakuna > ' +
      'Damage & needs, each in their own barangay; the MDRRMO checks and approves. No office is assigned: staff limited to a barangay ' +
      'work by their barangay (damage/access.ts damageOffices). Additive.',
    adds: Object.fromEntries(['punong-barangay', 'barangay-secretary'].map((k) => [k, sakunaSubPart(k, 'Damage & needs')])),
    officeToolsStay: false,
  },
  {
    id: 'casualty_list',
    decided: '2026-12-26',
    decision:
      "Question S15 of the Sakuna review, decided 26 Dec 2026 on the owner's behalf: the dead, injured and missing people of a disaster. " +
      'Portal roles.ts, on Reports & executive: the MDRRMO records them and its head approves the list; the Municipal Health Officer ' +
      'checks the dead and the injured, the MSWDO head certifies the missing. The four see the names; everybody else sees counts. Additive.',
    adds: {
      mdrrmo: sakunaSubPart('mdrrmo', 'Reports & executive', ['View', 'Record casualties', 'Approve casualty list', 'View casualty names']),
      'mdrrmo-staff': sakunaSubPart('mdrrmo-staff', 'Reports & executive', ['View', 'Record casualties', 'View casualty names']),
      health: sakunaSubPart('health', 'Reports & executive'),
      mswdo: sakunaSubPart('mswdo', 'Reports & executive'),
    },
    officeToolsStay: false,
  },
  {
    id: 'mswdo_head_approves_relief',
    decided: '2026-12-26',
    decision:
      "Question S9 of the Sakuna review, decided 26 Dec 2026 on the owner's behalf: families get relief from a list that the MSWDO head " +
      'approves once. Portal roles.ts: the Municipal Social Welfare and Development Officer gets View and Approve relief on Sakuna > ' +
      'Relief & logistics, for the relief operations of the MSWDO; those of the MDRRMO stay with its own head, unless the Super Admin ' +
      'assigns that office too. Handing out and warehouses are not part of it. Additive.',
    adds: { mswdo: sakunaSubPart('mswdo', 'Relief & logistics') },
    officeToolsStay: false,
    offices: { key: 'mswdo', kinds: ['relief'] },
  },
  {
    id: 'everyone_overview',
    decided: '2026-12-26',
    decision:
      'Kim, 26 Dec 2026: "everyone should have their dashboard". Portal roles.ts: every role gets View on Dashboard > Overview, ' +
      'and so does every role staff made and every person who holds any access, with or without a role. The page counts only ' +
      "the areas, items and barangays the person's own access holds. Additive.",
    adds: {},
    everyone: { dashboard: { subs: [subSlug('Overview')], items: { Overview: ['View'] } } },
    officeToolsStay: false,
  },
  {
    id: 'moves_to_civil_registrar',
    decided: '2026-12-27',
    decision:
      'Kim, 27 Dec 2026 ("yes, remove them and give move approvals to the civil registrar"): the portal has no planning officers. The ' +
      'roles Municipal Planning and Development Coordinator and Planning office staff are no longer built in, and the Municipal Civil ' +
      'Registrar and the Civil Registrar staff approve moves as they do births and deaths (portal roles.ts). A planning role nobody ' +
      'holds is marked as removed; one somebody holds stays until they are given another role. The office stays in the list of offices.',
    adds: Object.fromEntries(
      ['civil-registrar', 'civil-registrar-staff'].map((k) => [k, subPart(k, 'residents', 'Barangay updates', ['View', 'Approve moves'])]),
    ),
    retires: ['mpdc', 'mpdc-staff'],
    officeToolsStay: false,
  },
];

/** `g` without the named items on each tab (a ruling's `removes`). */
function withoutItems(g: Grant, drop: Record<string, readonly string[]>): Grant {
  const out = structuredClone(g);
  for (const [tab, items] of Object.entries(drop)) {
    const t = out[tab];
    if (t) t.items = Object.fromEntries(Object.entries(t.items).filter(([i]) => !items.includes(i)));
  }
  return out;
}

/**
 * `base` plus `add`: sub functions, items and actions joined, the stored ones in their order and the added ones after, in
 * the ruling's (the vendored role's) order, so a holder brought up reads as the role does. Only the tab's sub functions
 * and actions are kept (BE-14: order-preserving; the portal orders the backend-registered Sakuna sub functions its own way).
 */
function mergeGrant(base: Grant, add: Grant, heldItemsOnly = false): Grant {
  // A retired sub function reads as the page it merged into (retired-subs.ts), so the tab's filter below keeps it.
  const out: Grant = structuredClone(withCurrentSubs(base));
  for (const [key, g] of Object.entries(add)) {
    const tab = tabByKey(key)!;
    if (heldItemsOnly && !out[key]) continue;
    const cur = out[key] ?? { subs: [], items: {} };
    const join = (a: readonly string[], b: readonly string[]) => [...a, ...b.filter((x) => !a.includes(x))];
    const slugs = new Set(tab.subs.map((s) => s.slug));
    const items = { ...cur.items };
    for (const [item, actions] of Object.entries(g.items)) {
      if (heldItemsOnly && !items[item]?.includes('View')) continue;
      items[item] = join(items[item] ?? [], actions).filter((a) => tab.actions.includes(a));
    }
    out[key] = { subs: join(cur.subs, g.subs).filter((s) => slugs.has(s)), items };
  }
  return Object.fromEntries(TABS.filter((t) => out[t.key]).map((t) => [t.key, out[t.key]!]));
}

/**
 * Whether the person works the item only because a ruling lent it to their role while it stays another office's
 * (officeToolsStay): MSWDO staff on the two Civil Registrar documents.
 */
export function lentByRuling(p: Pick<Person, 'roleKey' | 'superAdmin'>, kind: string, item: string): boolean {
  if (p.superAdmin || !p.roleKey) return false;
  return ROLE_RULINGS.some((r) => r.officeToolsStay && !!r.adds[p.roleKey!]?.[kind]?.items[item]);
}

export const rulingSetting = (r: Pick<RoleRuling, 'id'>) => `access_ruling_${r.id}`;

/**
 * Owner, 19 Dec 2026 ("make sure all ... aligns to each other"): the offices the rulings give holders of a role, in the
 * shape a role's own offices take (RoleRow.offices), so Roles › Offices shows what giving the role really does when
 * the role sets none: the role's own office for each office-scoped function a ruling names, and every office for damage
 * assessments. Null when no ruling gives the role offices.
 */
export function rulingOffices(roleKey: string): RoleOffices | null {
  const out: RoleOffices = {};
  for (const r of ROLE_RULINGS) {
    if (!r.offices || !r.adds[roleKey]) continue;
    for (const kind of r.offices.kinds) {
      if (kind === 'directory') continue;
      out[kind] = kind === 'damage' ? { mode: 'all', office_ids: [] } : { mode: 'own', office_ids: [] };
    }
  }
  return Object.keys(out).length ? out : null;
}

/** A system audit row: there is no HTTP request at boot, so it is written directly with the system as actor. */
export async function systemAudit(
  tx: RepositoryFactory,
  action: string,
  entity: string,
  entityId: string,
  before: unknown,
  after: unknown,
) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: 'system',
    viewing_as_person_id: null,
    viewing_as_name: null,
    action,
    entity,
    entity_id: entityId,
    before,
    after,
    request_id: null,
    ip: null,
  });
}

interface RulingOutcome {
  id: string;
  roles: string[];
  holders: string[];
  offices: string[];
}

/** A ruling's system audit action and entity for one kind: `<kind>.office_access.ruling`, or the directory scope's own names. */
const rulingAuditOf = (kind: OfficeKind): [string, string] =>
  kind === 'directory'
    ? ['coordination.scope_assign.ruling', 'coordination_access']
    : kind === 'relief'
      ? ['relief.assign_scope.ruling', 'relief_access']
      : [`${kind}.office_access.ruling`, `${kind}_office_access`];

/** One office assignment a ruling made: the kind, and the row before (null: none) and after. */
interface OfficeChange {
  kind: OfficeKind;
  before: unknown;
  after: unknown;
}

/**
 * Gives the staff member the ruling's office for each kind they lack it in (additive; never a turned-off account or the
 * Super Admin, as PUT …-office-access refuses those). Returns what changed; the caller audits it.
 */
async function assignRulingOffices(
  tx: RepositoryFactory,
  spec: NonNullable<RoleRuling['offices']>,
  profile: Pick<StaffProfileRow, 'person_id' | 'user_id' | 'super_admin'>,
): Promise<OfficeChange[]> {
  if (profile.super_admin) return [];
  const office = await tx.repo(C.offices).findOne({ key: spec.key });
  const user = await tx.repo(C.users).get(profile.user_id);
  if (!office || !user || user.disabled_at) return [];
  const done: OfficeChange[] = [];
  for (const kind of spec.kinds) {
    const person_id = profile.person_id;
    if (kind === 'directory') {
      // Owner, 21 Nov 2026: any stored scope row is an explicit assignment, kept as it is.
      if (await tx.repo(C.directoryAccess).findOne({ person_id })) continue;
      const after = await tx.repo(C.directoryAccess).insert({ person_id, ...wholeLguDirectory() });
      done.push({ kind, before: null, after });
      continue;
    }
    if (kind === 'report' || kind === 'relief') {
      const repo = kind === 'report' ? tx.repo(C.reportAccess) : tx.repo(C.reliefAccess);
      const before = await repo.findOne({ person_id });
      if (before?.office_ids.includes(office.id)) continue;
      const office_ids = [...(before?.office_ids ?? []), office.id].sort();
      const after = before
        ? await repo.update(before.id, { office_ids })
        : kind === 'report'
          ? await tx.repo(C.reportAccess).insert({ person_id, office_ids })
          : await tx.repo(C.reliefAccess).insert({ person_id, office_ids, warehouse_ids: [] });
      done.push({ kind, before: before ?? null, after });
      continue;
    }
    const before =
      kind === 'alert'
        ? await tx.repo(C.alertAccess).findOne({ person_id })
        : kind === 'command'
          ? await tx.repo(C.commandAccess).findOne({ person_id })
          : kind === 'damage'
            ? await tx.repo(C.damageAccess).findOne({ person_id })
            : await tx.repo(C.evacuationAccess).findOne({ person_id });
    const give = kind === 'damage' ? (await tx.repo(C.offices).find({})).map((o) => o.id) : [office.id];
    const missing = give.filter((id) => !before?.office_ids.includes(id));
    if (!missing.length) continue;
    const office_ids = [...(before?.office_ids ?? []), ...missing].sort();
    const after =
      kind === 'alert'
        ? before
          ? await tx.repo(C.alertAccess).update(before.id, { office_ids })
          : await tx.repo(C.alertAccess).insert({ person_id, office_ids })
        : kind === 'command'
          ? before
            ? await tx.repo(C.commandAccess).update(before.id, { office_ids })
            : await tx.repo(C.commandAccess).insert({ person_id, office_ids, event_ids: null })
          : kind === 'damage'
            ? before
              ? await tx.repo(C.damageAccess).update(before.id, { office_ids })
              : await tx.repo(C.damageAccess).insert({ person_id, office_ids })
            : before
              ? await tx.repo(C.evacuationAccess).update(before.id, { office_ids })
              : await tx.repo(C.evacuationAccess).insert({ person_id, office_ids, receiving_centre_ids: [] });
    done.push({ kind, before: before ?? null, after });
  }
  return done;
}

/**
 * BE-14 (approved by the owner, 19 Nov 2026): the offices a ruling gives holders of the person's role (only the role's own office), for someone
 * who is given the role now (POST /staff/users/{id}/apply-role, which records the changes in its `staff_user.role.apply`
 * audit row) and the demo MDRRMO people the seed creates after the boot. Additive.
 */
export async function assignRoleRulingOffices(
  tx: RepositoryFactory,
  profile: Pick<StaffProfileRow, 'person_id' | 'user_id' | 'super_admin' | 'role_key'>,
): Promise<OfficeChange[]> {
  const out: OfficeChange[] = [];
  for (const r of ROLE_RULINGS)
    if (r.offices && profile.role_key && r.adds[profile.role_key]) out.push(...(await assignRulingOffices(tx, r.offices, profile)));
  return out;
}

/**
 * Existing holders. Giving a role copies its grant to the person (grants.ts applyRoleTo); a later change to the role does
 * not reach them until the role is applied again. So, once per environment and ruling, at boot after the reference seed:
 * - every stored role the ruling names that staff edited (customized_at; the reference seed leaves those alone, while it
 *   brings unedited built-in roles up to the vendored list) gets the ruling's access added;
 * - every staff member whose role_key is one of those roles (not the Super Admin) gets it added to their own grants.
 * - where the ruling names `offices`, every such staff member (not a turned-off account) is assigned the role's own office
 *   for those office-scoped functions, if they lack it (`alert.office_access.ruling` / `command.office_access.ruling` /
 *   `evacuation.…` / `damage.…`), or the whole-LGU Coordination directory scope if they have no scope row
 *   (`coordination.scope_assign.ruling`).
 * Additive only: nothing anyone holds is taken away, scope is untouched, and someone who already has it is left as is.
 * One system audit row per role and per person changed (`role.ruling` / `staff_user.grants.ruling`) and one for the run.
 * The setting row records that it ran, so a later boot changes nothing and access removed afterwards stays removed.
 * Returns what changed per ruling applied now (null for a ruling already applied).
 */
export async function applyRoleRulings(store: DataStore, clock: Clock): Promise<Array<RulingOutcome | null>> {
  // The rulings name sub functions and actions the backend registers on top of nav.ts; `npm run seed` runs this without
  // building the app, so register them here too (idempotent).
  registerSectionPermissions();
  const out: Array<RulingOutcome | null> = [];
  for (const ruling of ROLE_RULINGS) {
    out.push(
      await store.run(async (tx) => {
        const setting = rulingSetting(ruling);
        if (await tx.repo(C.systemSettings).findOne({ key: setting })) return null;
        const roles: string[] = [];
        const holders: string[] = [];
        const offices: string[] = [];
        const bringUp = async (add: Grant, roleKey?: string) => {
          const named = roleKey === undefined ? await tx.repo(C.roles).all() : [await tx.repo(C.roles).findOne({ key: roleKey })];
          for (const role of named) {
            if (!role) continue;
            const grant = mergeGrant(role.grant, add, ruling.heldItemsOnly);
            if (!isDeepStrictEqual(grant, role.grant)) {
              await tx.repo(C.roles).update(role.id, { grant });
              await systemAudit(tx, 'role.ruling', 'role', role.key, { grant: role.grant }, { grant, ruling: ruling.id });
              roles.push(role.key);
            }
          }
          for (const profile of await tx.repo(C.staffProfiles).all(roleKey === undefined ? {} : { role_key: roleKey })) {
            if (profile.super_admin) continue;
            if (ruling.offices) {
              const changes = await assignRulingOffices(tx, ruling.offices, profile);
              for (const c of changes) await systemAudit(tx, ...rulingAuditOf(c.kind), profile.person_id, c.before, c.after);
              if (changes.length) offices.push(profile.person_id);
            }
            const rows = await tx.repo(C.staffGrants).all({ staff_id: profile.id });
            if (roleKey === undefined && !rows.length) continue;
            const before: Grant = Object.fromEntries(rows.map((g) => [g.tab, { subs: g.subs, items: g.items }]));
            const after = mergeGrant(before, add, ruling.heldItemsOnly);
            if (isDeepStrictEqual(after, mergeGrant(before, {}))) continue;
            for (const tab of Object.keys(add)) {
              const row = rows.find((g) => g.tab === tab);
              const next = after[tab];
              if (!next) continue; // heldItemsOnly: a tab the person does not work is left out
              if (row) await tx.repo(C.staffGrants).update(row.id, { subs: [...next.subs], items: structuredClone(next.items) });
              else
                await tx
                  .repo(C.staffGrants)
                  .insert({ staff_id: profile.id, tab, subs: [...next.subs], items: structuredClone(next.items) });
            }
            await systemAudit(
              tx,
              'staff_user.grants.ruling',
              'staff_user',
              profile.person_id,
              { tabs: before },
              { tabs: after, ruling: ruling.id },
            );
            holders.push(profile.person_id);
          }
        };
        for (const [roleKey, add] of Object.entries(ruling.adds)) await bringUp(add, roleKey);
        if (ruling.everyone) await bringUp(ruling.everyone);
        for (const [roleKey, drop] of Object.entries(ruling.removes ?? {})) {
          const role = await tx.repo(C.roles).findOne({ key: roleKey });
          if (role) {
            const grant = withoutItems(role.grant, drop);
            if (!isDeepStrictEqual(grant, role.grant)) {
              await tx.repo(C.roles).update(role.id, { grant });
              await systemAudit(tx, 'role.ruling', 'role', roleKey, { grant: role.grant }, { grant, ruling: ruling.id });
              roles.push(roleKey);
            }
          }
          for (const profile of await tx.repo(C.staffProfiles).all({ role_key: roleKey })) {
            if (profile.super_admin) continue;
            const rows = await tx.repo(C.staffGrants).all({ staff_id: profile.id });
            const before: Grant = Object.fromEntries(rows.map((g) => [g.tab, { subs: g.subs, items: g.items }]));
            const after = withoutItems(before, drop);
            if (isDeepStrictEqual(after, before)) continue;
            for (const row of rows) {
              if (!isDeepStrictEqual(after[row.tab], before[row.tab]))
                await tx.repo(C.staffGrants).update(row.id, { items: structuredClone(after[row.tab]!.items) });
            }
            await systemAudit(
              tx,
              'staff_user.grants.ruling',
              'staff_user',
              profile.person_id,
              { tabs: before },
              { tabs: after, ruling: ruling.id },
            );
            holders.push(profile.person_id);
          }
        }
        for (const roleKey of ruling.retires ?? []) {
          const role = await tx.repo(C.roles).findOne({ key: roleKey });
          if (!role || role.deleted_at || (await tx.repo(C.staffProfiles).findOne({ role_key: roleKey }))) continue;
          const after = await tx.repo(C.roles).update(role.id, { deleted_at: clock.now().toISOString() });
          await systemAudit(tx, 'role.ruling', 'role', roleKey, role, { ...after, ruling: ruling.id });
          roles.push(roleKey);
        }
        const value = {
          applied_at: clock.now().toISOString(),
          decided: ruling.decided,
          roles,
          holders,
          ...(ruling.offices ? { offices } : {}),
        };
        await tx.repo(C.systemSettings).insert({ key: setting, value });
        await systemAudit(tx, `settings.${setting}.apply`, 'system_setting', setting, null, value);
        return { id: ruling.id, roles, holders, offices };
      }),
    );
  }
  return out;
}
