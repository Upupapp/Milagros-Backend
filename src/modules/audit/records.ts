/**
 * Which record a row of the audit log is about (26 Dec 2026): the one staff would open for it, by its number or public
 * name, and the resident it belongs to, by their number. Never a resident's name. `findRecord` goes the other way: under
 * what the rows of one record are filed, so that a record has one history. Used by log.ts.
 */
import { C, type AuditLogRow, type ResidentAccountRow, type ServiceRow } from '../../data/collections.ts';
import type { CollectionSpec, RepositoryFactory, Row } from '../../ports/repository.ts';
import { nameOf } from '../appcontent/service.ts';
import { UUID, WITHHELD } from './policy.ts';

interface Ref {
  entity: string;
  id: string;
}
interface LogRecord extends Ref {
  label: string | null;
  exists: boolean;
  tab?: 'dokyu' | 'tulong';
}
/** What one kind of record says about a row of its own. */
interface Hit extends Partial<Ref> {
  label: string | null;
  gone?: boolean;
  tab?: 'dokyu' | 'tulong';
  /** The number or key it is known by as well: looks at it were filed under that until 26 Dec 2026. */
  also?: string;
  /** The resident it belongs to, by their account or their user. */
  resident?: string | null;
}
interface Kind {
  find: (tx: RepositoryFactory, keys: string[]) => Promise<Map<string, Hit>>;
  /** Where a row's own before and after say the label, for a record that is gone. */
  names: string[];
}

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v !== WITHHELD ? v : null);

/** Read by id; what isn't an id, or isn't found, by `by`: the number or the key staff know the record by. */
const kind = <T extends Row>(spec: CollectionSpec<T>, hit: (r: T) => Hit, names: string[] = [], by?: keyof T & string): Kind => ({
  names,
  find: async (tx, keys) => {
    const out = new Map<string, Hit>();
    const read = async (field: string, values: string[]) => {
      if (!values.length) return;
      for (const r of await tx.repo(spec).find({ in: { [field]: values } as never }))
        out.set(String(r[field as keyof T]), { id: r.id, ...(by ? { also: String(r[by]) } : {}), ...hit(r) });
    };
    await read(
      'id',
      keys.filter((k) => UUID.test(k)),
    );
    if (by)
      await read(
        by,
        keys.filter((k) => !out.has(k)),
      );
    return out;
  },
});
const named = <T extends Row>(spec: CollectionSpec<T>, field: keyof T & string, by?: keyof T & string): Kind =>
  kind(spec, (r) => ({ label: text(r[field]) }), [field], by);

/** A service, or the relief rule of a program: filed under the service's key, its dates until 26 Dec 2026 under its id. */
const service: Kind = {
  names: ['name', 'title', 'item'],
  find: async (tx, keys) => {
    const repo = tx.repo(C.services);
    const ids = keys.filter((k) => UUID.test(k));
    const rows = [...(await repo.find({ in: { key: keys } })), ...(ids.length ? await repo.find({ in: { id: ids } }) : [])];
    const shown = (s: ServiceRow) => s.published_version ?? s.draft_version ?? 0;
    const versions = await tx
      .repo(C.serviceVersions)
      .find({ in: { service_key: rows.map((s) => s.key), number: [...new Set(rows.map(shown))] } });
    const out = new Map<string, Hit>();
    for (const s of rows) {
      const def = versions.find((v) => v.service_key === s.key && v.number === shown(s))?.definition;
      const hit: Hit = { id: s.key, also: s.id, label: text(def?.['name']) };
      out.set(s.key, hit).set(s.id, hit);
    }
    return out;
  },
};

