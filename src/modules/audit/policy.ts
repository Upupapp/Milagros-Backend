import type { FilePurpose } from '../../data/collections.ts';

/**
 * Personal-data audit policy (round 2, item 16; Data Privacy Act, RA 10173). Which staff reads and which residents'
 * own writes leave an audit row, and which fields of an audit row's before/after are personal (stored as a field name
 * with the value withheld). personal.ts applies it; test/routes/audit-coverage.test.ts makes every route choose.
 */

/** A staff read of personal data. `id` is the route parameter holding the record id; `list` records the filter. */
export interface ReadRule {
  action: string;
  entity: string;
  id?: string;
  /** Where the answer holds the record's id: the address may name the record by its number instead. */
  at?: string;
  list?: true;
  /** A question to the same route whose answer holds nobody's data: no row. */
  unless?: (query: Record<string, unknown>) => boolean;
}

const read = (entity: string, verb = 'read', id = 'id'): ReadRule => ({ action: `${entity}.${verb}`, entity, id });
const list = (entity: string, verb = 'list'): ReadRule => ({ action: `${entity}.${verb}`, entity, list: true });

/**
 * Staff GET routes (Fastify paths without /api/v1) that read residents' personal data. A successful response leaves
 * one audit row: who (actor, viewing-as), what record (entity, entity_id), when (created_at), the route and, for a
 * list, the filter (free-text values withheld). Never the response content. A handler that already writes its own
 * read row (vulnerability, preparedness, coordination, command reporter) is not listed: the hook adds no second row.
 */
export const AUDITED_READS: Record<string, ReadRule> = {
  // Residents
  'GET /staff/residents': list('resident'),
  // The registry as Esperanza lists it (24 Nov 2026): residents and household members, with the list's filters.
  'GET /staff/registry/people': list('resident', 'registry_list'),
  'GET /staff/residents/:id/requests': read('resident', 'requests_read'),
  'GET /staff/residents/:id': { ...read('resident'), at: 'id' },
  'GET /staff/households': list('household'),
  'GET /staff/households/:id': read('household'),
  'GET /staff/households/:id/applications': read('household', 'applications_read'),
  'GET /staff/households/:id/combine': read('household', 'combine_view'),
  'GET /staff/search': list('resident', 'search'),
  'GET /staff/barangay-updates': list('barangay_update'),
  'GET /staff/barangay-updates/people': list('barangay_update', 'people_list'),
  'GET /staff/barangay-updates/families': list('barangay_update', 'families_list'),
  'GET /staff/barangay-updates/:id': read('barangay_update'),
  'GET /staff/barangay-updates/:id/proof/:fileId': read('barangay_update', 'proof_read'),
  'GET /staff/imports/:id/rows': read('import', 'rows_read'),
  'GET /staff/imports/:id/rows.csv': read('import', 'rows_download'),
  'GET /staff/duplicates': list('duplicate_candidate'),
  'GET /staff/duplicates/:id': { ...read('duplicate_candidate'), at: 'id' },
  'GET /staff/verification-queue': list('verification_submission'),
  'GET /staff/verification/:id': read('verification_submission'),
  // Notifications: the delivery log names residents to staff who may open them
  'GET /staff/delivery-log': list('delivery_log'),
  // Digital ID
  'GET /staff/resident-ids': list('resident_id'),
  'GET /staff/resident-ids/:id': { ...read('resident_id'), at: 'id' },
  'GET /staff/id-scans': list('id_scan'),
  'GET /staff/wallet-types/:key': read('wallet_id', 'type_holders_read', 'key'),
  // Dokyu and Tulong
  'GET /staff/requests': list('request'),
  'GET /staff/requests/:id': { ...read('request'), at: 'id' },
  'GET /staff/pickup': list('request', 'pickup_list'),
  'GET /staff/payouts': list('request', 'payout_list'),
  // The portal's clock asks every minute how many are unread, for every member of staff: only a number.
  'GET /staff/request-chats': { ...list('request_chat'), unless: (q) => q['count_only'] === '1' },
  'GET /staff/requests/:id/chat': { ...read('request', 'chat_read'), at: 'request.request_id' },
  'GET /staff/payments': list('payment'),
  'GET /staff/payments/:id': { ...read('payment'), at: 'id' },
  // Sakuna: incident reports, evacuees, relief, damage and alert audiences with names
  'GET /staff/incidents': list('incident'),
  'GET /staff/incidents/:id': { ...read('incident'), at: 'id' },
  'GET /staff/incidents/:id/photo': read('incident', 'photo_read'),
  'GET /staff/incident-register': list('incident', 'register_list'),
  'GET /staff/command-incidents/:id/chat': read('command_incident', 'chat_read'),
  'GET /staff/disasters/:id/evacuee-records': read('disaster', 'evacuee_records_read'),
  'GET /staff/disasters/:id/casualties': read('disaster', 'casualties_read'),
  'GET /staff/casualties/:id/history': read('casualty', 'history_read'),
  'GET /staff/evacuation-family-identities': list('family', 'evacuation_identity_list'),
  'GET /staff/evacuation-family-identities/:id': read('family', 'evacuation_identity_read'),
  'GET /staff/evacuation-families': list('evacuation_family'),
  'GET /staff/evacuation-families/:id': read('evacuation_family'),
  'GET /staff/evacuation-families/:id/history': read('evacuation_family', 'history_read'),
  'GET /staff/evacuation-families/:id/assistance': read('evacuation_family', 'assistance_read'),
  'GET /staff/evacuation-families/:id/assistance-requests': read('evacuation_family', 'assistance_requests_read'),
  'GET /staff/evacuation-assistance-requests': list('evacuation_family', 'assistance_requests_list'),
  'GET /staff/evacuation-assistance/:id/history': read('evacuation_assistance', 'history_read'),
  'GET /staff/evacuation-planning/sources/:id': read('evacuation_planning_source'),
  'GET /staff/normal-arrival/aggregates/:id': read('evacuation_family', 'arrival_read'),
  'GET /staff/normal-arrival/aggregates/:id/options': read('evacuation_family', 'arrival_options_read'),
  'GET /staff/normal-checkout/families/:id': read('evacuation_family', 'checkout_read'),
  'GET /staff/normal-checkout/families/:id/source-options': read('evacuation_family', 'checkout_options_read'),
  'GET /staff/normal-transfer/families/:id': read('evacuation_family', 'transfer_read'),
  'GET /staff/normal-transfer/families/:id/options': read('evacuation_family', 'transfer_options_read'),
  'GET /staff/normal-transfer/receiving-inbox': list('evacuation_family', 'transfer_inbox_list'),
  // Both name the people inside the center and their families (16 Dec 2026).
  'GET /staff/centre-readiness/:id': read('centre_readiness'),
  'GET /staff/centre-readiness-commands/:id': read('centre_readiness', 'command_read'),
  'GET /staff/synthetic-arrivals/families': list('family', 'synthetic_arrival_list'),
  'GET /staff/synthetic-arrivals/families/:id': read('family', 'synthetic_arrival_read'),
  'GET /staff/synthetic-checkouts/families': list('evacuation_family', 'synthetic_checkout_list'),
  'GET /staff/synthetic-checkouts/families/:id': read('evacuation_family', 'synthetic_checkout_read'),
  'GET /staff/command-incidents/:id/admission': read('command_incident', 'admission_read'),
  'GET /staff/relief-lists/:id': read('relief_list', 'families_read'),
  'GET /staff/relief-lists/:id/families-to-add': list('family', 'relief_search_list'),
  'GET /staff/relief-list-families/:id': read('relief_list_family'),
  'GET /staff/relief-intakes': list('relief_intake'),
  'GET /staff/relief-intakes/:id': read('relief_intake'),
  'GET /staff/damage-barangays/:id/families': read('barangay', 'damage_families_read'),
  'GET /staff/alert-communities/:id/members': read('alert_community', 'members_read'),
  'GET /staff/alert-communities/:id/candidates': read('alert_community', 'candidates_read'),
  'GET /staff/alert-target-accounts/:userId': read('resident_user', 'alert_target_read', 'userId'),
  // Support: privacy requests (their data copies open only for the resident) and problem reports
  'GET /staff/privacy-requests': list('privacy_request'),
  'GET /staff/privacy-requests/:id': { ...read('privacy_request'), at: 'id' },
  'GET /staff/privacy-requests/residents': list('resident', 'privacy_search'),
  'GET /staff/problem-reports': list('problem_report'),
  'GET /staff/problem-reports/:id': { ...read('problem_report'), at: 'id' },
};