/** The kinds of record that have a number or a public name, or a resident. Any other is given as it was logged. */
const KINDS: Record<string, Kind> = {
  resident: kind(C.residentAccounts, (a) => ({ label: a.resident_no, resident: a.id }), ['resident_no', 'residentNo'], 'resident_no'),
  household: kind(C.households, (h) => ({ label: null, resident: h.owner_account_id })),
  verification_submission: kind(C.verificationSubmissions, (s) => ({ label: null, resident: s.account_id })),
  resident_id: kind(C.residentIds, (i) => ({ label: i.number, resident: i.account_id }), ['number'], 'number'),
  id_scan: kind(C.idScans, () => ({ label: null })),
  wallet_id: kind(C.walletIds, (w) => ({ label: null, resident: w.account_id })),
  signature: kind(C.signatures, (s) => ({ label: null, resident: s.account_id }), [], 'account_id'),
  master_file: kind(C.masterFile, (m) => ({ label: null, resident: m.account_id })),
  file: kind(C.files, (f) => ({ label: null, resident: f.subject_user_id ?? f.owner_user_id })),
  // Two accounts: neither of them is "the" resident.
  duplicate_candidate: named(C.duplicateCandidates, 'ref', 'ref'),
  privacy_request: kind(C.privacyRequests, (p) => ({ label: p.ref, resident: p.account_id }), ['ref'], 'ref'),
  problem_report: kind(C.problemReports, (p) => ({ label: p.ref, resident: p.account_id }), ['ref'], 'ref'),
  payment: kind(C.payments, (p) => ({ label: p.ref, resident: p.account_id }), ['ref'], 'ref'),
  import: named(C.imports, 'ref', 'ref'),
  request: kind(
    C.requests,
    (r) => ({ label: r.reference_no, tab: r.kind, resident: r.applicant_account_id }),
    ['reference_no', 'reference'],
    'reference_no',
  ),
  incident: kind(
    C.incidents,
    (i) => ({ entity: i.command_managed ? 'command_incident' : 'incident', label: i.ref, resident: i.account_id }),
    ['ref'],
    'ref',
  ),
  relief_intake: kind(C.reliefIntakes, (i) => ({ label: null, resident: i.owner_account_id })),
  relief_request: kind(C.reliefRequests, (r) => ({ label: null, resident: r.owner_user_id })),
  evacuation_family: kind(C.evacuationFamilies, (f) => ({ label: null, resident: f.owner_account_id })),
  evacuation_centre: named(C.evacuationCentres, 'name'),
  disaster: named(C.damageEvents, 'name'),
  relief_cycle: named(C.reliefCycles, 'name'),
  relief_lot: named(C.reliefLots, 'lot_code'),
  relief_warehouse: named(C.reliefWarehouses, 'name'),
  relief_item: named(C.reliefItems, 'name'),
  relief_rule: service,
  service,
  role: kind(C.roles, (r) => ({ id: r.key, label: r.title, gone: !!r.deleted_at }), ['title'], 'key'),
  staff_user: kind(C.staffProfiles, (p) => ({ id: p.person_id, label: p.display_name }), ['name', 'display_name'], 'person_id'),
  post: named(C.posts, 'title'),
  event: named(C.calendarEvents, 'title'),
  post_category: named(C.postCategories, 'name', 'key'),
  broadcast: named(C.broadcasts, 'title'),
  advisory: named(C.advisories, 'title'),
  alert_advisory: kind(C.alertAdvisories, (a) => ({ label: a.content.title })),
  app_content: kind(C.appContent, (c) => ({ label: text(nameOf(c)) })),
  faq: named(C.faq, 'question'),
  hotline: named(C.hotlines, 'name'),
  // An internal contact is shown only to people it is shared with: the log says no more than that it is one.
  coordination_contact: kind(C.hotlines, (h) => ({
    label: !h.managed_directory || h.coordination?.data.visibility === 'public' ? h.name : null,
  })),
  directory_office: named(C.directoryOffices, 'name', 'key'),
  official: named(C.officials, 'name'),
  notification_template: named(C.notificationTemplates, 'name', 'key'),
};

/** Leads from ids of one kind to the record they belong to; an id that isn't in the answer stays where it is. */
type Step = (tx: RepositoryFactory, ids: string[]) => Promise<Map<string, Ref>>;

const same =
  (entity: string): Step =>
  async (_tx, ids) =>
    new Map(ids.map((id) => [id, { entity, id }]));
/** `or`: what an id is that `spec` doesn't have. */
const through =
  <T extends Row>(spec: CollectionSpec<T>, to: (r: T) => Ref | null, or?: string): Step =>
  async (tx, ids) => {
    const out = new Map<string, Ref>();
    if (or) for (const id of ids) out.set(id, { entity: or, id });
    for (const r of await tx.repo(spec).find({ in: { id: ids } as never })) {
      const ref = to(r);
      if (ref) out.set(r.id, ref);
    }
    return out;
  };
const ofHousehold = (r: { household_id: string }): Ref => ({ entity: 'household', id: r.household_id });
const ofIntake = (r: { intake_id: string }): Ref => ({ entity: 'relief_intake', id: r.intake_id });
const ofCentre = (r: { centre_id: string }): Ref => ({ entity: 'evacuation_centre', id: r.centre_id });

/** Kinds that are filed under the very id of the record they belong to. */
const SAME_ID: Record<string, string[]> = {
  resident: ['resident_account'],
  request: ['request_chat'],
  incident: ['command_incident', 'incident_chat'],
  disaster: ['damage_event'],
  service: ['tulong_programme'],
  evacuation_centre: ['centre_profile', 'centre_readiness'],
};
/** What a person may do in a section, kept apart from their account. */
const ACCESS = {
  coordination_access: C.directoryAccess,
  relief_access: C.reliefAccess,
  relief_intake_assignment: C.reliefIntakeAssignments,
  evacuation_access: C.evacuationAccess,
  alert_office_access: C.alertAccess,
  command_office_access: C.commandAccess,
  damage_office_access: C.damageAccess,
  report_office_access: C.reportAccess,
} as unknown as Record<string, CollectionSpec<Row & { person_id: string }>>;

const STEPS: Record<string, Step> = {
  ...Object.fromEntries(Object.entries(SAME_ID).flatMap(([entity, kinds]) => kinds.map((k) => [k, same(entity)] as const))),
  ...Object.fromEntries(
    Object.entries(ACCESS).map(([k, spec]) => [k, through(spec, (a) => ({ entity: 'staff_user', id: a.person_id }))] as const),
  ),
  resident_user: async (tx, ids) =>
    new Map(
      (await tx.repo(C.residentAccounts).project({ in: { user_id: ids } }, ['id', 'user_id'])).map((a) => [
        a.user_id!,
        { entity: 'resident', id: a.id },
      ]),
    ),
  individual_photo: through(C.individuals, (i) => ({ entity: 'resident', id: i.account_id })),
  family: through(C.families, ofHousehold),
  family_member: through(C.familyMembers, ofHousehold),
  // A change names the needs record, a look the family.
  family_vulnerability: through(C.vulnerability, ofHousehold, 'family'),
  id_scan: through(C.idScans, (s) => (s.resident_id ? { entity: 'resident_id', id: s.resident_id } : null)),
  file: through(C.files, (f) => (f.attached_to ? { entity: f.attached_to.entity, id: f.attached_to.entity_id } : null)),
  // What its program's rule says about a request is filed under the request, what was handed out under the operation.
  relief_operation: through(C.reliefOperations, ofIntake, 'relief_intake'),
  relief_distribution_reference: through(C.reliefDistributionReferences, ofIntake),
  evacuation_assistance: through(C.evacuationAssistance, (a) => ({ entity: 'evacuation_family', id: a.aggregate_id })),
  centre_configuration: through(C.centreConfigurations, ofCentre),
  centre_original_intent: through(C.centreOriginalIntents, ofCentre),
  centre_review: through(C.reviewCases, (c) => ({ entity: 'centre_configuration', id: c.configuration_id }), 'centre_configuration'),
  readiness_assignment: through(C.readinessAssignments, ofCentre),
  centre_team: through(C.centreTeams, ofCentre),
};

const keyOf = (r: Ref) => `${r.entity}/${r.id}`;
function byKind(refs: Iterable<Ref>): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const r of refs) out.set(r.entity, (out.get(r.entity) ?? new Set<string>()).add(r.id));
  return new Map([...out].map(([entity, ids]) => [entity, [...ids]]));
}

interface Found {
  record: LogRecord;
  hit: Hit | null;
  names: string[];
}

/** The records that these lead to. One read per kind, however many there are. */
async function lookUp(tx: RepositoryFactory, refs: readonly Ref[]): Promise<(ref: Ref) => Found> {
  const ends = new Map(refs.map((r) => [keyOf(r), r]));
  // A photo in a chat about a report is two steps away from the report.
  for (let moving = [...ends.values()], steps = 0; moving.length && steps < 5; steps++) {
    const next = new Map<string, Ref>();
    for (const [entity, ids] of byKind(moving))
      for (const [id, to] of (await STEPS[entity]?.(tx, ids)) ?? []) next.set(keyOf({ entity, id }), to);
    for (const [key, ref] of ends) ends.set(key, next.get(keyOf(ref)) ?? ref);
    moving = [...next.values()];
  }
  const hits = new Map<string, Hit>();
  for (const [entity, ids] of byKind(ends.values()))
    for (const [id, hit] of (await KINDS[entity]?.find(tx, ids)) ?? []) hits.set(keyOf({ entity, id }), hit);
  return (ref) => {
    const end = ends.get(keyOf(ref)) ?? ref;
    const hit = hits.get(keyOf(end)) ?? null;
    return {
      record: {
        entity: hit?.entity ?? end.entity,
        id: hit?.id ?? end.id,
        label: hit?.label ?? null,
        // A kind nobody looks up is taken as it was logged; one that leads somewhere and didn't is lost.
        exists: KINDS[end.entity] ? !!hit && !hit.gone : !STEPS[end.entity],
        ...(hit?.tab ? { tab: hit.tab } : {}),
      },
      hit,
      names: KINDS[end.entity]?.names ?? [],
    };
  };
}