/** File purposes that hold a resident's personal data: a staff signed-URL issuance for one is audited (files/routes.ts). */
export const PERSONAL_FILE_PURPOSES: ReadonlySet<FilePurpose> = new Set<FilePurpose>([
  'id_scan',
  'selfie',
  'profile_photo',
  'requirement',
  'wallet_front',
  'wallet_back',
  'signature',
  'incident_photo',
  'chat_photo',
  'output_document',
  'privacy_export',
  'command_citizen_evidence',
  'barangay_update_proof',
]);

/** A record that the signed-in resident has one of (their newest verification), so nothing in the address names it. */
export type OwnRecord = 'account' | 'household' | 'needs' | 'verification';

/**
 * A resident's own write. `id`: `:param` for a route parameter, or a dotted path into the JSON response; `own` instead,
 * when neither names the record. `when` decides from the response whether this write is audited (uploads: personal
 * purposes only). `detail` adds non-personal enumerations (a purpose, a type, a service key). The row stores field NAMES
 * sent, never values.
 */
export interface WriteRule {
  action: string;
  entity: string;
  id?: string;
  own?: OwnRecord;
  /** Like `id`: which family member, for a change that belongs to the household. */
  member?: string;
  /** Registration: the new resident's user id is in the response (the caller is still a guest). */
  actorFrom?: string;
  when?: (res: unknown) => boolean;
  detail?: (body: unknown, res: unknown) => Record<string, string | null>;
}