const field = (v: unknown, key: string): unknown => (v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined);

/** What a row names by itself; null for a list or a search. */
function refOf(r: AuditLogRow): Ref | null {
  if (!r.entity_id) return null;
  if (r.entity === 'file') {
    const to = field(r.after, 'attached_to');
    const entity = text(field(to, 'entity')),
      id = text(field(to, 'entity_id'));
    if (entity && id) return { entity, id };
  }
  // A resident's change of a family member was filed under the member until 26 Dec 2026.
  if (r.action.startsWith('household.member_') && r.actor_person_id === null && !field(r.after, 'member_id'))
    return { entity: 'family_member', id: r.entity_id };
  return { entity: r.entity, id: r.entity_id };
}

/** Residents by their account or their user, with nothing more than their number. */
async function residentsOf(tx: RepositoryFactory, keys: readonly string[]) {
  const out = new Map<string, { id: string; number: string }>();
  const asked = [...new Set(keys)];
  if (!asked.length) return out;
  const repo = tx.repo(C.residentAccounts);
  for (const a of await repo.project({ in: { id: asked } }, ['id', 'resident_no'])) out.set(a.id, { id: a.id, number: a.resident_no });
  const users = asked.filter((k) => !out.has(k));
  if (!users.length) return out;
  for (const a of await repo.project({ in: { user_id: users } }, ['id', 'user_id', 'resident_no']))
    out.set(a.user_id!, { id: a.id, number: a.resident_no });
  return out;
}

/** For each row of a page, in its order: the record it is about and the resident that record belongs to. */
export async function recordsOf(tx: RepositoryFactory, rows: readonly AuditLogRow[]) {
  const refs = rows.map(refOf);
  const found = await lookUp(
    tx,
    refs.flatMap((r) => r ?? []),
  );
  const about = rows.map((r, i) => {
    const ref = refs[i];
    const f = ref ? found(ref) : null;
    // A deleted role's title and a removed person's name stand in the row itself.
    const said = f?.names.flatMap((n) => text(field(r.after, n)) ?? text(field(r.before, n)) ?? []) ?? [];
    return {
      record: f && { ...f.record, label: f.record.label ?? said[0] ?? null },
      // What residents changed themselves names no record in older rows, but always who it was.
      resident: f?.hit ? (f.hit.resident ?? null) : r.actor_person_id === null ? r.actor_user_id : null,
    };
  });
  const residents = await residentsOf(
    tx,
    about.flatMap((a) => a.resident ?? []),
  );
  return about.map((a) => ({ record: a.record, resident: (a.resident && residents.get(a.resident)) || null }));
}

// ---- one record, all its rows

/** Under what the rows of one record are filed. `own`: rows of its resident that belong to it whatever they name. */
export interface RecordRows {
  kinds: string[];
  ids: string[];
  own?: { user: string; kinds: string[] };
}

/** The ids of a record's parts, with other fields rows were filed under (a payment's number, a photo). */
async function keys<T extends Row>(
  tx: RepositoryFactory,
  spec: CollectionSpec<T>,
  where: Partial<T>,
  ...also: (keyof T & string)[]
): Promise<string[]> {
  const fields: (keyof T & string)[] = ['id', ...also];
  const rows = await tx.repo(spec).project({ where }, fields);
  return rows.flatMap((r) => fields.flatMap((k) => text(r[k]) ?? []));
}

const HOME = ['resident', 'resident_account', 'resident_user', 'individual_photo', 'household', 'family', 'family_vulnerability'];
const PAPERS = [
  'verification_submission',
  'resident_id',
  'id_scan',
  'wallet_id',
  'signature',
  'master_file',
  'duplicate_candidate',
  'privacy_request',
];
/** Files of these have their history there. */
const ELSEWHERE = new Set(['request', 'request_chat', 'incident', 'command_incident', 'incident_chat']);

/**
 * The households, with their families, that were combined into this one (2 Jan 2027): what was changed there before belongs to
 * its history. Their former heads are linked members of it, so they are found by those accounts.
 */
async function combinedInto(tx: RepositoryFactory, householdId: string): Promise<string[]> {
  const members = await tx.repo(C.familyMembers).project({ where: { household_id: householdId } }, ['linked_account_id']);
  const owners = members.flatMap((m) => m.linked_account_id ?? []);
  if (!owners.length) return [];
  const homes = await tx.repo(C.households).find({ where: { combined_into: householdId }, in: { owner_account_id: owners } });
  const ids = homes.map((h) => h.id);
  const families = ids.length ? await tx.repo(C.families).project({ in: { household_id: ids } }, ['id']) : [];
  return [...ids, ...families.map((f) => f.id)];
}

/** A head and their household: families, members, needs, and what the barangay reported about any of them. */
async function homeRows(tx: RepositoryFactory, a: ResidentAccountRow): Promise<string[]> {
  const people = [a.id, ...(await keys(tx, C.individuals, { account_id: a.id }))];
  const home = await tx.repo(C.households).findOne({ owner_account_id: a.id });
  if (home) {
    const inside = { household_id: home.id };
    people.push(
      home.id,
      ...(await keys(tx, C.families, inside)),
      ...(await keys(tx, C.familyMembers, inside)),
      ...(await keys(tx, C.vulnerability, inside)),
      ...(await combinedInto(tx, home.id)),
    );
  }
  const reported = await tx.repo(C.barangayUpdates).project({ where: { barangay_id: a.barangay_id } }, ['id', 'person', 'family_id']);
  const about = reported.filter((u) => people.includes(u.person?.id ?? '') || people.includes(u.family_id ?? ''));
  return [...people, a.resident_no, ...(a.user_id ? [a.user_id] : []), ...about.map((u) => u.id)];
}

/** What belongs to a record besides the rows filed under its own id and number. */
const PARTS: Record<string, (tx: RepositoryFactory, id: string) => Promise<RecordRows | null>> = {
  // Not their requests, payments, reports and relief: each has a history of its own.
  resident: async (tx, id) => {
    const a = await tx.repo(C.residentAccounts).get(id);
    if (!a) return null;
    const by = { account_id: a.id };
    const card = await tx.repo(C.residentIds).findOne(by);
    const files = a.user_id ? await tx.repo(C.files).project({ where: { owner_user_id: a.user_id } }, ['id', 'attached_to']) : [];
    return {
      kinds: [...HOME, ...PAPERS, 'barangay_update', 'file'],
      ids: [
        ...(await homeRows(tx, a)),
        ...(await keys(tx, C.verificationSubmissions, by, 'id_scan_file_id', 'selfie_file_id')),
        ...(card ? [card.id, card.number, ...(await keys(tx, C.idScans, { resident_id: card.id }))] : []),
        ...(await keys(tx, C.walletIds, by)),
        ...(await keys(tx, C.signatures, by)),
        ...(await keys(tx, C.masterFile, by)),
        ...(await keys(tx, C.duplicateCandidates, { a_account_id: a.id }, 'ref')),
        ...(await keys(tx, C.duplicateCandidates, { b_account_id: a.id }, 'ref')),
        ...(a.user_id ? await keys(tx, C.privacyRequests, { user_id: a.user_id }, 'ref') : []),
        ...files.flatMap((f) => (ELSEWHERE.has(f.attached_to?.entity ?? '') ? [] : f.id)),
      ],
      ...(a.user_id ? { own: { user: a.user_id, kinds: [...HOME, ...PAPERS] } } : {}),
    };
  },
  household: async (tx, id) => {
    const home = await tx.repo(C.households).get(id);
    const a = home && (await tx.repo(C.residentAccounts).get(home.owner_account_id));
    if (!a) return null;
    const own = a.user_id ? { own: { user: a.user_id, kinds: HOME } } : {};
    return { kinds: [...HOME, 'barangay_update'], ids: await homeRows(tx, a), ...own };
  },
  resident_id: async (tx, id) => ({ kinds: ['id_scan'], ids: await keys(tx, C.idScans, { resident_id: id }) }),
  verification_submission: async (tx, id) => {
    const s = await tx.repo(C.verificationSubmissions).get(id);
    return { kinds: ['file'], ids: [s?.id_scan_file_id, s?.selfie_file_id].flatMap((f) => f ?? []) };
  },
  request: async (tx, id) => {
    const r = await tx.repo(C.requests).get(id);
    const chat = await tx.repo(C.requestChatMessages).project({ where: { request_id: id } }, ['photo_file_id']);
    return {
      kinds: ['payment', 'file'],
      ids: [
        ...(await keys(tx, C.payments, { request_id: id }, 'ref')),
        ...(r?.attachments ?? []).flatMap((f) => (f.replaces_file_id ? [f.file_id, f.replaces_file_id] : [f.file_id])),
        ...chat.flatMap((m) => m.photo_file_id ?? []),
      ],
    };
  },
  incident: async (tx, id) => {
    const reported = await tx.repo(C.incidents).get(id);
    const handled = await tx.repo(C.commandCases).get(id);
    const chat = await tx.repo(C.incidentChatMessages).project({ where: { incident_id: id } }, ['photo_file_id']);
    return {
      kinds: ['file'],
      ids: [
        ...(reported?.photo_file_id ? [reported.photo_file_id] : []),
        ...(handled?.retained_evidence_ids ?? []),
        ...chat.flatMap((m) => m.photo_file_id ?? []),
      ],
    };
  },
  relief_intake: async (tx, id) => ({
    kinds: ['relief_operation', 'relief_distribution_reference'],
    ids: [
      ...(await keys(tx, C.reliefOperations, { intake_id: id })),
      ...(await keys(tx, C.reliefDistributionReferences, { intake_id: id })),
    ],
  }),
  evacuation_family: async (tx, id) => ({
    kinds: ['evacuation_assistance'],
    ids: await keys(tx, C.evacuationAssistance, { aggregate_id: id }),
  }),
  evacuation_centre: async (tx, id) => {
    const settings = await keys(tx, C.centreConfigurations, { centre_id: id });
    const ids = [
      ...settings,
      ...(await keys(tx, C.readinessAssignments, { centre_id: id })),
      // One team per center and disaster: few rows, so this one is asked without an index.
      ...(await keys(tx, C.centreTeams, { centre_id: id })),
    ];
    for (const configuration_id of settings)
      ids.push(
        ...(await keys(tx, C.centreOriginalIntents, { configuration_id })),
        ...(await keys(tx, C.reviewCases, { configuration_id })),
      );
    return { kinds: ['centre_configuration', 'centre_original_intent', 'centre_review', 'readiness_assignment', 'centre_team'], ids };
  },
  // What the person may do, not what they did (that is `actor_person_id`).
  staff_user: async (tx, id) => {
    const ids: string[] = [];
    for (const spec of Object.values(ACCESS)) ids.push(...(await keys(tx, spec, { person_id: id })));
    return { kinds: Object.keys(ACCESS), ids };
  },
};