/** The value at a dotted path of a JSON response (`me.user.id`). */
export const responseAt = (v: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const w = (entity: string, verb: string, id: string | Partial<WriteRule>, extra: Partial<WriteRule> = {}): WriteRule => ({
  action: `${entity}.${verb}`,
  entity,
  ...(typeof id === 'string' ? { id } : id),
  ...extra,
});

/** Residents' own writes (citizen app) that change personal data or create records about them. */
export const AUDITED_WRITES: Record<string, WriteRule> = {
  'POST /citizen/register': w('resident', 'register', 'me.account.id', { actorFrom: 'me.user.id' }),
  'PATCH /citizen/profile': w('resident', 'profile_update', 'account.id'),
  'POST /citizen/profile/mobile/verified': w('resident', 'mobile_change', 'account.id'),
  'PUT /citizen/profile/photo': w('resident', 'photo_set', { own: 'account' }),
  'DELETE /citizen/profile/photo': w('resident', 'photo_remove', { own: 'account' }),
  'PUT /citizen/household': w('household', 'update', { own: 'household' }),
  'POST /citizen/family-members': w('household', 'member_add', { own: 'household', member: 'individualId' }),
  'PATCH /citizen/family-members/:id': w('household', 'member_update', { own: 'household', member: ':id' }),
  'DELETE /citizen/family-members/:id': w('household', 'member_remove', { own: 'household', member: ':id' }),
  'PATCH /citizen/household/vulnerability': w('family_vulnerability', 'update', { own: 'needs' }),
  'POST /citizen/verification': w('verification_submission', 'submit', { own: 'verification' }),
  'POST /citizen/verification/respond': w('verification_submission', 'respond', { own: 'verification' }),
  'POST /citizen/duplicates/:id/resolve': w('duplicate_candidate', 'answer', ':id'),
  'POST /citizen/master-file': w('master_file', 'add', 'id'),
  'DELETE /citizen/master-file/:id': w('master_file', 'remove', ':id'),
  'POST /citizen/wallet': w('wallet_id', 'add', 'id'),
  'PATCH /citizen/wallet/:id': w('wallet_id', 'update', ':id'),
  'DELETE /citizen/wallet/:id': w('wallet_id', 'remove', ':id'),
  'PUT /citizen/signature': w('signature', 'set', { own: 'account' }),
  'DELETE /citizen/signature': w('signature', 'remove', { own: 'account' }),
  'POST /files': w('file', 'upload', 'id', {
    when: (res) => PERSONAL_FILE_PURPOSES.has(responseAt(res, 'purpose') as FilePurpose),
    detail: (_b, res) => ({ purpose: str(responseAt(res, 'purpose')) }),
  }),
  'POST /citizen/requests': w('request', 'create', 'id', { detail: (b) => ({ service_key: str(responseAt(b, 'service_key')) }) }),
  'POST /citizen/requests/:id/cancel': w('request', 'withdraw', ':id'),
  'POST /citizen/requests/:id/appeal': w('request', 'appeal', ':id'),
  'POST /citizen/requests/:id/requirements/:flagId/replace': w('request', 'requirement_replace', ':id'),
  'PUT /citizen/requests/:id/details': w('request', 'details_correct', ':id'),
  'POST /citizen/requests/:id/resubmit': w('request', 'resubmit', ':id'),
  'POST /citizen/command-reports': w('command_incident', 'report', 'id'),
  'POST /citizen/incidents': w('incident', 'report', 'id'),
  'POST /citizen/own-evacuation/assistance-requests': w('evacuation_family', 'assistance_request', 'aggregate_id'),
  'POST /citizen/own-relief-drafts': w('relief_request', 'draft_create', 'entity_id'),
  'PATCH /citizen/own-relief-drafts/:id': w('relief_request', 'draft_update', ':id'),
  'POST /citizen/own-relief-drafts/:id/submit': w('relief_request', 'draft_submit', ':id'),
  'POST /citizen/relief-intakes': w('relief_intake', 'create', 'current.id'),
  'PATCH /citizen/relief-intakes/:id': w('relief_intake', 'update', ':id'),
  'POST /citizen/relief-intakes/:id/submit': w('relief_intake', 'submit', ':id'),
  'POST /citizen/relief-intakes/:id/appeal': w('relief_intake', 'appeal', ':id'),
  'POST /citizen/own-relief-intakes/:id/distribution-reference': w('relief_intake', 'distribution_reference', ':id'),
  'POST /citizen/problem-reports': w('problem_report', 'create', 'id'),
  'POST /citizen/problem-reports/:id/messages': w('problem_report', 'write_back', ':id'),
  'POST /citizen/privacy-requests': w('privacy_request', 'create', 'id', { detail: (b) => ({ type: str(responseAt(b, 'type')) }) }),
  'DELETE /citizen/account': w('privacy_request', 'account_deletion', 'id'),
};

const LOOKS: ReadonlySet<string> = new Set([
  'resident.search',
  'resident.privacy_search',
  'relief_qr.resolve',
  'resident_id.scan',
  'view_as.start',
]);
/** Ends like a look, but staff put a family on the waiting list. */
const NOT_LOOKS: ReadonlySet<string> = new Set(['relief_decision.waiting_list']);
/**
 * Whether a row only says that somebody looked, and nothing changed (26 Dec 2026). The portal sorts by the same rule
 * (core/audit-labels.ts `isView`): change both.
 */
export function isLook(action: string): boolean {
  if (LOOKS.has(action)) return true;
  if (NOT_LOOKS.has(action)) return false;
  const last = action.split('.').at(-1) ?? '';
  return /(?:^|_)(?:list|read|reads|lookup)$/.test(last) || last === 'url_issue';
}

/** List filters whose values are free text (a name, a number typed into search): the key is kept, the value withheld. */
export const FREE_TEXT_FILTERS: ReadonlySet<string> = new Set(['q', 'query', 'search', 'number', 'prepared_for']);
/** Request-body keys that are bookkeeping, not fields of the record. */
export const BOOKKEEPING_FIELDS: ReadonlySet<string> = new Set([
  'client_uuid',
  'expected_version',
  'expected_intake_version',
  'attempt_id',
  'contract',
]);

/** Stored instead of a personal value in a new audit row (the field name stays). */
export const WITHHELD = '[withheld]';

/** Fields that are personal data in any audit row: names, birth, contact, address, civil and ID details. */
const PERSONAL_FIELDS = [
  'first_name',
  'middle_name',
  'last_name',
  'maiden_name',
  'suffix',
  'full_name',
  'firstName',
  'middleName',
  'lastName',
  'fullName',
  'birthdate',
  'birth_date',
  'birthDate',
  'place_of_birth',
  'civil_status',
  'civilStatus',
  'mobile',
  'mobile_number',
  'complete_address',
  'occupation',
  'educational_attainment',
  'education',
  'school_name',
  'year_or_grade_level',
  'degree_program_or_course',
  'last_school_average_grade',
  'community_involvement',
  'post_graduation_plans',
  'rsbsa_no',
  'fishr_no',
  'rsbsaNo',
  'fishrNo',
  'four_ps_since',
  'fourPsSince',
  'id_number',
  'idNumber',
  'name_on_id',
  'nameOnId',
  'holder_name',
  'applicant_name',
  'applicantName',
  'reporter_name',
  'emergency_contact',
  'strokes',
  'deceased_on',
  'moved_out_on',
  'moved_to',
  'deceasedOn',
  'movedOutOn',
  'movedTo',
];

/**
 * Further fields that are personal only on a record about a resident (on an office, a centre or a staff account the
 * same key is LGU data: an office's phone, a centre's address, an office head from the LGU website, a staff role name).
 */
const RESIDENT_RECORD_FIELDS = [
  'name',
  'display_name',
  'head_name',
  'email',
  'phone',
  'address',
  'purok',
  'sitio_purok',
  'age',
  'sex',
  'classes',
  'is_senior_citizen',
  'is_pwd',
  'is_solo_parent',
  'is_voter',
  'is_four_ps_beneficiary',
  'is_farmer',
  'is_fisherfolk',
  'details',
  'description',
  'text',
  'message',
  'grounds',
  'citizen_remarks',
  'form_fields',
  'contact',
  'answers',
  'lat',
  'lng',
  'landmark',
  'sitio',
  // What a resident reported, as sent and as staff corrected it (Command & response).
  'intake',
  'assessment',
  // Whether a family member needs this help (its `status` says so).
  'medical',
  'mobility',
  'assisted',
];

/**
 * What keeps its value on a record about a resident (26 Dec 2026): which record it is, how far it is, LGU names, and the
 * record's own numbers, days and amounts. Every other value is withheld, so a new field is private until it is named
 * here. Until then each private field had to be named, and the ones nobody had thought of went to everybody with the
 * Audit log: a family's health needs and income, who collected a document, who received relief.
 */
const KEPT_ON_RESIDENT_RECORDS: ReadonlySet<string> = new Set([
  // Which record, and which of its fields
  'route',
  'entity',
  'fields',
  'changed',
  'ref',
  'reference',
  'reference_no',
  'record_ref',
  'refund_ref',
  'or_number',
  'number',
  'request',
  'resident',
  'resident_no',
  'residentNo',
  'key',
  'namespace',
  // How far it is, and what was decided
  // (`because`: a code, `account_off` or `access_changed`, when a request went back to the list by itself)
  'because',
  'status',
  'account_status',
  'legacy_status',
  'receiving_status',
  'queue',
  'stage',
  'state',
  'phase',
  'kind',
  'type',
  'purpose',
  'form',
  'method',
  'id_checked',
  'decision',
  'disposition',
  'resolution',
  'outcome',
  'result',
  'reason_code',
  'code',
  'blocked',
  'active',
  'from',
  'has_photo',
  'mobileSource',
  'removed_source',
  'received_via',
  'registration_channel',
  // LGU names: places, programs, stock, requirements, and the staff member who has it or did it
  'barangay',
  'service_key',
  'program_key',
  'program_label',
  'item_label',
  'lot_label',
  'unit_code',
  'received',
  'claimed_by',
  'released_by',
  'decided_by',
  'by',
  // Numbers, amounts and days of the record itself
  'attempt',
  'generation',
  'fee',
  'on_hand',
  'reserved',
  'quarantined',
  'available',
  'stock_effect',
  'date',
  'valid_until',
  'eligible_from',
  'expires_on',
  'matched',
  'discrepancies',
  'selected_count',
  'rows',
  'row_no',
  'created',
  'linked',
  'duplicate',
  'failed',
  'skipped',
  'removed',
  'merged',
]);
/** Record ids, versions, amounts and quantities go by the end of their name. */
const KEPT_ENDING = /(?:^|_)(?:id|ids|version|revision|centavos|quantity)$|[a-z]Id$/;
const INSTANT = /^\d{4}-\d\d-\d\dT/;
export const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
/** Whether somebody was born, died or moved is private as well. */
const HIDDEN_KIND = 'barangay_update';

/**
 * What staff wrote in their own words when they decided about a resident. The row keeps it (owner, 19 Nov 2026: the audit
 * row says why a mobile number was removed), and only people who may read residents' records are sent it.
 */
const STAFF_WORDS: ReadonlySet<string> = new Set([
  'reason',
  'remarks',
  'note',
  'reply',
  'decision_reason',
  'correction_reason',
  'citizen_reason',
  'close_reason',
  'finish_note',
]);

/** Audit entities that are records about a resident (their household, requests, reports, IDs, evacuation, relief). */
const RESIDENT_ENTITIES: ReadonlySet<string> = new Set([
  'resident',
  'resident_account',
  'resident_user',
  'individual_photo',
  'household',
  'family',
  'family_vulnerability',
  'verification_submission',
  'duplicate_candidate',
  'resident_id',
  'id_scan',
  'verified_resident_qr',
  'wallet_id',
  'signature',
  'master_file',
  'privacy_request',
  'problem_report',
  'request',
  'request_chat',
  'payment',
  'incident',
  'incident_chat',
  'command_incident',
  'evacuation_family',
  'evacuation_assistance',
  'evacuation_planning_source',
  'relief_intake',
  'relief_request',
  'relief_operation',
  'relief_distribution_reference',
  'barangay_update',
  'alert_membership',
  'file',
  // Not about one resident, but their rows can name one: an imported file, a note on a payment that doesn't match.
  'import',
  'reconciliation',
]);

const ANY_RECORD = new Set(PERSONAL_FIELDS);
const RESIDENT_RECORD = new Set([...PERSONAL_FIELDS, ...RESIDENT_RECORD_FIELDS]);

/** Whether `v` keeps its value under this name on a record about a resident (see KEPT_ON_RESIDENT_RECORDS). */
const kept = (entity: string, key: string, v: unknown): boolean =>
  (KEPT_ON_RESIDENT_RECORDS.has(key) && !(key === 'kind' && entity === HIDDEN_KIND)) ||
  KEPT_ENDING.test(key) ||
  (typeof v === 'string' && ((key.endsWith('_at') && INSTANT.test(v)) || (key === 'head' && UUID.test(v))));

/**
 * Item 16 (3): a copy of an audit before/after with personal values withheld. Keys, record ids, statuses, versions and
 * other non-personal values are kept, so the row still says which fields changed on which record. Null and empty
 * values are kept (they reveal no data).
 *
 * Applied twice: when a row is written, and again when it is sent (26 Dec 2026), so that rows written under an older,
 * shorter list come out clean too; the stored row stays as it is. `words: false` leaves out what staff wrote in their own
 * words about a resident.
 */
export function minimise(entity: string, value: unknown, words = true): unknown {
  const about = RESIDENT_ENTITIES.has(entity);
  const personal = about ? RESIDENT_RECORD : ANY_RECORD;
  /** `strict`: a record about a resident, where only what is named keeps its value. A list's filter is about nobody. */
  const walk = (v: unknown, key: string, strict: boolean, depth: number): unknown => {
    if (v === null || v === undefined || v === '') return v;
    if (typeof v !== 'object') {
      if (strict && !kept(entity, key, v) && !(words && STAFF_WORDS.has(key))) return WITHHELD;
      // The words somebody searched for before a download of the registry (a resident's name, a number).
      return entity === 'registry_export' && typeof v === 'string' && v.startsWith('Search "') ? 'Search used' : v;
    }
    if (depth > 8) return strict ? WITHHELD : v;
    // A list inside a list has no names to go by: [["Date of birth", "1990-01-02"], …] on a double account.
    if (Array.isArray(v)) return v.map((x) => (strict && Array.isArray(x) ? WITHHELD : walk(x, key, strict, depth + 1)));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      // How many records of each kind went with an account ("emergency_contacts: 1") says nothing about the resident.
      if (key === 'erased' && typeof x === 'number') {
        out[k] = x;
        continue;
      }
      const hide = personal.has(k) || (key === 'filter' && FREE_TEXT_FILTERS.has(k));
      out[k] = hide && x !== null && x !== undefined && x !== '' ? WITHHELD : walk(x, k, strict && k !== 'filter', depth + 1);
    }
    return out;
  };
  return walk(value, '', about, 0);
}