/**
 * One record by a kind and an id (or a number) its rows are filed under, and, when its whole history is asked for, under
 * what they all are.
 */
export async function findRecord(tx: RepositoryFactory, ref: Ref, whole: boolean): Promise<{ about: LogRecord; rows: RecordRows | null }> {
  const { record, hit } = (await lookUp(tx, [ref]))(ref);
  if (!whole) return { about: record, rows: null };
  // Reports of both sections are one kind in the tables above.
  const entity = record.entity === 'command_incident' ? 'incident' : record.entity;
  const parts = await PARTS[entity]?.(tx, record.id);
  return {
    about: record,
    rows: {
      kinds: [...new Set([ref.entity, entity, ...(SAME_ID[entity] ?? []), ...(parts?.kinds ?? [])])],
      ids: [...new Set([ref.id, record.id, ...(hit?.also ? [hit.also] : []), ...(parts?.ids ?? [])])],
      ...(parts?.own ? { own: parts.own } : {}),
    },
  };
}

/** Records with a number of their own, the most asked for first. A Resident ID has its resident's number. */
const NUMBERED = [
  'resident',
  'request',
  'payment',
  'incident',
  'duplicate_candidate',
  'privacy_request',
  'problem_report',
  'import',
  'resident_id',
] as const;

/** The record with this number, whatever way it was typed; null when there is none. The number itself is saved nowhere. */
export async function byNumber(tx: RepositoryFactory, typed: string): Promise<Ref | null> {
  const number = typed.trim().toUpperCase();
  for (const entity of NUMBERED) {
    const hit = (await KINDS[entity]!.find(tx, [number])).get(number);
    if (hit?.id) return { entity, id: hit.id };
  }
  // Staff write a lot's code as they like. There are few lots, and only their codes are read.
  const lots = await tx.repo(C.reliefLots).project({ order: 'desc' }, ['id', 'lot_code']);
  const lot = lots.find((l) => l.lot_code.trim().toUpperCase() === number);
  return lot ? { entity: 'relief_lot', id: lot.id } : null;
}
