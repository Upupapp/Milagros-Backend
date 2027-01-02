import type { ReferenceData, QrOriginal } from '../modules/relief-qr/schemas.ts';
import type { LinkDataType } from '../modules/command/admission-schemas.ts';
import type { SourceData as PlanningSourceData } from '../modules/evacuation-planning/schemas.ts';
import type {
  TrustData,
  CaseData,
  DecisionData,
  LineageData,
  ProvenanceData,
  CommandData,
  EventData as ReviewEventData,
} from '../modules/centre-review/schemas.ts';
import type * as CheckoutSchemas from '../modules/synthetic-checkouts/schemas.ts';
import type {
  SourceData as ArrivalSourceData,
  CounterData as ArrivalCounterData,
  DraftData as ArrivalDraftData,
  CommandData as ArrivalCommandData,
  CohortData as ArrivalCohortData,
  EventData as ArrivalEventData,
} from '../modules/synthetic-arrivals/schemas.ts';
import type { ImportTicket, ImportResult } from '../modules/centres/import-schemas.ts';
interface CentreImportJobRow extends Row {
  actor_user_id: string;
  acting_person_id: string;
  source_digest: string;
  result_expires_at: string;
}
interface CentreImportRow extends Row {
  job_id: string;
  row_key: string;
  actor_user_id: string;
  client_uuid: string;
  digest: string;
  ticket: ImportTicket;
  result: ImportResult;
}
import type { ContactState, ReceiptType as DirectoryReceipt, AccessType as DirectoryAccess } from '../modules/coordination/schemas.ts';
interface DirectoryCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  digest: string;
  contact_id: string;
  result: DirectoryReceipt;
}
interface DirectoryHistoryRow extends Row {
  contact_id: string;
  action: string;
  actor_user_id: string;
  recorded_at: string;
  reason: string | null;
  snapshot: HotlineRow;
}
interface DirectoryAccessRow extends Row, DirectoryAccess {
  person_id: string;
}
interface ReviewTrustRow extends Row, z.infer<typeof TrustData> {}
interface ReviewCaseRow extends Row, z.infer<typeof CaseData> {}
interface ReviewDecisionRow extends Row, z.infer<typeof DecisionData> {}
interface ReviewLineageRow extends Row, z.infer<typeof LineageData> {}
interface ReviewProvenanceRow extends Row, z.infer<typeof ProvenanceData> {}
interface ReviewCommandRow extends Row, z.infer<typeof CommandData> {}
interface ReviewEventRow extends Row, z.infer<typeof ReviewEventData> {}
interface PlanningSourceRow extends Row, z.infer<typeof PlanningSourceData> {}
import type {
  StateType as PhysicalState,
  OriginalType as PhysicalOriginal,
  KindType as PhysicalKind,
} from '../modules/relief-physical/schemas.ts';
import { defineCollection, type Row } from '../ports/repository.ts';
import type { z } from 'zod';
import type { CentreState, ReceiptData as CentreReceipt } from '../modules/centres/schemas.ts';
import type { ConfigDataType, ConfigRow, ReceiptType as ConfigReceipt } from '../modules/centre-config/schemas.ts';
import type { IntentData, LinkData, EventData } from '../modules/centre-originals/schemas.ts';
import type {
  AssignmentType as ReadinessAssignment,
  DeclarationType as ReadinessDeclaration,
  CounterType as ReadinessCounter,
  ReceiptType as ReadinessReceipt,
} from '../modules/centre-readiness/schemas.ts';
import type { SelectionType as ArrivalSelection, OriginalType as ArrivalOriginal } from '../modules/normal-arrival/schemas.ts';
import type {
  SelectionType as CheckoutSelection,
  OriginalType as CheckoutOriginal,
  DepartureType,
} from '../modules/normal-checkout/schemas.ts';
import type { SelectionType as TransferSelection, OriginalType as TransferOriginal } from '../modules/normal-transfer/schemas.ts';
interface CentreCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  digest: string;
  centre_id: string;
  result: CentreReceipt;
}
interface CentreHistoryRow extends Row {
  centre_id: string;
  action: string;
  actor_user_id: string;
  snapshot: EvacuationCentreRow;
}
interface CentreConfigurationRow extends Row, ConfigDataType {}
interface CentreConfigCommandRow extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  digest: string;
  configuration_id: string;
  action: string;
  result: ConfigReceipt;
}
interface CentreConfigHistoryRow extends Row {
  configuration_id: string;
  action: string;
  actor_user_id: string;
  snapshot: ConfigRow;
}
interface CentreConfigRefRow extends Row {
  resource_id: string;
  configuration_id: string;
  kind: string;
}
interface OriginalIntentRow extends Row, z.infer<typeof IntentData> {}
interface OriginalLinkRow extends Row, z.infer<typeof LinkData> {}
interface OriginalEventRow extends Row, z.infer<typeof EventData> {}
interface ReadinessCommand extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  centre_id: string;
  kind: ReadinessReceipt['kind'];
  digest: string;
  required_actions: string[];
  required_role: 'prepare' | 'approve' | 'assign';
  result: ReadinessReceipt;
}
interface ReadinessHistory extends Row {
  centre_id: string;
  action: string;
  actor_user_id: string;
  acting_person_id: string;
  snapshot: ReadinessDeclaration;
}
interface NormalArrivalCommand extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  aggregate_id: string;
  kind: ArrivalOriginal['kind'];
  digest: string;
  original: ArrivalOriginal;
}
interface NormalArrivalDraft extends Row {
  draft_id: string;
  aggregate_id: string;
  actor_user_id: string;
  acting_person_id: string;
  draft_version: number;
  selection: ArrivalSelection;
  selection_hash: string;
}
interface NormalCheckoutCommand extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  aggregate_id: string;
  kind: CheckoutOriginal['kind'];
  digest: string;
  original: CheckoutOriginal;
}
interface NormalCheckoutDraft extends Row {
  draft_id: string;
  aggregate_id: string;
  actor_user_id: string;
  acting_person_id: string;
  draft_version: number;
  selection: CheckoutSelection;
  departure: DepartureType;
  selection_hash: string;
}
interface NormalTransferCommand extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  aggregate_id: string;
  kind: TransferOriginal['kind'];
  digest: string;
  original: TransferOriginal;
}
interface NormalTransferDraft extends Row {
  draft_id: string;
  aggregate_id: string;
  actor_user_id: string;
  acting_person_id: string;
  draft_version: number;
  selection: TransferSelection;
  selection_hash: string;
}
/** Read-only collision/exclusion markers for prior imported protocols; no synthetic routes enabled. */

import type { HeadData, Material as ReliefPolicy, OperationData } from '../modules/relief-rules/schemas.ts';
import type * as CoverageSchemas from '../modules/relief-coverage/schemas.ts';
interface CoverageScopeRow extends Row {
  scope_key: string;
  scope: z.infer<typeof CoverageSchemas.Scope>;
  membership_keys: string[];
  generation_sequence: number;
}
interface CoverageEntryRow extends Row {
  scope_id: string;
  barangay_id: string;
  office_id: string;
  source_snapshot: z.infer<typeof CoverageSchemas.Source>;
  entry: z.infer<typeof CoverageSchemas.Entry>;
}
interface CoverageEntryMemberRow extends Row {
  entry_id: string;
  member_key: string;
  program_key: string;
  cycle_id: string;
  item_id: string;
}
interface CoverageReviewRow extends Row {
  scope_id: string;
  reference: string;
  review: z.infer<typeof CoverageSchemas.Review>;
}
interface CoverageCommandRow extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  namespace: string;
  kind: string;
  intake_id: string;
  digest: string;
  authorization: { program_key: string; barangay_id: string; office_id: string; centre_ids: string[] };
  original: z.infer<typeof CoverageSchemas.Original> | z.infer<typeof CoverageSchemas.DecisionOriginal>;
}
interface CoverageClaimRow extends Row {
  scope_id: string;
  intake_id: string;
  program_key: string;
  claim: z.infer<typeof CoverageSchemas.Claim>;
  /** The family's head at the approval, as a hash (relief-coverage/recipient.ts); absent on approvals before 25 Dec 2026. */
  approved_head?: string;
  /** Handed out from a list (S9): no request stands behind it, and `intake_id` is the hand-out's number. */
  list_id?: string;
}
interface CoverageClaimMemberRow extends Row {
  claim_id: string;
  member_key: string;
  program_key: string;
  cycle_id: string;
  item_id: string;
}
interface ReliefDecisionRow extends Row {
  intake_id: string;
  decision: z.infer<typeof CoverageSchemas.ManualDecision>;
  /** Relief plan 4.8: the decline an appeal's decision replaced. */
  earlier?: z.infer<typeof CoverageSchemas.ManualDecision>[];
}
interface RuleCommandRow extends Row {
  actor_user_id: string;
  acting_person_id: string;
  client_uuid: string;
  namespace: string;
  kind: string;
  resource_id: string;
  digest: string;
  result: unknown;
}
interface RuleHistoryRow extends Row {
  program_key: string;
  record_id: string;
  record_version: number;
  action: 'save_draft' | 'publish' | 'revoke';
  actor: { user_id: string; person_id: string };
  actor_label: string;
  recorded_at: string;
  draft_version: number | null;
  publication_revision: number | null;
}
interface RulePublicationRow extends Row {
  program_key: string;
  revision: number;
  material: NonNullable<HeadData['active']>;
}
import type { IntakeData, AssignmentData } from '../modules/relief-intake/schemas.ts';
interface IntakeCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  namespace: string;
  kind: string;
  resource_id: string;
  acting_person_id: string | null;
  digest: string;
  result: unknown;
}
interface IntakeHistoryRow extends Row {
  intake_id: string;
  intake_version: number;
  stage: IntakeData['stage'];
  recorded_at: string;
  actor_user_id: string;
  acting_person_id: string | null;
}
interface IntakeAssignmentHistoryRow extends Row {
  assignment_id: string;
  assignment_version: number;
  actor_user_id: string;
  acting_person_id: string;
  snapshot: AssignmentData;
}
import type {
  WarehouseRow as ReliefWarehouse,
  ItemRow as ReliefItem,
  CycleRow as ReliefCycle,
  LotRow as ReliefLot,
  RequestRow as ReliefRequest,
  ReceiptType as ReliefReceipt,
} from '../modules/relief/schemas.ts';
import type { StockOriginalType, StockMovementData } from '../modules/relief/stock-schemas.ts';
import type { ReviewType as ReliefReview } from '../modules/relief/review-schemas.ts';
interface ReliefCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  digest: string;
  resource_kind: ReliefReceipt['kind'] | StockOriginalType['kind'] | 'request_review' | 'distribution_reference';
  resource_id: string;
  result: ReliefReceipt | StockOriginalType | ReliefReview | QrOriginal;
}
type ReliefStockMovementRow = Row & StockMovementData;
interface ReliefAccessRow extends Row {
  person_id: string;
  office_ids: string[];
  warehouse_ids: string[];
}
interface ReliefHistoryRow extends Row {
  request_id: string;
  action: string;
  actor_user_id: string;
  recorded_at: string;
  snapshot: ReliefRequest;
}
import type {
  AggregateData as EvacuationData,
  DraftRow as EvacuationDraft,
  AssistanceRow as EvacuationAssistance,
} from '../modules/evacuees/schemas.ts';
export interface EvacuationRow extends Row, EvacuationData {}
interface EvacuationAccessRow extends Row {
  person_id: string;
  office_ids: string[];
  receiving_centre_ids: string[];
}
interface EvacuationMemberRow extends Row {
  member_id: string;
  identity_key: string;
  aggregate_id: string;
  family_id: string;
  state: 'present' | 'in_transit' | 'departed';
  centre_id: string | null;
  room_id: string | null;
}
interface EvacuationCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  digest: string;
  aggregate_id: string;
  result: unknown;
}
interface EvacuationHistoryRow extends Row {
  aggregate_id: string;
  action: string;
  actor_user_id: string;
  acting_person_id: string;
  snapshot: EvacuationRow;
  detail: { member_ids: string[]; destination: string; follow_up: string; transfer_id: string | null } | null;
}
interface EvacuationAssistanceHistoryRow extends Row {
  aggregate_id: string;
  assistance_id: string;
  snapshot: EvacuationAssistance;
  actor_user_id: string;
}
interface EvacuationRequestRow extends Row {
  aggregate_id: string;
  owner_user_id: string;
  request: string;
  state: 'requested';
}
import type { StatusKind } from '../modules/reference/data.ts';
import type { VulnerabilityDataType } from '../modules/residents/vulnerability-schemas.ts';
import type { AssessmentDataType, ChecklistDataType } from '../modules/preparedness/schemas.ts';
import type { AssessmentDataType as DamageData, EventDataType as DamageEventData } from '../modules/damage/schemas.ts';
import type { ReportDataType, ImprovementDataType } from '../modules/executive/schemas.ts';
import type { CaseDataType, ResourceDataType, AssignmentDataType, HandoffDataType } from '../modules/command/schemas.ts';
import type {
  AlertDataType,
  CommunityDataType,
  MembershipDataType,
  OutreachDataType,
  FollowupDataType,
  DeliveryDataType,
} from '../modules/alerts/schemas.ts';
export interface AlertRow extends Row, AlertDataType {}
export interface AlertCommunityRow extends Row, CommunityDataType {}
export interface AlertMembershipRow extends Row, MembershipDataType {}
interface AlertOutreachRow extends Row, OutreachDataType {}
export interface AlertFollowupRow extends Row, FollowupDataType {}
export interface AlertDeliveryRow extends Row, DeliveryDataType {
  /** On a `SHARED_PHONE` row: the resident with the same number who was to be texted instead. Not in any reply. */
  shared_with?: string | null;
}
interface AlertAccessRow extends Row {
  person_id: string;
  office_ids: string[];
}
interface AlertTargetHistoryRow extends Row {
  target_id: string;
  kind: 'community' | 'membership';
  office_id: string;
  barangay_id: string;
  actor_user_id: string;
  acting_person_id: string;
  recorded_at: string;
  snapshot: AlertCommunityRow | AlertMembershipRow;
}
interface AlertCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
  kind: string;
  result: unknown;
}
interface AlertHistoryRow extends Row {
  advisory_id: string;
  action: string;
  reason: string;
  actor_user_id: string;
  acting_person_id: string;
  recorded_at: string;
  snapshot: AlertRow;
}
interface AlertAreaRow extends Row {
  advisory_id: string;
  office_id: string;
  barangay_id: string;
}
interface AlertReceiptRow extends Row {
  provider: 'sandbox';
  event_id: string;
  payload_hash: string;
  delivery_id: string;
  attempt_id: string;
  provider_ref: string;
  state: 'provider_accepted' | 'provider_delivered' | 'failed';
  occurred_at: string;
  recorded_at: string;
  error: string | null;
  retry_safe: boolean;
  applied: boolean;
  reason: string;
}
interface AlertDeliveryHistoryRow extends Row {
  delivery_id: string;
  attempt_id: string;
  recorded_at: string;
  action: string;
  snapshot: AlertDeliveryRow;
}
/** BE-24 (owner, 19 Nov 2026): one resident an advisory reached when it was published (the publication's recipient snapshot). */
interface AlertRecipientRow extends Row {
  advisory_id: string;
  content_revision: number;
  user_id: string;
  community_ids: string[];
  published_at: string;
}
interface AlertLegacySourceRow extends Row {
  advisory_id: string;
  source: AdvisoryRow;
  recorded_at: string;
  actor_user_id: string;
}
interface AlertFollowupHistoryRow extends Row {
  followup_id: string;
  advisory_id: string;
  recorded_at: string;
  actor_user_id: string;
  acting_person_id: string;
  snapshot: AlertFollowupRow;
}
export interface CommandCaseRow extends Row, CaseDataType {}
export interface CommandResourceRow extends Row, ResourceDataType {}
interface CommandAssignmentRow extends Row, AssignmentDataType {}
interface CommandHandoffRow extends Row, HandoffDataType {}
export interface CommandAdmissionRow extends Row, LinkDataType {}
interface CommandAdmissionClaim extends Row {
  source_key: string;
  member_id: string;
  incident_id: string;
  transport_history_id: string;
}
interface CommandAdmissionReview extends Row {
  incident_id: string;
  link_revision: number;
  by_label: string;
  actor_user_id: string;
  recorded_at: string;
}
interface CommandAccessRow extends Row {
  person_id: string;
  office_ids: string[];
  event_ids?: string[] | null;
}
interface CommandCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
  result_kind: 'case' | 'resource';
  result: CommandCaseRow | CommandResourceRow;
}
/**
 * Improvements (14 Dec 2026): when staff first opened a report while it was still Submitted (received), so the resident's
 * app can say it has been seen. One row per incident, written once; never the person who opened it.
 */
export interface CommandSeenRow extends Row {
  incident_id: string;
  office_id: string;
  seen_at: string;
}
interface CommandHistoryRow extends Row {
  event_snapshot?: { id: string; version: number; label: string } | null;
  incident_id: string;
  actor_user_id: string;
  acting_person_id: string;
  occurred_at: string;
  recorded_at: string;
  action: string;
  source: string;
  snapshot: CommandCaseRow;
}
interface CommandResourceHistoryRow extends Row {
  resource_id: string;
  actor_user_id: string;
  acting_person_id: string;
  recorded_at: string;
  action: string;
  snapshot: CommandResourceRow;
}
interface CommandPersonReservationRow extends Row {
  person_id: string;
  incident_id: string;
  assignment_id: string;
}
interface CommandResourceAreaRow extends Row {
  resource_id: string;
  office_id: string;
  barangay_id: string;
}
export interface DisasterReportRow extends Row, ReportDataType {}
export interface ImprovementRow extends Row, ImprovementDataType {}
interface ReportAccessRow extends Row {
  person_id: string;
  office_ids: string[];
}
export interface ImprovementHistoryRow extends Row {
  improvement_id: string;
  event_id: string;
  report_id: string;
  office_id: string;
  barangay_id: string;
  actor_user_id: string;
  acting_person_id: string;
  action: string;
  recorded_at: string;
  snapshot: ImprovementRow;
}
interface ImprovementCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
  result: ImprovementRow;
}
export interface DamageRow extends Row, DamageData {}
export interface DamageEventRow extends Row, DamageEventData {}
interface DamageAccessRow extends Row {
  person_id: string;
  office_ids: string[];
}
/** Sakuna step 4 (Kim, 19 Nov 2026): a centre's team for one disaster. Staff accounts for now (kind 'staff'); one leader, up to 4 members. */
export interface CentreTeamMember {
  kind: 'staff';
  person_id: string;
  role: 'leader' | 'member';
}
export interface CentreTeamRow extends Row {
  event_id: string;
  centre_id: string;
  members: CentreTeamMember[];
}
/** Sakuna step 5b (Kim, 19 Nov 2026): a SitRep of one disaster, its own figures frozen at a cut-off and numbered from 1. */
export interface DisasterSitrepRow extends Row {
  event_id: string;
  number: number;
  client_uuid: string;
  actor_user_id: string;
  acting_person_id: string;
  by_name: string;
  from_at: string;
  cutoff_at: string;
  content: Record<string, unknown>;
}
/** S15 (26 Dec 2026): one dead, injured or missing person of a disaster (disasters/casualties.ts). */
/** Relief by list (S9): one approved list of families in a relief operation of a disaster (modules/relief-lists). */
export interface ReliefListRow extends Row {
  cycle_id: string;
  event_id: string;
  office_id: string;
  program_key: string;
  program_label: string;
  /** The published allowance it was made under; it holds as an approved request's does (relief-rules/holds.ts). */
  publication: { id: string; revision: number; material_hash: string };
  policy: z.infer<typeof ReliefPolicy>;
  allowance: string;
  item: { id: string; label: string };
  unit: { unit_code: string; precision: number; item_version: number };
  quantity: string;
  name: string;
  sources: ('centers' | 'damage')[];
  status: 'draft' | 'approved' | 'discarded';
  made_by: string;
  made_at: string;
  approved_by: string | null;
  approved_at: string | null;
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
}
/** A family on a list. Its name is read from the household records, never kept here. */
export interface ReliefListFamilyRow extends Row {
  list_id: string;
  family_id: string;
  barangay: string;
  barangay_id: string;
  source: 'centers' | 'damage' | 'hand';
  reason: string;
  added_by: string;
  added_at: string;
}
/** A pack handed out from a list; one that was undone stays, with who undid it and why. */
export interface ReliefListHandoutRow extends Row {
  list_id: string;
  row_id: string;
  family_id: string;
  barangay_id: string;
  cycle_id: string;
  event_id: string;
  actor_user_id: string;
  client_uuid: string;
  by_name: string;
  at: string;
  receiver_member_id: string;
  lot_id: string;
  lot_label: string;
  warehouse_label: string;
  quantity: string;
  movement_id: string;
  claim_id: string;
  undone_at: string | null;
  undone_by: string | null;
  undo_reason: string | null;
}
export interface CasualtyRow extends Row {
  event_id: string;
  kind: 'dead' | 'injured' | 'missing';
  last_name: string;
  first_name: string;
  middle_name: string | null;
  age: number | null;
  sex: 'Male' | 'Female' | null;
  barangay_id: string;
  barangay: string;
  /** The day of the death or injury, or the day the person was last seen. */
  happened_on: string;
  place: string;
  what_happened: string;
  care: string;
  source: 'responders' | 'hospital' | 'police' | 'barangay' | 'family';
  /** Papers staff have seen; the originals stay with their office. */
  papers: ('death_certificate' | 'medical_certificate' | 'police_report' | 'identification')[];
  status: 'waiting' | 'returned' | 'checked';
  return_reason: string;
  /** Who recorded it, or last changed it: somebody else checks it. */
  recorded_by_user_id: string;
  recorded_by_person_id: string;
  recorded_by: string;
  recorded_at: string;
  checked_by: string | null;
  checked_at: string | null;
  found_alive_at: string | null;
  removed_at: string | null;
  removed_reason: string;
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
}
export interface CasualtyHistoryRow extends Row {
  casualty_id: string;
  event_id: string;
  action: string;
  note: string;
  by_name: string;
  actor_user_id: string;
  at: string;
  snapshot: CasualtyRow;
}
/** The checked people as the MDRRMO head approved them, numbered from 1 within the disaster; it never changes. */
export interface CasualtyListRow extends Row {
  event_id: string;
  number: number;
  approved_at: string;
  approved_by: string;
  actor_user_id: string;
  client_uuid: string;
  dead: number;
  injured: number;
  missing: number;
  /** Which people, in which version: tells whether anything changed since. */
  fingerprint: string;
  people: CasualtyRow[];
}
/** Sakuna step 7 (Kim, 20 Nov 2026): a birth, death or move a barangay sends; the municipality reviews it before the registry changes. */
export type BarangayUpdateKind = 'born' | 'died' | 'moved_in' | 'moved_out';
export interface BarangayUpdatePerson {
  kind: 'individual' | 'member';
  id: string;
  name: string;
}
export interface BarangayUpdateRow extends Row {
  kind: BarangayUpdateKind;
  status: 'Pending Review' | 'Approved' | 'Rejected';
  barangay_id: string;
  barangay: string;
  /** The day it happened (YYYY-MM-DD, Manila): the birth, the death, the move. */
  event_on: string;
  /** died, moved_out: the person (an account holder, by resident account id, or a household member, by member id). */
  person: BarangayUpdatePerson | null;
  /** born: the family the child is added to. */
  family_id: string | null;
  child: { full_name: string; sex: string; relationship_to_head: string } | null;
  moved_to: string | null;
  /** moved_in: the arrival, recorded only (the barangay registers them through the usual registration). */
  arrival: { head_name: string; people: number; came_from: string; purok: string } | null;
  proof_kind: 'death_certificate' | 'barangay_certification' | 'birth_certificate' | 'other' | null;
  supporting_kind: 'medical_certificate' | 'burial_permit' | null;
  proof_file_ids: string[];
  note: string;
  client_uuid: string;
  actor_user_id: string;
  acting_person_id: string;
  submitted_by_name: string;
  reviewed_by_user_id: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  decision_reason: string | null;
  /** What approval changed, in a plain sentence. */
  effect: string | null;
}
/**
 * Historical imports (Kim, 20 Nov 2026): one file staff import (citizen registry, MSWDO Tulong history, …), numbered
 * IMP-YYYY-NNNN. Its rows are sent in batches; `counts` adds up the rows' outcomes.
 */
export interface ImportCounts {
  created: number;
  linked: number;
  duplicate: number;
  failed: number;
  skipped: number;
}
export interface ImportMapping {
  fields: Record<string, number | null>;
  values: Record<string, Record<string, string>>;
}
/** Sakuna history imports (Kim, 20 Nov 2026): what a whole import is tied to (a past evacuee list: its disaster). */
export interface ImportJobContext {
  event_id?: string | undefined;
  /** residents: skip (default) or fill in only what an existing record is missing. */
  on_match?: 'skip' | 'fill' | undefined;
}
export interface ImportJobRow extends Row {
  ref: string;
  kind: string;
  filename: string;
  /** The file's header row, as read (for the failed-rows CSV). */
  columns: string[];
  status: 'open' | 'finished' | 'undone';
  mapping: ImportMapping;
  counts: ImportCounts;
  client_uuid: string;
  actor_user_id: string;
  request_hash: string;
  created_by: string;
  finished_at: string | null;
  finished_by: string | null;
  /** A plain sentence the kind adds when the import is finished (e.g. past Tulong records linked). */
  finish_note: string | null;
  undone_at: string | null;
  undone_by: string | null;
  undone_reason: string | null;
  /** Rows whose records were changed after the import, so undo kept them. */
  undo_kept: Array<{ row_no: number; reason: string }>;
  /** Chosen at start for the kinds that need it (absent on older imports). */
  context?: ImportJobContext | null;
  /** Imports QA (24 Nov 2026): the rows of the file, as the client read it at start (absent on older imports). */
  total_rows?: number | null;
  /** Imports QA (24 Nov 2026): the records undo removed, by the outcome their rows had (absent before undo, or on older imports). */
  undo_removed?: { created: number; linked: number } | null;
}
/**
 * Sakuna history imports (Kim, 20 Nov 2026): one person on a past evacuee list (the LGU's Pre-DisasterProfile form) of a
 * disaster, as imported. A record of who was listed, not a live admission (live admissions are evacuation_families, which
 * need resident accounts). `person_link`: the registry person it is, when exactly one matched on name and birthdate.
 */
export interface EvacueeRecordRow extends Row {
  event_id: string;
  import_id: string;
  file_row: number;
  centre: string;
  /** The family: the import and the row of its head (or of its first row, when the list names no head). */
  family_key: string;
  is_head: boolean;
  last_name: string;
  first_name: string;
  middle_name: string | null;
  suffix: string | null;
  relationship: string | null;
  birthdate: string | null;
  sex: 'Male' | 'Female' | null;
  place_of_birth: string | null;
  civil_status: string | null;
  education: string | null;
  occupation: string | null;
  contact: string | null;
  address: string | null;
  pregnant: boolean;
  lactating: boolean;
  pwd: boolean;
  solo_parent: boolean;
  four_ps: boolean;
  /** First and last name and birthdate, normalised: one person per disaster (with no birthdate, `suffix` counts too). */
  person_key: string;
  person_link: { kind: 'individual' | 'member'; id: string } | null;
}
/** A record an import row created, and its version right after (undo removes it only if it is still that version). */
export interface ImportRecordRef {
  collection: string;
  id: string;
  version: number;
}
export type ImportOutcome = 'created' | 'linked' | 'duplicate' | 'failed' | 'skipped';
/** Details a residents import filled in on an existing record (blank before), with the record's version right after. */
export interface ImportFill {
  collection: 'individuals' | 'resident_accounts';
  id: string;
  version: number;
  fields: string[];
}
export interface ImportRowRow extends Row {
  import_id: string;
  /** The row's number in the file (as the client sent it). */
  row_no: number;
  outcome: ImportOutcome;
  /** The record made (or, for a duplicate, the record already there). */
  record_id: string | null;
  record_ref: string | null;
  message: string;
  /** The row's cells as sent. */
  values: string[];
  /** Rows that belong together (the household number of a registry row). */
  group_key: string | null;
  role: string | null;
  created: ImportRecordRef[];
  filled?: ImportFill[];
  undone_at: string | null;
}
interface CentreTeamHistoryRow extends Row {
  team_id: string;
  event_id: string;
  centre_id: string;
  actor_user_id: string;
  acting_person_id: string;
  before: CentreTeamMember[];
  after: CentreTeamMember[];
  recorded_at: string;
  /** 1 for the team's first change, then 2, 3… (several changes can share a time). */ seq: number;
}
interface DamageCommandRow extends Row {
  actor_user_id: string;
  client_uuid: string;
  request_hash: string;
  result: DamageRow;
}
interface DamageHistoryRow extends Row {
  assessment_id: string;
  action: string;
  actor_user_id: string;
  acting_person_id: string;
  occurred_at: string;
  recorded_at: string;
  source: string;
  snapshot: DamageRow;
}

export interface AssessmentRow extends Row, AssessmentDataType {}
export interface ChecklistRow extends Row, ChecklistDataType {}
interface PreparednessHistoryRow extends Row {
  entity: 'assessment' | 'checklist';
  entity_id: string;
  actor_user_id: string | null;
  /**
   * E2E 10 Dec 2026: the signed-in staff person's display name and role title when the row was written (as audit rows
   * keep them). Rows written before, and a resident's own checklist rows, have none (absent or null); never guessed.
   */
  actor_name?: string | null;
  actor_role?: string | null;
  request_id: string | null;
  reason: string;
  before: unknown;
  after: unknown;
}

export interface VulnerabilityRow extends Row, VulnerabilityDataType {}
interface VulnerabilityHistoryRow extends Row {
  family_id: string;
  actor_user_id: string | null;
  request_id: string | null;
  reason: string;
  before: VulnerabilityRow;
  after: VulnerabilityRow;
}

/** Every collection (a table in the future Postgres adapter) and its unique keys. */

export interface BarangayRow extends Row {
  code: string;
  name: string;
  alt_name: string | null;
  population_2020: number;
  hall_address: string | null;
}
interface OfficeRow extends Row {
  key: string;
  name: string;
  head_title: string;
  group: string;
  basis: string;
}
interface StatusLabelRow extends Row {
  key: string;
  label: string;
  kind: StatusKind;
  is_done: boolean;
  allows_citizen_cancel: boolean;
  sort: number;
}
export interface SystemSettingRow extends Row {
  key: string;
  value: unknown;
}
interface ReferenceSequenceRow extends Row {
  prefix: string;
  year: number;
  next_val: number;
}

// ---- Identity (Sprint 3)

export type UserKind = 'citizen' | 'staff';
export interface UserRow extends Row {
  record_authority?: 'firestore_onboarding_v1';
  /** Provider uid (mock identity id now, Firebase uid later). */
  auth_uid: string;
  kind: UserKind;
  email: string | null;
  mobile: string | null;
  display_name: string;
  /** Admin Portal person id for staff (core/access.ts PEOPLE), null for citizens. */
  person_id: string | null;
  disabled_at: string | null;
  /** Bumped to revoke every token issued so far (disable user, sign out everywhere). */
  token_version: number;
  /** Staff with a one-time password: until when it works, and that they still have to choose their own (26 Dec 2026). */
  temp_password_until?: string | null;
  demo: boolean;
  /** Staff: when they were last in the portal, kept at sign-in and with every new access token (26 Dec 2026). Older rows: absent. */
  last_in_at?: string | null;
}

/** The one list of sex values (register, profile, household members, options). */
export const SEX_VALUES = ['Male', 'Female', 'Prefer not'] as const;
export type Sex = (typeof SEX_VALUES)[number];
export interface ResidentAccountRow extends Row {
  user_id: string | null;
  /** MM-RES-YYYY-#### — the account number, also the future Resident ID number. */
  resident_no: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  suffix: string | null;
  birthdate: string | null;
  sex: Sex | null;
  email: string | null;
  mobile: string | null;
  /** BE-23: mirrored from the individual (see IndividualRow.mobile_source). */
  mobile_source?: MobileSource | null;
  mobile_verified_at?: string | null;
  /** Canonical barangay name (one of the 27); the scope key shared with the Admin Portal. */
  barangay: string;
  /** Stable alias of `barangay` (barangays.id, deterministic across seeds). */
  barangay_id: string;
  purok: string | null;
  address: string | null;
  civil_status: string | null;
  occupation: string | null;
  /** A canonical status label: Unverified → Pending Review / Resubmitted → Approved | Rejected (Sprint 9). */
  status: string;
  profile_completeness: number;
  blocked: boolean;
  terms_accepted_at: string | null;
  demo_scenario: string | null;
  /**
   * Historical imports (Kim, 20 Nov 2026): set on a registry record staff imported from a file. Such a record has no
   * sign-in (`user_id` null); the resident signs up with an account of their own, which the duplicate check pairs with it.
   * Never set on an account that signed up, so `in: { import_id: [undefined] }` reads only accounts that can sign in.
   */
  import_id?: string | null;
}
/** A resident account someone signs in with (every account but an imported registry record). */
export type ClaimedAccount = ResidentAccountRow & { user_id: string };
export const isClaimed = (a: ResidentAccountRow): a is ClaimedAccount => typeof a.user_id === 'string' && a.user_id !== '';

type DevicePlatform = 'android' | 'ios' | 'web';
export interface DeviceRow extends Row {
  user_id: string;
  /** Push token (FCM later). Stored only; the mock channel (Sprint 7) records what would be sent. */
  push_token: string;
  platform: DevicePlatform;
  app_version: string | null;
  last_seen_at: string;
  /** v1.1: the sign-in session that registered it; dropped when that session is revoked. Older rows: absent. */
  session_id?: string | null;
}

export interface MockIdentityRow extends Row {
  email: string | null;
  mobile: string | null;
  /** null for identities created by phone OTP. */
  password_hash: string | null;
  display_name: string;
}

/** Mock auth (v1.1): one row per refresh token; only the SHA-256 of the token is stored. */
interface MockRefreshTokenRow extends Row {
  token_hash: string;
  session_id: string;
  identity_id: string;
  /** users.token_version when issued; a later bump (sign out everywhere, disable) makes it unusable. */
  token_version: number;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

/** Backend-owned Firebase sign-in sessions. Raw bearer/refresh tokens are never stored. */
interface FirebaseSessionRow extends Row {
  access_hash: string;
  refresh_hash: string;
  session_id: string;
  auth_uid: string;
  token_version: number;
  auth_time: number;
  access_expires_at: string;
  refresh_expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

/**
 * Revoked sign-in sessions (v1.1), provider-neutral: the auth guard refuses any token whose session (or, for older
 * tokens, `jti:<token id>`) is listed. `id` is that key. Rows can be pruned after `expires_at`.
 */
interface AuthRevocationRow extends Row {
  /** null when revoked by refresh-token reuse (the presenter is not trusted to name the owner). */
  auth_uid: string | null;
  reason: 'sign_out' | 'refresh_reuse' | 'password_change';
  expires_at: string;
}

interface MockOtpChallengeRow extends Row {
  mobile: string;
  expires_at: string;
  attempts: number;
  consumed_at: string | null;
}

const IdentityCollections = {
  users: defineCollection<UserRow>('users', [['auth_uid'], ['email'], ['mobile']], { indexes: [['record_authority']] }),
  residentAccounts: defineCollection<ResidentAccountRow>('resident_accounts', [['user_id'], ['resident_no']], {
    indexes: [['barangay'], ['status'], ['birthdate'], ['mobile'], ['email']],
  }),
  devices: defineCollection<DeviceRow>('devices', [['push_token']], { indexes: [['user_id'], ['session_id']] }),
  authRevocations: defineCollection<AuthRevocationRow>('auth_revocations'),
  firebaseSessions: defineCollection<FirebaseSessionRow>('firebase_sessions', [['access_hash'], ['refresh_hash']], {
    indexes: [['session_id'], ['auth_uid']],
  }),
  mockRefreshTokens: defineCollection<MockRefreshTokenRow>('mock_refresh_tokens', [['token_hash']], {
    indexes: [['session_id'], ['identity_id']],
  }),
  mockIdentities: defineCollection<MockIdentityRow>('mock_identities', [['email'], ['mobile']]),
  mockOtpChallenges: defineCollection<MockOtpChallengeRow>('mock_otp_challenges'),
} as const;

// ---- Staff access (Sprint 4). Shapes mirror the Admin Portal access model (core/access.ts).

export interface StaffProfileRow extends Row {
  user_id: string;
  /** The portal's Person.id ('sa', 'mswdo2', …) for demo staff; generated for new admins. */
  person_id: string;
  display_name: string;
  role_title: string;
  /** The role last applied (core/roles.ts key); access may have been adjusted since. */
  role_key: string | null;
  super_admin: boolean;
  /** 'lgu' or chosen barangay names (the portal's Scope). */
  scope: 'lgu' | string[];
}

/** One row per (staff, tab): the portal's TabGrant. */
export interface StaffGrantRow extends Row {
  staff_id: string;
  tab: string;
  subs: string[];
  items: Record<string, string[]>;
}

export interface RoleRow extends Row {
  key: string;
  title: string;
  office: string;
  group: string;
  level: 'Head' | 'Staff' | 'Elected';
  basis: string;
  listed: boolean;
  scope: 'lgu' | 'barangay';
  note: string | null;
  grant: Record<string, { subs: string[]; items: Record<string, string[]> }>;
  /** v1.1: false for roles created in the portal (absent = built in, from core/roles.ts). */
  built_in?: boolean;
  /** v1.1: set when staff edit a role; boot-time reference seeding then leaves it alone. */
  customized_at?: string | null;
  /** Owner, 19 Dec 2026: a removed built-in role is kept (so a restart does not add it back) and can be restored. */
  deleted_at?: string | null;
  /** Owner, 19 Dec 2026 (option A): whose records its people see in each Sakuna section. Absent or null: not set. */
  offices?: RoleOffices | null;
  /**
   * Which emergency contacts (Coordination directory) people given the role see (owner, 18 Dec 2026: everything a
   * role gives is set on the role). The portal copies it to a person's contacts area when it gives them the role and
   * they have none. lgu: all contacts; otherwise the listed offices, in the listed barangays (none listed: every
   * barangay; a barangay role keeps each person's own). Absent or null: not set on the role.
   */
  contacts?: RoleContacts | null;
}
/**
 * Owner, 19 Dec 2026 (option A): whose records a role's people see in each Sakuna section, set on the role. The portal
 * gives it to a person with the role (replacing their offices there; warehouses, centres and events stay theirs).
 * own: the role's own office; all: every office; list: the offices listed; none: no office.
 */
export type RoleOfficeMode = 'own' | 'all' | 'list' | 'none';
export type RoleOffices = Partial<
  Record<'command' | 'alert' | 'damage' | 'report' | 'evacuation' | 'relief', { mode: RoleOfficeMode; office_ids: string[] }>
>;
export interface RoleContacts {
  lgu: boolean;
  office_ids: string[];
  barangay_ids: string[];
}

const AccessCollections = {
  // E2E 10 Dec 2026: super_admin for the Super Admins in GET /staff/alert-followup-owners (Postgres: migration 0016).
  // E2E 11 Dec 2026: person_id again as a plain index for GET /staff/command-people/{id} (migration 0017). On Postgres the
  // unique key's index is on NULLIF(data->'person_id', 'null'), which an equality read (data->'person_id' = …) cannot use.
  staffProfiles: defineCollection<StaffProfileRow>('staff_profiles', [['user_id'], ['person_id']], {
    indexes: [['super_admin'], ['person_id']],
  }),
  staffGrants: defineCollection<StaffGrantRow>('staff_grants', [['staff_id', 'tab']], { indexes: [['staff_id']] }),
  roles: defineCollection<RoleRow>('roles', [['key']], { indexes: [['office']] }),
} as const;

// ---- Audit (Sprint 5). Append-only: only appendAudit() writes here; nothing updates or deletes a row.

export interface AuditLogRow extends Row {
  /** Real signed-in user (also while viewing as someone else). */
  actor_user_id: string | null;
  actor_person_id: string | null;
  actor_name: string;
  /**
   * The signed-in staff person's role title when the row was written (`staff_profiles.role_title`), so a history can say
   * which role acted even after the person's role changes. Rows written before 8 Dec 2026, system rows and residents'
   * rows have none (absent or null); nothing guesses it from today's role.
   */
  actor_role?: string | null;
  /** Person the Super Admin was viewing the portal as, or null. */
  viewing_as_person_id: string | null;
  viewing_as_name: string | null;
  /** Dotted verb, e.g. staff_user.create, staff_user.grants.update, view_as.start. */
  action: string;
  entity: string;
  entity_id: string | null;
  before: unknown;
  after: unknown;
  /**
   * Names of the fields that differ between `before` and `after` (26 Dec 2026), worked out before private values were
   * withheld: afterwards both sides read the same. Never a value. Null when there was nothing to compare; absent on
   * older rows and on rows the system writes.
   */
  changed?: string[] | null;
  request_id: string | null;
  ip: string | null;
}

const AuditCollections = {
  auditLog: defineCollection<AuditLogRow>('audit_log', [], { indexes: [['entity', 'entity_id'], ['actor_user_id']] }),
} as const;

// ---- Files (Sprint 6)

export type FilePurpose =
  | 'centre_configuration_evidence'
  | 'id_scan'
  | 'selfie'
  | 'profile_photo'
  | 'requirement'
  | 'wallet_front'
  | 'wallet_back'
  | 'signature'
  | 'incident_photo'
  | 'post_media'
  | 'banner'
  | 'poster'
  | 'welcome_screen'
  | 'portrait'
  | 'service_source'
  | 'output_document'
  | 'privacy_export'
  | 'staff_export'
  | 'damage_evidence'
  | 'command_citizen_evidence'
  | 'command_staff_evidence'
  /** BE-10: a photo sent in a request chat (not a submitted requirement). */
  | 'chat_photo'
  /** Sakuna step 7: proof sent with a barangay update (death certificate, barangay certification, …); read only through the update. */
  | 'barangay_update_proof';

export interface FileRow extends Row {
  owner_user_id: string;
  /** The resident the file is about (the owner for citizen uploads), for read access. */
  subject_user_id: string | null;
  /** Scope key: the resident's barangay (null for LGU-wide staff content). */
  barangay: string | null;
  barangay_id: string | null;
  purpose: FilePurpose;
  /** Storage key, generated by the server: yyyy/mm/<uuid>.<ext>. */
  key: string;
  /** Sniffed from the bytes (the client's Content-Type is not trusted). */
  mime: string;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  original_name: string | null;
  /** Malware scan before storing (FILE_SCAN): `clean`, or `skipped` with no scanner set up. A file that fails is never stored. */
  scan_status: 'skipped' | 'clean' | 'infected' | 'pending';
  /** The record this upload belongs to; null = orphan (removed by cleanup after FILES_ORPHAN_HOURS). */
  attached_to: { entity: string; entity_id: string } | null;
  retention_until: string | null;
  deleted_at: string | null;
}

const FileCollections = {
  files: defineCollection<FileRow>('files', [['key']], { indexes: [['deleted_at'], ['owner_user_id']], sorted: ['retention_until'] }),
} as const;

// ---- Events, jobs, notifications (Sprint 7)

/** Domain events written in the same unit of work as the change (transactional outbox); dispatched after commit. */
export interface OutboxEventRow extends Row {
  type: string;
  entity: string;
  entity_id: string | null;
  payload: Record<string, unknown>;
  actor_user_id: string | null;
  request_id: string | null;
  dispatched_at: string | null;
}

export type JobStatus = 'pending' | 'running' | 'done' | 'dead';
export interface JobRow extends Row {
  name: string;
  payload: Record<string, unknown>;
  run_at: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  /** Idempotency key: enqueueing the same key twice is a no-op. */
  key: string | null;
  finished_at: string | null;
}

export type NotificationCategory = 'requests' | 'balita' | 'events' | 'advisories' | 'account';
/** The in-app inbox row (citizen notifications screen, later sprint), and the source of push deliveries. */
/** The mobile NotificationKind tier (lib/models/notification_kind.dart). */
export type NotificationLevel = 'info' | 'actionRequired' | 'success' | 'warning' | 'urgent';
export interface NotificationRow extends Row {
  user_id: string;
  /** Mobile InboxChannel (requests | balita | events | advisories); 'account' rows show on "All" only. */
  category: NotificationCategory;
  /** Event-specific kind, e.g. account.welcome, verification.approved. */
  kind: string;
  level: NotificationLevel;
  title: string;
  body: string;
  deep_link: string | null;
  data: Record<string, string>;
  event_id: string | null;
  read_at: string | null;
  /** Optional explicit dedupe key (unique per user), for job-made notices such as event reminders and broadcasts. */
  dedupe_key?: string | null;
}

export interface DeliveryLogRow extends Row {
  notification_id: string | null;
  user_id: string | null;
  device_id: string | null;
  transport: 'push' | 'sms' | 'email';
  /** Where it would have gone (push token, mobile, email). */
  to: string | null;
  /** muted: the resident turned the channel off; paused: the staff template is paused. Neither is pushed. */
  status: 'sent' | 'failed' | 'no_device' | 'muted' | 'paused';
  error: string | null;
  /** Exactly what a real provider call would carry (FCM v1 message for push). */
  payload: unknown;
  provider: string;
  /** Denormalised at write time so delivery counts and the scoped log are index reads (v1 review sweep). */
  broadcast_id?: string | null;
  /** The resident's barangay when the push was attempted (null for non-residents). */
  barangay?: string | null;
}

const EventCollections = {
  outboxEvents: defineCollection<OutboxEventRow>('outbox_events', [], { indexes: [['dispatched_at']] }),
  jobs: defineCollection<JobRow>('jobs', [['key']], { indexes: [['status']] }),
  notifications: defineCollection<NotificationRow>(
    'notifications',
    [
      ['event_id', 'user_id', 'kind'],
      ['user_id', 'dedupe_key'],
    ],
    { indexes: [['user_id'], ['dedupe_key']] },
  ),
  deliveryLog: defineCollection<DeliveryLogRow>('delivery_log', [], {
    indexes: [['notification_id'], ['broadcast_id'], ['status'], ['barangay']],
  }),
} as const;

// ---- Resident master profile (Sprint 8). Field meanings follow the mobile Individual (lib/models/resident_profile.dart).

/** Household facts the profile captures until Sprint 10 introduces the households/families entities (then migrated). */
export interface HouseholdInfo {
  sitio_purok: string | null;
  complete_address: string | null;
  housing_ownership: string | null;
  housing_type: string | null;
  number_of_rooms: number | null;
  water_source: string | null;
  toilet_facility: string | null;
  electricity_source: string | null;
  has_internet_access: boolean | null;
  monthly_income: string | null;
}

/** BE-23: how a resident's mobile number reached the server. */
export type MobileSource = 'verified' | 'staff';

export interface IndividualRow extends Row {
  account_id: string;
  user_id: string | null;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  suffix: string | null;
  sex: string | null;
  birthdate: string | null;
  civil_status: string | null;
  mobile: string | null;
  /**
   * BE-23: where `mobile` came from. `verified`: the resident proved it with a one-time code (Firebase phone
   * verification); `staff`: staff entered it on the resident record (not verified). Absent or null: typed by the
   * resident at registration, or no number. Advisory SMS uses `mobile` whatever its source.
   */
  mobile_source?: MobileSource | null;
  /** BE-23: when the resident proved the number (only with source `verified`). */
  mobile_verified_at?: string | null;
  email: string | null;
  barangay: string;
  barangay_id: string;
  sitio_purok: string | null;
  complete_address: string | null;
  occupation: string | null;
  educational_attainment: string | null;
  maiden_name: string | null;
  place_of_birth: string | null;
  school_name: string | null;
  year_or_grade_level: string | null;
  degree_program_or_course: string | null;
  last_school_average_grade: string | null;
  community_involvement: string | null;
  post_graduation_plans: string | null;
  is_senior_citizen: boolean;
  is_pwd: boolean;
  is_solo_parent: boolean;
  is_voter: boolean;
  is_four_ps_beneficiary: boolean;
  /** Sakuna step 5 (Kim, 19 Nov 2026): the farmer and fisherfolk sectors, with the person's optional RSBSA (DA) and FishR (BFAR) numbers. Absent on older rows. */
  is_farmer?: boolean;
  is_fisherfolk?: boolean;
  rsbsa_no?: string | null;
  fishr_no?: string | null;
  /** 2 Jan 2027: 4Ps member since, "YYYY" or "YYYY-MM"; kept only while the 4Ps mark is on. Absent on older rows. */
  four_ps_since?: string | null;
  photo_file_id: string | null;
  /** Last photo change through the citizen flow; starts the 6-month cooldown (mobile isProfilePhotoOnCooldown). */
  last_photo_change_at: string | null;
  family_name: string | null;
  household: HouseholdInfo;
  /** 'Mobile App' or 'Barangay Encoder' (mobile RecordSource). */
  source: string;
  /** Sakuna step 7 (Kim, 20 Nov 2026): set when an approved barangay update records a death (the date of death); the record is kept. */
  deceased_on?: string | null;
  /** Sakuna step 7: set when an approved barangay update records a move out of the barangay (the date, and where to). */
  moved_out_on?: string | null;
  moved_to?: string | null;
}

export interface EmergencyContactRow extends Row {
  account_id: string;
  name: string;
  relationship: string;
  number: string;
}

export interface ProfileChangeRow extends Row {
  account_id: string;
  field: string;
  old_value: unknown;
  new_value: unknown;
  source: 'citizen' | 'staff' | 'system';
  by_user_id: string | null;
  by_label: string;
}

// ---- Households and families (Sprint 10). Mirrors the mobile Household / Family / Individual (members) models.

export interface OtherFamilyRef {
  family_id: string;
  family_name: string;
  head_name: string;
  members: { name: string; relationship: string }[];
}
/** One per resident account that heads it (the mobile app's model: the citizen encodes their own household). */
export interface HouseholdRow extends Row {
  owner_account_id: string;
  barangay: string;
  barangay_id: string;
  info: HouseholdInfo;
  /** Other families sharing the household: acknowledged by name only (mobile SimpleFamilyRef). */
  other_families: OtherFamilyRef[];
  source: string;
  /**
   * 2 Jan 2027: staff combined this household into another one (that household's id). It is closed: left out of lists and
   * counts, opens the other one when it is looked up, and refuses every change. Absent or null: open. Filter with
   * `in: OPEN_HOMES` (residents/households.ts), because `where: { combined_into: null }` misses rows without the field.
   */
  combined_into?: string | null;
  combined_at?: string | null;
  combined_by_user_id?: string | null;
  combined_by?: string | null;
}
export interface FamilyRow extends Row {
  owner_account_id: string;
  household_id: string;
  barangay: string;
  barangay_id: string;
  family_name: string;
  head_individual_id: string;
  source: string;
  /** 2 Jan 2027: the family this one was combined into, together with its household (HouseholdRow.combined_into). */
  combined_into?: string | null;
}
/** A family member without (necessarily) an account of their own (mobile: hasMilagrosMasbateAccount false). */
export interface FamilyMemberRow extends Row {
  owner_account_id: string;
  family_id: string;
  household_id: string;
  /** Display order (the app lists members in the order they were added). */
  position: number;
  full_name: string;
  relationship_to_head: string;
  sex: string | null;
  birthdate: string | null;
  civil_status: string | null;
  occupation: string | null;
  educational_attainment: string | null;
  is_senior_citizen: boolean;
  is_pwd: boolean;
  is_solo_parent: boolean;
  is_voter: boolean;
  is_four_ps_beneficiary: boolean;
  /** Sakuna step 5 (Kim, 19 Nov 2026): the farmer and fisherfolk sectors, with the person's optional RSBSA (DA) and FishR (BFAR) numbers. Absent on older rows. */
  is_farmer?: boolean;
  is_fisherfolk?: boolean;
  rsbsa_no?: string | null;
  fishr_no?: string | null;
  /** 2 Jan 2027: 4Ps member since, "YYYY" or "YYYY-MM"; kept only while the 4Ps mark is on. Absent on older rows. */
  four_ps_since?: string | null;
  /** Set when the member has a resident account of their own (linked by staff or a later match). */
  linked_account_id: string | null;
  source: string;
  /** Dashboards (Q-53): how staff met the person they entered, recorded from the dashboards release on; absent on older rows ("not recorded"). */
  registration_channel?: 'walk_in' | 'outreach' | null;
  /** Sakuna step 7 (Kim, 20 Nov 2026): set when an approved barangay update records a death (the date of death); the record is kept. */
  deceased_on?: string | null;
  /** Sakuna step 7: set when an approved barangay update records a move out of the barangay (the date, and where to). */
  moved_out_on?: string | null;
  moved_to?: string | null;
}

// ---- Duplicate accounts (Sprint 11). Portal pages/duplicates.ts + resident-store settleDuplicate/reopenDuplicate; mobile duplicate screens.

export type DuplicateRule = 'name_birthdate_barangay' | 'name_birthdate' | 'mobile' | 'email';
export interface DuplicateCandidateRow extends Row {
  ref: string;
  /** The account kept: the verified one, else the older sign-up. */
  a_account_id: string;
  /** The second sign-up. */
  b_account_id: string;
  /** Scope: the second sign-up's barangay (portal DuplicatePair.barangay). */
  barangay: string;
  barangay_id: string;
  match: { rule: DuplicateRule; fields: string[]; score: number };
  detected_by: 'register' | 'scan';
  status: 'open' | 'settled';
  resolution: 'same' | 'different' | null;
  /** The verified resident's answer on the app: Yes, this is me (confirmed) / No, this is not me (reported). */
  citizen_response: 'confirmed' | 'reported' | null;
  citizen_responded_at: string | null;
  merged_request_ids: string[];
  decided_by_user_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  history: { what: string; by: string; at: string }[];
}

// ---- Master file (Sprint 16). Mobile MasterFileDocument: one current document per (account, document type).

export interface MasterFileRow extends Row {
  account_id: string;
  user_id: string;
  /** mobile documentTypeFor(label) (utils/requirement_document_type.dart). */
  document_type: string;
  label: string;
  file_id: string;
  /** 'Dokyu' | 'Tulong' | 'Personal Information' | 'Manual' (display only). */
  origin: string;
  service_name: string | null;
  uploaded_at: string;
}

// ---- Payments (Sprint 17). Integer centavos; the mock provider stands in for GCash/Maya.

export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'expired' | 'refunded';
export interface PaymentRow extends Row {
  ref: string;
  request_id: string;
  request_ref: string;
  user_id: string | null;
  account_id: string;
  barangay: string;
  barangay_id: string;
  item: string;
  amount_centavos: number;
  currency: 'PHP';
  method: 'GCash' | 'Maya' | 'Onsite';
  /** 'mock' (simulated gateway), 'counter' (cash taken by staff), 'instant' (settled at filing, as the app does today). */
  provider: string;
  provider_ref: string | null;
  checkout_url: string | null;
  expires_at: string | null;
  status: PaymentStatus;
  paid_at: string | null;
  recorded_by_user_id: string | null;
  refunded_centavos: number;
  refunds: { refund_ref: string; amount_centavos: number; reason: string; by: string; at: string }[];
  reconciliation_id: string | null;
  events: { type: string; at: string; provider_event_id: string | null }[];
  /** The number on the paper Official Receipt the cashier handed over (Kim, 25 Dec 2026); absent when none was typed. */
  or_number?: string | null;
}
interface PaymentWebhookEventRow extends Row {
  provider: string;
  event_id: string;
  type: string;
  provider_ref: string;
  outcome: string;
}
export interface ReconciliationRow extends Row {
  date: string;
  by_user_id: string;
  by: string;
  totals: { method: string; count: number; amount_centavos: number }[];
  matched: number;
  /** In our books but not the provider's, or the reverse, or amounts that differ. */
  discrepancies: {
    provider_ref: string | null;
    payment_ref: string | null;
    kind: 'missing_at_provider' | 'missing_here' | 'amount_mismatch';
    ours: number | null;
    theirs: number | null;
  }[];
  /** v1.1.2: what staff found an unmatched payment to be (one note per discrepancy, keyed by provider_ref, else payment_ref). */
  notes?: { key: string; note: string; by: string; by_user_id: string; at: string }[];
}

// ---- Tulong windows and payouts (Sprint 18)

export interface ProgramWindowRow extends Row {
  service_key: string;
  /** Overrides the published definition's window/eligibility without a new version (forms stay pinned); null = as published. */
  window_override: { mode: 'always' | 'dates'; from: string; to: string; slots: number | null } | null;
  eligibility_override: { minAge: number | null; maxAge: number | null; barangays: string[]; oncePer: 'none' | 'year' | 'ever' } | null;
  /** Closed by staff (until reopened). */
  closed: boolean;
  closed_reason: string | null;
  /** When the window filled up or passed its closing date (the auto-close job / the last slot). */
  auto_closed_at: string | null;
  /** Bumped by every slot claim: the optimistic-concurrency guard that makes the last slot go to exactly one filing. */
  claims: number;
  /**
   * The row's version when staff last changed the program's own terms (dates, slots offered, who qualifies); 0 = never.
   * A filing or closing the applications changes the version but not this. See `termsVersion` in tulong/windows.ts.
   */
  terms_version?: number;
  updated_by: string | null;
}

export interface TulongPayoutRow extends Row {
  request_id: string;
  request_ref: string;
  service_key: string;
  item: string;
  barangay: string;
  barangay_id: string;
  /** Null for an imported past release no resident is linked to yet. */
  account_id: string | null;
  user_id: string | null;
  form: 'Cash' | 'Goods' | 'Service';
  /** Cash in integer centavos; null for goods/services or when the program sets no amount. */
  amount_centavos: number | null;
  description: string | null;
  released_to: string;
  method: 'claim_code' | 'id_checked' | null;
  by: string;
  by_user_id: string;
  paid_at: string;
}

// ---- Resident ID and QR scans (Sprint 19)

export interface ResidentIdRow extends Row {
  account_id: string;
  user_id: string;
  /** The card number = the resident no. */
  number: string;
  barangay: string;
  barangay_id: string;
  /** Stored state; Expired is derived from valid_until. */
  status: 'Active' | 'Suspended';
  suspended_reason: string | null;
  suspended_at: string | null;
  suspended_by: string | null;
  /** True when the system suspended it (verification revoked); a new approval lifts only this kind. */
  suspended_by_system: boolean;
  issued_at: string;
  valid_until: string;
  generation: number;
  history: { what: string; by: string; at: string }[];
}

export type ScanResult = 'Valid' | 'Expired' | 'Suspended' | 'Replaced' | 'Invalid';
export interface IdScanRow extends Row {
  resident_id: string | null;
  number: string | null;
  name: string | null;
  barangay: string | null;
  result: ScanResult;
  reason: string | null;
  location: string;
  by_user_id: string;
  by: string;
  at: string;
}

interface IdTemplateRow extends Row {
  key: string;
  fields: Record<string, boolean>;
  updated_by: string | null;
}

export interface WalletIdRow extends Row {
  account_id: string;
  user_id: string;
  barangay: string;
  type_key: string;
  /** AES-GCM sealed; never returned to staff. */
  id_number_enc: string;
  last4: string;
  name_on_id: string;
  expires_on: string | null;
  front_file_id: string | null;
  back_file_id: string | null;
  primary: boolean;
  holder: Record<string, string | null>;
  extra: Record<string, string>;
}
export interface SignatureRow extends Row {
  account_id: string;
  user_id: string;
  strokes: number[][][] | null;
  file_id: string | null;
}

const IdCollections = {
  walletIds: defineCollection<WalletIdRow>('wallet_ids', [['account_id', 'type_key']], { indexes: [['account_id']] }),
  signatures: defineCollection<SignatureRow>('signatures', [['account_id']]),
  residentIds: defineCollection<ResidentIdRow>('resident_ids', [['account_id'], ['number']], { indexes: [['barangay']] }),
  idScans: defineCollection<IdScanRow>('id_scans'),
  idTemplates: defineCollection<IdTemplateRow>('id_templates', [['key']]),
} as const;

export type IncidentStatus = 'New' | 'Acknowledged' | 'Closed';
export interface IncidentRow extends Row {
  command_managed?: boolean;
  ref: string;
  /** Client idempotency key (unique per reporter): a replay returns the same report. */
  client_uuid: string;
  user_id: string;
  account_id: string;
  reporter_name: string;
  reporter_mobile: string | null;
  type_key: string;
  type: string;
  title: string;
  severity: 'low' | 'medium' | 'high' | null;
  barangay: string;
  sitio: string | null;
  description: string;
  lat: number | null;
  lng: number | null;
  photo_file_id: string | null;
  status: IncidentStatus;
  source: 'Mobile App' | 'Citizen Portal' | 'Staff intake';
  history: { status: IncidentStatus; by: string; at: string; remarks: string | null }[];
}
export interface HotlineRow extends Row {
  managed_directory?: boolean;
  coordination?: ContactState;
  name: string;
  office: string;
  /** Null until the LGU publishes the number (then `shown` may be turned on). */
  number: string | null;
  kind: 'emergency' | 'municipal';
  /** Where the number comes from (LGU-sourced only: an LGU page, memo or the national 911 law). */
  source: string;
  shown: boolean;
  sort: number;
}
export interface EvacuationCentreRow extends Row {
  managed_profile?: boolean;
  profile_state?: CentreState;
  name: string;
  barangay: string;
  total_capacity: number;
  current_occupancy: number;
  services: string[];
  amenities: string[];
  contact_number: string | null;
  status: 'Standby' | 'Open' | 'Full' | 'Closed';
  lat: number | null;
  lng: number | null;
  /** True for placeholders copied from the mobile mock catalog: not LGU data yet. */
  is_sample: boolean;
}
export type AdvisoryStatus = 'Draft' | 'Published' | 'Archived';
export interface AdvisoryRow extends Row {
  alert_managed?: boolean;
  title: string;
  body: string;
  level: 'info' | 'warning' | 'danger';
  /** Empty = the whole municipality. */
  audience_barangays: string[];
  status: AdvisoryStatus;
  created_by: string;
  published_at: string | null;
  published_by: string | null;
  expires_at: string | null;
  notified: number;
}

const SakunaCollections = {
  incidents: defineCollection<IncidentRow>('incidents', [['ref'], ['user_id', 'client_uuid']], {
    indexes: [['status'], ['user_id'], ['barangay'], ['command_managed'], ['status', 'created_at', 'id']],
  }),
  hotlines: defineCollection<HotlineRow>('hotlines', [], { indexes: [['managed_directory'], ['shown'], ['managed_directory', 'number']] }),
  evacuationCentres: defineCollection<EvacuationCentreRow>('evacuation_centres', [['name']], {
    indexes: [['barangay'], ['managed_profile'], ['managed_profile', 'barangay']],
  }),
  centreCommands: defineCollection<CentreCommandRow>('centre_commands', [['actor_user_id', 'client_uuid']], { indexes: [['centre_id']] }),
  centreHistory: defineCollection<CentreHistoryRow>('centre_history', [], { indexes: [['centre_id']] }),
  centreConfigurations: defineCollection<CentreConfigurationRow>('centre_configurations', [['centre_id']]),
  centreConfigCommands: defineCollection<CentreConfigCommandRow>('centre_configuration_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['configuration_id']],
  }),
  centreConfigHistory: defineCollection<CentreConfigHistoryRow>('centre_configuration_history', [], { indexes: [['configuration_id']] }),
  centreConfigRefs: defineCollection<CentreConfigRefRow>('centre_configuration_refs', [['resource_id']], {
    indexes: [['configuration_id']],
  }),
  centreOriginalIntents: defineCollection<OriginalIntentRow>(
    'centre_original_intents',
    [['actor_user_id', 'client_uuid'], ['object_key'], ['file_id']],
    {
      indexes: [
        ['configuration_id'],
        ['configuration_id', 'state'],
        ['configuration_id', 'has_declaration'],
        ['has_declaration'],
        ['state'],
        ['actor_user_id', 'state'],
        ['file_id'],
      ],
    },
  ),
  centreOriginalLinks: defineCollection<OriginalLinkRow>('centre_original_links', [['file_id']], {
    indexes: [['configuration_id'], ['configuration_id', 'evidence_id', 'active']],
  }),
  centreOriginalEvents: defineCollection<OriginalEventRow>('centre_original_events', [], {
    indexes: [['configuration_id'], ['configuration_id', 'evidence_id'], ['file_id']],
  }),
  readinessAssignments: defineCollection<ReadinessAssignment>('centre_readiness_assignments', [['centre_id', 'person_id']], {
    indexes: [['person_id'], ['centre_id']],
  }),
  readinessDeclarations: defineCollection<ReadinessDeclaration>('centre_readiness_declarations', [['centre_id']]),
  readinessCounters: defineCollection<ReadinessCounter>('centre_readiness_counters', [['centre_id']]),
  readinessCommands: defineCollection<ReadinessCommand>('centre_readiness_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['centre_id']],
  }),
  readinessHistory: defineCollection<ReadinessHistory>('centre_readiness_history', [], { indexes: [['centre_id']] }),
  // A recorder's own commands (the closure page's admission list, S3.18) are found through the unique key's index, which
  // actor_user_id leads; a plain index led by actor_user_id would stop that (postgres/where.ts keyLookupFields).
  normalArrivalCommands: defineCollection<NormalArrivalCommand>('normal_arrival_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['aggregate_id'], ['aggregate_id', 'kind']],
  }),
  normalCheckoutCommands: defineCollection<NormalCheckoutCommand>('normal_checkout_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['aggregate_id'], ['aggregate_id', 'kind']],
  }),
  normalTransferCommands: defineCollection<NormalTransferCommand>('normal_transfer_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['aggregate_id'], ['aggregate_id', 'kind']],
  }),
  normalArrivalDrafts: defineCollection<NormalArrivalDraft>('normal_arrival_drafts', [['draft_id']], {
    indexes: [['aggregate_id'], ['actor_user_id']],
  }),
  normalCheckoutDrafts: defineCollection<NormalCheckoutDraft>('normal_checkout_drafts', [['draft_id']], {
    indexes: [['aggregate_id'], ['actor_user_id']],
  }),
  normalTransferDrafts: defineCollection<NormalTransferDraft>('normal_transfer_drafts', [['draft_id']], {
    indexes: [['aggregate_id'], ['actor_user_id']],
  }),
  evacuationStateIndex: defineCollection<Row & { aggregate_id: string; state_hash: string }>('evacuation_state_index', [['aggregate_id']]),
  evacuationCentreRefs: defineCollection<Row & { aggregate_id: string; centre_id: string }>(
    'evacuation_centre_refs',
    [['aggregate_id', 'centre_id']],
    { indexes: [['centre_id'], ['aggregate_id']] },
  ),
  arrivalSources: defineCollection<Row & { centre_id: string }>('synthetic_arrival_sources', [['centre_id']]),
  reviewCommands: defineCollection<ReviewCommandRow>('centre_review_commands', [['actor_user_id', 'client_uuid']]),
  centreImportRows: defineCollection<CentreImportRow>(
    'centre_import_rows',
    [
      ['job_id', 'row_key'],
      ['actor_user_id', 'client_uuid'],
    ],
    { indexes: [['job_id']] },
  ),
  advisories: defineCollection<AdvisoryRow>('advisories'),

  directoryCommands: defineCollection<DirectoryCommandRow>('directory_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['contact_id']],
  }),
  directoryHistory: defineCollection<DirectoryHistoryRow>('directory_history', [], { indexes: [['contact_id']] }),
  directoryAccess: defineCollection<DirectoryAccessRow>('directory_access', [['person_id']]),
  centreImportJobs: defineCollection<CentreImportJobRow>('centre_import_jobs', [], { indexes: [['actor_user_id']] }),
} as const;

export type ContentStatus = 'Draft' | 'Published' | 'Archived';
export interface PostCategoryRow extends Row {
  key: string;
  name: string;
  used_for: string;
  status: 'Active' | 'Hidden';
  sort: number;
}
export interface PostMedia {
  file_id: string;
  type: 'image' | 'video' | 'document';
  name?: string | undefined;
  size?: number | undefined;
}
export interface PostRow extends Row {
  /** Feed chip on the app: Abiso, Programa or Barangay. */
  kind: 'Abiso' | 'Programa' | 'Barangay';
  title: string;
  body: string;
  /** Publishing office (empty for a personal/resident post, as in the app). */
  official: string;
  author: string;
  barangay: string | null;
  category_key: string | null;
  /** Kim, 26 Dec 2026: photos, videos and documents. A document keeps the name and size residents see. */
  media: PostMedia[];
  status: ContentStatus;
  published_at: string | null;
  published_by: string | null;
  created_by: string;
  is_sample: boolean;
  /** BL-23: residents may comment (absent on older rows: true). */
  allow_comments?: boolean;
  /** BL-25: when a scheduled draft is published, and who scheduled it (absent: not scheduled). */
  scheduled_at?: string | null;
  scheduled_by?: string | null;
}
interface PostLikeRow extends Row {
  post_id: string;
  user_id: string;
}
interface PostSaveRow extends Row {
  post_id: string;
  user_id: string;
}
/** Daily view counter per post (anonymous and signed-in), plus a per-user-per-day marker so a viewer counts once a day. */
interface PostViewRow extends Row {
  post_id: string;
  day: string;
  count: number;
  /** Times residents shared the post that day (missing: none). */
  shares?: number;
}
interface PostViewerRow extends Row {
  post_id: string;
  user_id: string;
  day: string;
}
export type CommentStatus = 'Visible' | 'Hidden';
/** B14: a reply by the LGU to a comment. Residents get the text and the time only, never the staff names. */
export interface PostCommentReply {
  id: string;
  body: string;
  by_user_id: string;
  by_name: string;
  at: string;
  edited_by_user_id: string | null;
  edited_by: string | null;
  edited_at: string | null;
}
export interface PostCommentRow extends Row {
  post_id: string;
  user_id: string;
  author_name: string;
  body: string;
  status: CommentStatus;
  moderated_by: string | null;
  moderated_at: string | null;
  moderation_reason: string | null;
  /** Missing on comments made before B14: no reply. Kept while the comment is hidden. With `replies`, the first of them. */
  reply?: PostCommentReply | null;
  /** Kim, 26 Dec 2026: every reply by the LGU, oldest first. Missing on comments answered before that: `reply` is the only one. */
  replies?: PostCommentReply[];
  /** The LGU's own comment on its post: `user_id` and `author_name` are the staff member, whom residents never see. */
  by_lgu?: boolean;
  edited_by?: string | null;
  edited_at?: string | null;
}
export interface EventRow extends Row {
  title: string;
  /** First day (Manila calendar date); drives Upcoming / Past / This week. */
  starts_on: string;
  ends_on: string | null;
  /** Display strings as the app shows them ("26–27 Sep 2026", "8:00 AM"). */
  date_label: string;
  time_label: string;
  venue: string;
  where_note: string | null;
  category_key: string | null;
  summary: string | null;
  agenda: string[];
  image_file_id: string | null;
  barangay: string | null;
  is_free: boolean;
  ended_detail: string | null;
  status: ContentStatus;
  published_at: string | null;
  published_by: string | null;
  created_by: string;
  is_sample: boolean;
}
interface EventInterestRow extends Row {
  event_id: string;
  user_id: string;
}

const ContentCollections = {
  postCategories: defineCollection<PostCategoryRow>('post_categories', [['key']]),
  posts: defineCollection<PostRow>('posts', [], { indexes: [['status']] }),
  postLikes: defineCollection<PostLikeRow>('post_likes', [['post_id', 'user_id']], { indexes: [['user_id']] }),
  postSaves: defineCollection<PostSaveRow>('post_saves', [['post_id', 'user_id']], { indexes: [['user_id']] }),
  postViews: defineCollection<PostViewRow>('post_views', [['post_id', 'day']], { indexes: [['post_id']] }),
  postViewers: defineCollection<PostViewerRow>('post_viewers', [['post_id', 'user_id', 'day']], { indexes: [['post_id'], ['user_id']] }),
  postComments: defineCollection<PostCommentRow>('post_comments', [], { indexes: [['post_id'], ['user_id'], ['status']] }),
  calendarEvents: defineCollection<EventRow>('events', [], { indexes: [['status']] }),
  eventInterests: defineCollection<EventInterestRow>('event_interests', [['event_id', 'user_id']], {
    indexes: [['event_id'], ['user_id']],
  }),
} as const;

export type AppContentKind = 'banner' | 'poster' | 'welcome' | 'text';
/**
 * One editable piece of the app's chrome (S23). `live` is what residents get from GET /app-content; `draft` holds
 * unpublished edits (Edit), which Publish copies to `live`.
 */
export interface AppContentRow extends Row {
  kind: AppContentKind;
  /** banner: "1".."n"; poster: tab key; welcome: "1".."3"; text: "<where>:<lang>". */
  key: string;
  live: Record<string, unknown> | null;
  draft: Record<string, unknown> | null;
  status: 'Draft' | 'Live' | 'Hidden';
  sort: number;
  edited_by: string | null;
  edited_at: string | null;
  published_by: string | null;
  published_at: string | null;
}
const AppContentCollections = {
  appContent: defineCollection<AppContentRow>('app_content', [['kind', 'key']], { indexes: [['kind']] }),
} as const;

export interface DirectoryOfficeRow extends Row {
  key: string;
  name: string;
  subtitle: string;
  head_name: string | null;
  head_title: string | null;
  head_photo_file_id: string | null;
  handles_heading: string;
  handles: string[];
  five_days: boolean;
  location: string;
  phone: string | null;
  email: string | null;
  shown: boolean;
  sort: number;
}
export interface OfficialRow extends Row {
  name: string;
  position: string;
  kind: 'executive' | 'sb_member' | 'ex_officio';
  photo_file_id: string | null;
  term: string | null;
  source: string;
  shown: boolean;
  sort: number;
}
export interface OfficeHoursRow extends Row {
  schedule: 'standard' | 'five_day';
  day: string;
  open: string | null;
  close: string | null;
  sort: number;
}
export interface BarangayHallRow extends Row {
  barangay: string;
  hall_name: string;
  address: string | null;
  captain: string | null;
  contact: string | null;
  hours_note: string | null;
  shown: boolean;
}
const DirectoryCollections = {
  directoryOffices: defineCollection<DirectoryOfficeRow>('directory_offices', [['key']]),
  officials: defineCollection<OfficialRow>('officials'),
  officeHours: defineCollection<OfficeHoursRow>('office_hours', [['schedule', 'day']]),
  barangayHalls: defineCollection<BarangayHallRow>('barangay_halls', [['barangay']]),
} as const;

export type PrefChannel = 'requests' | 'balita' | 'events' | 'general_advisories' | 'emergency_advisories' | 'account';
export interface NotificationPreferenceRow extends Row {
  user_id: string;
  channels: Record<PrefChannel, boolean>;
  quiet_hours: { enabled: boolean; start: string; end: string };
}
export interface NotificationTemplateRow extends Row {
  key: string;
  name: string;
  when: string;
  title: string;
  body: string;
  status: 'Active' | 'Paused';
  edited_by: string | null;
}
export interface BroadcastRow extends Row {
  title: string;
  body: string;
  category: 'advisories' | 'events' | 'balita';
  level: 'info' | 'warning';
  audience_barangays: string[];
  status: 'Scheduled' | 'Sent' | 'Cancelled';
  scheduled_at: string;
  sent_at: string | null;
  recipients: number;
  created_by: string;
  created_by_user_id: string;
  /** Chunked fan-out progress (internal): set when the send job splits the audience into `broadcast.chunk` jobs. */
  chunks_total?: number;
  chunks_done?: number;
  /** v1.1.5 progress counters, written by the split and by each chunk (never counted live): residents picked, notices skipped (opted out / already had it), residents in chunks that failed for good, chunks that failed for good. */
  audience_total?: number;
  skipped?: number;
  failed?: number;
  chunks_failed?: number;
}
const NotificationCollections = {
  notificationPreferences: defineCollection<NotificationPreferenceRow>('notification_preferences', [['user_id']]),
  notificationTemplates: defineCollection<NotificationTemplateRow>('notification_templates', [['key']]),
  broadcasts: defineCollection<BroadcastRow>('broadcasts'),
} as const;

const TulongCollections = {
  programWindows: defineCollection<ProgramWindowRow>('program_windows', [['service_key']]),
  tulongPayouts: defineCollection<TulongPayoutRow>('tulong_payouts', [['request_id']], { indexes: [['service_key']], sorted: ['paid_at'] }),
} as const;

const PaymentCollections = {
  payments: defineCollection<PaymentRow>('payments', [['ref'], ['provider_ref']], {
    indexes: [['status'], ['request_id'], ['user_id'], ['account_id'], ['status', 'created_at', 'id']],
    sorted: ['paid_at'],
  }),
  paymentWebhookEvents: defineCollection<PaymentWebhookEventRow>('payment_webhook_events', [['provider', 'event_id']]),
  reconciliations: defineCollection<ReconciliationRow>('reconciliations', [['date']]),
} as const;

const ResidentCollections = {
  individuals: defineCollection<IndividualRow>('individuals', [['account_id']]),
  emergencyContacts: defineCollection<EmergencyContactRow>('emergency_contacts', [['account_id']]),
  profileChanges: defineCollection<ProfileChangeRow>('profile_changes', [], { indexes: [['account_id']] }),
  households: defineCollection<HouseholdRow>('households', [['owner_account_id']], { indexes: [['barangay']] }),
  families: defineCollection<FamilyRow>('families', [['owner_account_id']], { indexes: [['household_id'], ['barangay_id']] }),
  familyMembers: defineCollection<FamilyMemberRow>('family_members', [], {
    indexes: [['family_id'], ['household_id'], ['linked_account_id']],
  }),
  canonicalMemberAliases: defineCollection<Row & { member_id: string; account_id: string }>(
    'canonical_member_aliases',
    [['member_id', 'account_id']],
    { indexes: [['member_id'], ['account_id']] },
  ),
  masterFile: defineCollection<MasterFileRow>('master_file_documents', [['account_id', 'document_type']], { indexes: [['account_id']] }),
  duplicateCandidates: defineCollection<DuplicateCandidateRow>('duplicate_candidates', [['ref'], ['a_account_id', 'b_account_id']], {
    indexes: [['status'], ['a_account_id'], ['b_account_id']],
  }),
} as const;

// ---- Registration verification (Sprint 9). Mirrors the portal review (pages/verify-review.ts) and docs/RESIDENTS_AND_ID.md.

export const VERIFY_CHECK_KEYS = ['details', 'id_photo', 'id_matches', 'face', 'residency', 'no_duplicate'] as const;
export type VerifyCheckKey = (typeof VERIFY_CHECK_KEYS)[number];
export type VerifyChecks = Record<VerifyCheckKey, boolean>;
/** Open: Pending Review | Resubmitted. Closed: Approved | Rejected | Revoked (a later approval revoked by staff). */
export type VerificationStatus = 'Pending Review' | 'Resubmitted' | 'Approved' | 'Rejected' | 'Revoked';

export interface VerificationSubmissionRow extends Row {
  account_id: string;
  user_id: string;
  /** The resident's barangay when submitted (scope key; updated if the resident is transferred while open). */
  barangay: string;
  barangay_id: string;
  /** 1 for the first submission, 2+ for resubmissions. */
  attempt: number;
  id_type: string;
  /** Null only for seeded demo submissions (the demo keeps no ID photos). */
  id_scan_file_id: string | null;
  selfie_file_id: string | null;
  terms_accepted_at: string;
  status: VerificationStatus;
  submitted_at: string;
  checks: VerifyChecks | null;
  /** The review decision (approve, reject, request info). A revocation no longer writes over it (E2E 11 Dec 2026). */
  decided_at: string | null;
  decided_by_user_id: string | null;
  decided_by_name: string | null;
  /**
   * E2E 11 Dec 2026: a revoked approval (status Revoked). Absent on submissions revoked before, whose decided_* hold the
   * revocation instead (submissionDto reads them as such).
   */
  revoked_at?: string | null;
  revoked_by_user_id?: string | null;
  revoked_by_name?: string | null;
  rejection: { reason: string; fixes: string } | null;
  /**
   * v1.1.1: staff asked for more information instead of a plain rejection. The submission is closed as `Rejected`
   * (the existing label; `rejection` carries the same reason and message so older apps show it) and the resident
   * answers with POST /citizen/verification/respond or a full resubmission.
   */
  info_request?: { reason: string; message: string; requested_at: string; requested_by: string } | null;
  /** v1.1.1: on the submission a resident's answer created (it opens as `Resubmitted`). */
  response?: { message: string; at: string; to_submission_id: string } | null;
  source: 'app' | 'seed';
}

const VerificationCollections = {
  verificationSubmissions: defineCollection<VerificationSubmissionRow>('verification_submissions', [], {
    indexes: [['account_id'], ['user_id'], ['status'], ['status', 'created_at', 'id']],
  }),
} as const;

// ---- Service catalogue (Sprint 12). The definition itself is the portal's ServiceDefinition (service-builder schema).

export type ServiceStatus = 'Draft' | 'Published' | 'Paused' | 'Archived';
export interface ServiceRow extends Row {
  key: string;
  kind: 'dokyu' | 'tulong';
  /** The portal item access is granted on (core/nav.ts TAB_ITEMS, or the name at first save for new services). */
  item: string;
  status: ServiceStatus;
  /** The version residents see (null until first published). */
  published_version: number | null;
  /** A saved, unpublished version (the first draft, or the next version of a live service), or null. */
  draft_version: number | null;
  icon: string | null;
  created_by_user_id: string | null;
  created_by_person: string | null;
  /** People the last publish granted this service to (portal ServiceDefinition.granted). */
  granted: string[];
  /**
   * QA6-03 (DOKYU-TWO-SERVICES.md): switched back on by the Super Admin, so its fee and processing time read as samples
   * in the app until a manager publishes a new version (cleared by the next publish). Absent: false.
   */
  sample_values?: boolean;
}
interface ServiceVersionRow extends Row {
  service_key: string;
  /** The definition version (1, 2, …); `version` is the row's optimistic-concurrency counter. */
  number: number;
  /** The full ServiceDefinition JSON (validated against the schema). Requests pin a version. */
  definition: Record<string, unknown>;
  published_at: string | null;
  published_by: string | null;
  /** Requirements that are not mandatory (decision 7: every requirement is mandatory unless listed here). Server metadata: the portal schema has no field for it. */
  optional_requirements: string[];
}

const CatalogCollections = {
  services: defineCollection<ServiceRow>('services', [['key']], { indexes: [['kind']] }),
  serviceVersions: defineCollection<ServiceVersionRow>('service_versions', [['service_key', 'number']], { indexes: [['service_key']] }),
} as const;

// ---- Requests (Sprints 13–15). Fields follow the mobile ServiceRequest JSON (models/service_request.dart), snake_case.

/**
 * BE-11: `kind` tells a real step (the status moved, or the request was filed) from a note written without moving it
 * (payment received, fee assessed, claim code reissued, refund due…), which keeps the current status. Entries written
 * before BE-11 have none: readers use `historyWithKinds` (requests/dto.ts), which treats an entry whose status equals
 * the previous entry's as a note.
 */
export interface RequestHistoryEntry {
  status: string;
  at: string;
  remarks: string | null;
  actor: string;
  by_user_id: string | null;
  kind?: 'step' | 'note';
}
export interface RequestAttachment {
  file_id: string;
  requirement_label: string;
  file_name: string;
  category: 'image' | 'pdf' | 'docx' | 'video' | 'other';
  size_bytes: number;
  added_at: string;
  /** True when the resident reused a file already on record (Master File) instead of uploading again. */
  reused: boolean;
  /** Set when a flagged requirement was replaced: the file it replaced. */
  replaces_file_id: string | null;
}
export interface FlaggedRequirementRow {
  id: string;
  requirement_label: string;
  reason: string;
  flagged_at: string;
  resolved_at: string | null;
  flagged_by: string;
}
export interface RequestReceipt {
  type: 'gcash' | 'maya' | 'onsite' | 'free';
  amount: string;
  reference_number: string;
  date_time: string;
  resident_name: string;
  service_name: string;
  request_reference_number: string;
  /** The paper Official Receipt's number, when the cashier recorded one (Kim, 25 Dec 2026). */
  official_receipt_number?: string | null;
}
export interface RequestAppealRow {
  grounds: string;
  filed_at: string;
  state: 'open' | 'granted' | 'denied';
  decision: string | null;
  decided_at: string | null;
  decided_by: string | null;
  /** Who filed it: 'Citizen' in the app, or the staff member who recorded it at the counter. */
  filed_by: string;
  /** The officer who rejected the request; they may not decide the appeal, unless they are a Super Admin. */
  rejected_by: string;
  rejected_by_user_id: string | null;
}
export interface RequestRelease {
  /** Shown to the resident (notification and request JSON); staff never see it. */
  claim_code: string;
  marked_at: string;
  released_at: string | null;
  released_by: string | null;
  released_to: string | null;
  /** Where to collect it: the barangay hall or the office. */
  pickup: string;
  /** How the claimant was checked at release. */
  method: 'claim_code' | 'id_checked' | null;
  /** v1.1.3: the structured ID check (type + last 4 digits only; never a full number). Null for a claim code or a legacy check. */
  id_check?: { id_type: string; last4: string } | null;
  /** The claim code stops working after this (CLAIM_CODE_DAYS); staff reissue it, or release with an ID check. */
  expires_at: string | null;
}

export interface RequestContact {
  name: string | null;
  barangay: string | null;
  purok: string | null;
  mobile: string | null;
  email: string | null;
}
export interface RequestRow extends Row {
  /** Client idempotency key (unique per applicant): a replay returns the same request. */
  client_uuid: string | null;
  reference_no: string;
  kind: 'dokyu' | 'tulong';
  service_key: string;
  /** The definition version the request was filed with (it keeps that form). */
  service_version: number;
  /** The portal item (access and queues). */
  item: string;
  type_name: string;
  office: string;
  handled_by: 'barangay' | 'lgu';
  barangay: string;
  barangay_id: string;
  applicant_user_id: string | null;
  applicant_account_id: string | null;
  applicant_name: string;
  purpose: string;
  form_fields: Record<string, unknown>;
  /** The contact details the resident confirmed on the form (E2E 25 Dec 2026); null when none were sent. */
  contact?: RequestContact | null;
  status: string;
  status_history: RequestHistoryEntry[];
  attachments: RequestAttachment[];
  flagged_requirements: FlaggedRequirementRow[];
  /** Requirements staff have ticked as received (portal RequirementState.received). Approval needs every one. */
  received_requirements: string[];
  citizen_remarks: string | null;
  admin_remarks: string | null;
  rejection_guidance: string | null;
  expected_days: string;
  requires_payment: boolean;
  fee: string;
  payment_method: string | null;
  receipt: RequestReceipt | null;
  /** The fee of `receipt` was given back, noted when the clean-up took the payment that said so (26 Dec 2026). */
  given_back?: { amount_centavos: number; at: string } | null;
  /**
   * An assistance application of somebody who got the help, cleaned up by its retention rule (decided 26 Dec 2026): what they
   * wrote and uploaded is deleted, who got which help and when stays. Null or absent: nothing was cleaned up.
   */
  cleared_at?: string | null;
  appeal: RequestAppealRow | null;
  release: RequestRelease | null;
  submitted_at: string;
  /** Status changes that end the request (Rejected, Released, Cancelled) set this. */
  closed_at: string | null;
  rejected_at: string | null;
  /** Staff member who claimed the request (Sprint 14). */
  claimed_by_user_id: string | null;
  claimed_by_name: string | null;
  /** 'Mobile App' or 'Barangay Encoder' (walk-in, Sprint 14); 'Imported' for a past record staff imported from a file. */
  source: 'Mobile App' | 'Barangay Encoder' | 'Imported';
  encoded_by_user_id: string | null;
  /** Set when an office fee was assessed for this request (fee "Assessed by the office"). */
  fee_assessed: boolean;
  /** Tulong: the amount the office approved, in centavos (Kim, 25 Dec 2026). What was given is on the payout. */
  amount_approved_centavos?: number | null;
  /**
   * Historical imports (Kim, 20 Nov 2026), only on source 'Imported': the import, the reference number in the file
   * (voucher or control number), what the file said, and, while no resident is linked, the name key that links it later.
   */
  import_id?: string | null;
  source_ref?: string | null;
  imported?: ImportedRequestInfo | null;
  link_key?: string | null;
}
/** What an imported past record's file row said (kept as it was). */
export interface ImportedRequestInfo {
  import_ref: string;
  filename: string;
  file_row: number;
  name_in_file: string;
  name_key: string;
  birthdate: string | null;
  barangay: string;
  reference: string | null;
  remarks: string | null;
  amount_centavos: number | null;
}

// ---- Request chat (BE-10): one thread per request, between the resident and the office staff who can open it.
export type ChatSender = 'resident' | 'staff' | 'auto';
/** One message. Ordered by `seq` (1, 2, … within its request); `at` is when it was sent. */
export interface RequestChatMessageRow extends Row {
  request_id: string;
  seq: number;
  from: ChatSender;
  /** The resident's name, the staff member's role title (never a personal name) or "Automatic reply". */
  author_label: string;
  /** Who sent it (null for an automatic reply). */
  author_user_id: string | null;
  body: string | null;
  photo_file_id: string | null;
  at: string;
  /** The sender's idempotency key (unique per sender). */
  client_uuid: string | null;
}
/** The thread's read model: its id is the request id; it exists once the first message is sent. */
export interface RequestChatRow extends Row {
  request_id: string;
  applicant_user_id: string;
  kind: 'dokyu' | 'tulong';
  item: string;
  barangay: string;
  office: string;
  message_count: number;
  last_message: { from: ChatSender; body_preview: string | null; has_photo: boolean; at: string; message_id: string } | null;
  last_message_at: string | null;
  /** Read markers (message ids) and the unread counts they leave: staff and automatic messages for the resident, resident messages for staff. */
  resident_read_up_to: string | null;
  staff_read_up_to: string | null;
  resident_unread: number;
  staff_unread: number;
  /** The Manila date of the last automatic reply (at most one per chat per day). */
  last_auto_reply_day: string | null;
  /** When the resident was last told about a staff message: staff messages within 2 minutes of it share that notice. */
  last_staff_notice_at: string | null;
}
// ---- Incident chat (owner, 23 Nov 2026): one thread per Sakuna incident report (command case) between the resident who
// filed it and the Command & response staff who can open it. Same mechanics as request chat; its own collections.
/** One message. Ordered by `seq` within its report; same fields as a request chat message with `incident_id`. */
export interface IncidentChatMessageRow extends Row {
  incident_id: string;
  seq: number;
  from: ChatSender;
  author_label: string;
  author_user_id: string | null;
  body: string | null;
  photo_file_id: string | null;
  at: string;
  client_uuid: string | null;
}
/** The thread's read model: its id is the report (command case) id; it exists once the first message is sent. */
interface IncidentChatRow extends Row {
  incident_id: string;
  owner_user_id: string;
  /** The report's office (id and name) and barangay, kept for the staff list's indexed filters. */
  office_id: string;
  office: string;
  barangay: string;
  message_count: number;
  last_message: { from: ChatSender; body_preview: string | null; has_photo: boolean; at: string; message_id: string } | null;
  last_message_at: string | null;
  resident_read_up_to: string | null;
  staff_read_up_to: string | null;
  resident_unread: number;
  staff_unread: number;
  last_auto_reply_day: string | null;
  last_staff_notice_at: string | null;
}
/** A saved reply office staff insert with one tap (at most 30 per office). `office` is the request's office label. */
export interface ChatQuickReplyRow extends Row {
  office: string;
  title: string;
  body: string;
  created_by_user_id: string;
  updated_by_user_id: string;
}
export interface ChatOfficeHoursDay {
  day: number;
  open: string;
  close: string;
}
/** An office's chat settings. Absent: the defaults (sample hours, auto-reply off). */
export interface ChatSettingsRow extends Row {
  office: string;
  auto_reply: { enabled: boolean; message: string; hours: { tz: 'Asia/Manila'; days: ChatOfficeHoursDay[] } };
  updated_by_user_id: string;
}

const RequestCollections = {
  requests: defineCollection<RequestRow>('requests', [['reference_no'], ['applicant_user_id', 'client_uuid']], {
    indexes: [
      ['applicant_user_id'],
      ['applicant_account_id'],
      ['kind', 'status'],
      ['status'],
      ['service_key'],
      ['reference_no'],
      ['link_key'],
      ['kind', 'status', 'created_at', 'id'],
    ],
    sorted: ['submitted_at', 'updated_at'],
  }),
  requestChats: defineCollection<RequestChatRow>('request_chats', [['request_id']], {
    indexes: [['applicant_user_id'], ['kind'], ['barangay'], ['item'], ['office']],
  }),
  requestChatMessages: defineCollection<RequestChatMessageRow>(
    'request_chat_messages',
    [
      ['request_id', 'seq'],
      ['author_user_id', 'client_uuid'],
    ],
    { indexes: [['request_id']] },
  ),
  chatQuickReplies: defineCollection<ChatQuickReplyRow>('chat_quick_replies', [], { indexes: [['office']] }),
  chatSettings: defineCollection<ChatSettingsRow>('chat_settings', [['office']]),
  incidentChats: defineCollection<IncidentChatRow>('incident_chats', [['incident_id']], {
    indexes: [['owner_user_id'], ['office_id'], ['barangay'], ['office']],
  }),
  incidentChatMessages: defineCollection<IncidentChatMessageRow>(
    'incident_chat_messages',
    [
      ['incident_id', 'seq'],
      ['author_user_id', 'client_uuid'],
    ],
    { indexes: [['incident_id']] },
  ),
} as const;

// ---- Support and privacy (Sprint 26)
export const PROBLEM_CATEGORIES = ['App issue', 'Account', 'Dokyu', 'Tulong', 'Emergency', 'Other'] as const;
export interface ProblemReportRow extends Row {
  ref: string;
  client_uuid: string;
  user_id: string;
  account_id: string;
  name: string;
  barangay: string;
  category: (typeof PROBLEM_CATEGORIES)[number];
  screen: string | null;
  text: string;
  app_version: string | null;
  status: 'New' | 'Replied' | 'Closed';
  closed_at: string | null;
  /** BE-18: the note the closing staff member left for the resident, and their name (absent on reports closed before). */
  closing_note?: string | null;
  closed_by?: string | null;
  /** SUP-09 (25 Dec 2026): when the resident last wrote back, which put the report back to New. */
  reopened_at?: string | null;
}
export interface ProblemReplyRow extends Row {
  report_id: string;
  by: string;
  /** Null on a closing note kept in the thread when the resident wrote back (who closed it is stored by name only). */
  by_user_id: string | null;
  text: string;
  /** SUP-09: written by the resident; absent on staff replies. */
  from_resident?: boolean;
  /** SUP-09: when it was said, on a closing note put in the thread later; else created_at. */
  said_at?: string;
}
export interface FaqRow extends Row {
  section: string;
  question: string;
  answer: string;
  status: 'Published' | 'Draft';
  sort: number;
  edited_by: string | null;
}
export type PrivacyType = 'access' | 'correct' | 'delete';
export type PrivacyStatus = 'Pending Review' | 'Under Verification' | 'Released' | 'Rejected';
export interface PrivacyErasure {
  erased: Record<string, number>;
  kept: Array<{ record: string; label: string; count: number; reason: string }>;
  profile_anonymised: boolean;
}
/** S1: how a privacy request reached the LGU: sent in the app, or recorded by staff. */
export type PrivacyVia = 'app' | 'email' | 'counter';
export interface PrivacyRequestRow extends Row {
  ref: string;
  user_id: string;
  account_id: string;
  name: string;
  barangay: string;
  type: PrivacyType;
  details: string | null;
  status: PrivacyStatus;
  handled_by: string | null;
  handled_by_user_id: string | null;
  due_at: string;
  history: Array<{ status: PrivacyStatus; by: string; at: string; note: string | null }>;
  export_file_id: string | null;
  erasure: PrivacyErasure | null;
  completed_at: string | null;
  /** S1. Missing on requests made before it: sent in the app. */
  received_via?: PrivacyVia;
  recorded_by_user_id?: string | null;
  recorded_by?: string | null;
}
const SupportCollections = {
  problemReports: defineCollection<ProblemReportRow>('problem_reports', [['ref'], ['user_id', 'client_uuid']], {
    indexes: [['status'], ['user_id']],
  }),
  problemReplies: defineCollection<ProblemReplyRow>('problem_report_replies', [], { indexes: [['report_id']] }),
  faq: defineCollection<FaqRow>('faq_entries'),
  privacyRequests: defineCollection<PrivacyRequestRow>('privacy_requests', [['ref']], { indexes: [['user_id'], ['completed_at']] }),
} as const;

// ---- Reports (Sprint 27)
export const EXPORT_DATASETS = ['residents', 'requests', 'payments', 'incidents', 'problem_reports'] as const;
export type ExportDataset = (typeof EXPORT_DATASETS)[number];
export interface StaffExportRow extends Row {
  dataset: ExportDataset;
  filters: { status: string | null; barangay: string | null; from: string | null; to: string | null };
  /** The requester's scope frozen at request time: barangays (null = all) and, for requests, visible items per kind. */
  scope: { barangays: string[] | null; items: Record<string, string[] | null> };
  status: 'Queued' | 'Ready' | 'Failed';
  rows: number;
  file_id: string | null;
  error: string | null;
  requested_by: string;
  requested_by_user_id: string;
}
const ReportCollections = {
  staffExports: defineCollection<StaffExportRow>('staff_exports', [], { indexes: [['requested_by_user_id']] }),
} as const;

// ---- Staff notices (owner, 27 Nov 2026): the portal bell's System view and My notifications › System notices.
export const STAFF_NOTICE_CATEGORIES = ['imports', 'exports', 'advisories', 'access', 'sakuna', 'requests', 'system'] as const;
export type StaffNoticeCategory = (typeof STAFF_NOTICE_CATEGORIES)[number];
export type StaffNoticeLevel = 'info' | 'success' | 'warning';
/** One system notice for one staff person (the recipient). Written only by src/modules/staff-notices/service.ts. */
export interface StaffNoticeRow extends Row {
  /** The recipient's user id: the server only ever returns a person's own notices. */
  user_id: string;
  category: StaffNoticeCategory;
  level: StaffNoticeLevel;
  /** Plain words, no HTML. */
  title: string;
  /** May be "". */
  detail: string;
  /** An in-portal path starting with "/" (never a URL), or null. */
  link: string | null;
  link_label: string | null;
  read_at: string | null;
  /** One notice per (recipient, event): a retried job or request never writes a second one. */
  dedupe_key: string;
}
const StaffNoticeCollections = {
  staffNotices: defineCollection<StaffNoticeRow>('staff_notices', [['user_id', 'dedupe_key']], {
    indexes: [['user_id'], ['user_id', 'category'], ['user_id', 'read_at']],
  }),
} as const;

// ---- Dashboards (D2): staff-entered processing targets (Q-58) and Tulong programme budgets (Q-49). Optional inputs.
export interface ServiceTargetRow extends Row {
  service_key: string;
  kind: 'dokyu' | 'tulong';
  /** Working days (Mon–Fri) the office publishes for this service; null = no target. Entered by staff, never parsed. */
  processing_days_max: number | null;
  set_by: string;
  set_by_user_id: string;
}
export interface ProgrammeBudgetRow extends Row {
  service_key: string;
  /** Inclusive Manila dates the budget covers. */
  period_from: string;
  period_to: string;
  amount_centavos: number;
  /** Optional staff note (at most 200 characters), kept in the change history (QA2-18). */
  note?: string | null;
  set_by: string;
  set_by_user_id: string;
}
/** Q-53: the first successful fetch of a resident's own Digital ID (one row per account; the card row is never touched). */
interface ResidentIdClaimRow extends Row {
  account_id: string;
  resident_id: string;
  barangay: string;
  claimed_at: string;
}
const OverviewCollections = {
  residentIdClaims: defineCollection<ResidentIdClaimRow>('resident_id_claims', [['account_id']], { indexes: [['barangay']] }),
  serviceTargets: defineCollection<ServiceTargetRow>('service_targets', [['service_key']]),
  programmeBudgets: defineCollection<ProgrammeBudgetRow>('tulong_programme_budgets', [['service_key', 'period_from']], {
    indexes: [['service_key']],
  }),
} as const;

export const C = {
  reliefRuleHeads: defineCollection<HeadData & Row>('relief_rule_heads', [['program_key']]),
  reliefRulePublications: defineCollection<RulePublicationRow>('relief_rule_publications', [['program_key', 'revision']]),
  reliefRuleHistory: defineCollection<RuleHistoryRow>('relief_rule_history', [['record_id', 'record_version']], {
    indexes: [['program_key']],
  }),
  reliefRuleCommands: defineCollection<RuleCommandRow>('relief_rule_commands', [['actor_user_id', 'client_uuid']]),
  reliefOperations: defineCollection<OperationData & Row>('relief_operations', [['intake_id']]),
  reliefDistributionReferences: defineCollection<Row & ReferenceData>('relief_distribution_references', [['token']], {
    indexes: [['intake_id']],
  }),
  reliefDistributionHeads: defineCollection<Row & { intake_id: string; reference_id: string }>('relief_distribution_heads', [
    ['intake_id'],
  ]),
  reliefPhysicalStates: defineCollection<Row & { intake_id: string; data: PhysicalState }>('relief_physical_states', [['intake_id']]),
  reliefPhysicalCommands: defineCollection<
    Row & {
      actor_user_id: string;
      acting_person_id: string;
      client_uuid: string;
      intake_id: string;
      digest: string;
      kind: PhysicalKind;
      authorization: { program_key: string; office_id: string; barangay_id: string; warehouse_id: string | null };
      original: PhysicalOriginal;
      public_event: { sequence: number; stage: IntakeData['stage']; quantity: string | null; citizen_reason: string | null };
    }
  >('relief_physical_commands', [['actor_user_id', 'client_uuid']], { indexes: [['intake_id']] }),
  reliefCoverageScopes: defineCollection<CoverageScopeRow>('relief_coverage_scopes', [['scope_key']]),
  reliefCoverageEntries: defineCollection<CoverageEntryRow>('relief_coverage_entries', [], { indexes: [['scope_id']] }),
  reliefCoverageEntryMembers: defineCollection<CoverageEntryMemberRow>('relief_coverage_entry_members', [['entry_id', 'member_key']], {
    indexes: [['entry_id'], ['member_key', 'program_key', 'cycle_id', 'item_id']],
  }),
  reliefCoverageReviews: defineCollection<CoverageReviewRow>('relief_coverage_reviews', [], { indexes: [['scope_id']] }),
  reliefCoverageCommands: defineCollection<CoverageCommandRow>('relief_coverage_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['actor_user_id'], ['intake_id']],
  }),
  reliefCoverageClaims: defineCollection<CoverageClaimRow>('relief_coverage_claims', [['intake_id']], {
    indexes: [['scope_id'], ['program_key']],
  }),
  reliefCoverageClaimMembers: defineCollection<CoverageClaimMemberRow>('relief_coverage_claim_members', [['claim_id', 'member_key']], {
    indexes: [['member_key'], ['member_key', 'program_key'], ['member_key', 'program_key', 'cycle_id', 'item_id']],
  }),
  reliefDecisions: defineCollection<ReliefDecisionRow>('relief_decisions', [['intake_id']]),
  reliefTrackingRevisions: defineCollection<Row & { intake_id: string; public_version: number }>('relief_tracking_revisions', [
    ['intake_id'],
  ]),
  evacuationCoverageHeads: defineCollection<
    Row & {
      aggregate_id: string;
      aggregate_version: number;
      history_count: number;
      complete_from_registration: boolean;
      identity_fingerprint: string;
    }
  >('evacuation_coverage_heads', [['aggregate_id']], { indexes: [['complete_from_registration']] }),
  evacuationCoverageMembers: defineCollection<Row & { aggregate_id: string; member_key: string; member_id: string }>(
    'evacuation_coverage_members',
    [['aggregate_id', 'member_key', 'member_id']],
    { indexes: [['member_key'], ['aggregate_id']] },
  ),
  reliefIntakes: defineCollection<IntakeData & Row>('relief_intakes', [], {
    indexes: [['owner_user_id'], ['stage'], ['program_key'], ['barangay_id']],
  }),
  reliefIntakeHistory: defineCollection<IntakeHistoryRow>('relief_intake_history', [['intake_id', 'intake_version']], {
    indexes: [['intake_id']],
  }),
  reliefIntakeCommands: defineCollection<IntakeCommandRow>('relief_intake_commands', [['actor_user_id', 'client_uuid']]),
  reliefIntakeAssignments: defineCollection<AssignmentData & Row>('relief_intake_assignments', [['person_id', 'scope_key']], {
    indexes: [['person_id']],
  }),
  reliefIntakeAssignmentHistory: defineCollection<IntakeAssignmentHistoryRow>(
    'relief_intake_assignment_history',
    [['assignment_id', 'assignment_version']],
    { indexes: [['assignment_id']] },
  ),
  reliefWarehouses: defineCollection<ReliefWarehouse>('relief_warehouses', [], { indexes: [['office_id'], ['barangay_id']] }),
  reliefItems: defineCollection<ReliefItem>('relief_items', [], { indexes: [['office_id']] }),
  reliefCycles: defineCollection<ReliefCycle>('relief_cycles', [['office_id', 'code']], { indexes: [['office_id'], ['event_id']] }),
  reliefLots: defineCollection<ReliefLot>('relief_lots', [['warehouse_id', 'item_id', 'lot_code']], {
    indexes: [['warehouse_id'], ['item_id']],
  }),
  reliefRequests: defineCollection<ReliefRequest>('relief_requests', [], {
    indexes: [['warehouse_id'], ['item_id'], ['cycle_id'], ['owner_user_id'], ['phase']],
  }),
  reliefReviews: defineCollection<ReliefReview & Row>('relief_administrative_reviews', [['request_id', 'review_version']], {
    indexes: [['request_id']],
  }),
  reliefCommands: defineCollection<ReliefCommandRow>('relief_commands', [['actor_user_id', 'client_uuid']]),
  reliefStockMovements: defineCollection<ReliefStockMovementRow>(
    'relief_stock_movements',
    [
      ['actor_user_id', 'command_uuid'],
      ['lot_id', 'lot_after_version'],
    ],
    { indexes: [['lot_id'], ['item_id'], ['warehouse_id'], ['kind']] },
  ),
  reliefAccess: defineCollection<ReliefAccessRow>('relief_access', [['person_id']]),
  reliefHistory: defineCollection<ReliefHistoryRow>('relief_request_history', [], { indexes: [['request_id']] }),
  evacuationFamilies: defineCollection<EvacuationRow>('evacuation_families', [['family_id']], {
    indexes: [['office_id'], ['barangay_id'], ['owner_user_id']],
  }),
  evacuationDrafts: defineCollection<EvacuationDraft>('evacuation_drafts', [], { indexes: [['aggregate_id'], ['actor_user_id']] }),
  evacuationMembers: defineCollection<EvacuationMemberRow>('evacuation_members', [['member_id'], ['identity_key']], {
    indexes: [['aggregate_id'], ['centre_id'], ['family_id']],
  }),
  evacuationCommands: defineCollection<EvacuationCommandRow>('evacuation_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['aggregate_id']],
  }),
  evacuationHistory: defineCollection<EvacuationHistoryRow>('evacuation_history', [], {
    indexes: [['aggregate_id'], ['aggregate_id', 'action']],
  }),
  evacuationAssistance: defineCollection<EvacuationAssistance>('evacuation_assistance', [], { indexes: [['aggregate_id']] }),
  evacuationAssistanceHistory: defineCollection<EvacuationAssistanceHistoryRow>('evacuation_assistance_history', [], {
    indexes: [['aggregate_id'], ['assistance_id']],
  }),
  evacuationRequests: defineCollection<EvacuationRequestRow>('evacuation_requests', [], { indexes: [['aggregate_id'], ['owner_user_id']] }),
  evacuationAccess: defineCollection<EvacuationAccessRow>('evacuation_office_access', [['person_id']]),
  alertAdvisories: defineCollection<AlertRow>('alert_advisories', [['advisory_id']], {
    // Server items (25 Dec 2026): the last two find what an advisory replaces and what replaces it.
    indexes: [['office_id'], ['state'], ['replaces_id'], ['superseded_by']],
  }),
  alertCommunities: defineCollection<AlertCommunityRow>('alert_communities', [], { indexes: [['office_id'], ['barangay_id']] }),
  // BE-21 (owner, 18 Nov 2026, "Allow overlapping groups"): one membership per (community, resident), so a resident can
  // be in several communities. Existing rows already carry both fields, so no row changes; only the key does.
  alertMemberships: defineCollection<AlertMembershipRow>('alert_memberships', [['community_id', 'user_id']], {
    indexes: [['community_id'], ['user_id']],
  }),
  alertAccess: defineCollection<AlertAccessRow>('alert_office_access', [['person_id']]),
  alertTargetHistory: defineCollection<AlertTargetHistoryRow>('alert_target_history', [], {
    indexes: [['target_id'], ['kind'], ['office_id'], ['barangay_id']],
  }),
  alertCommands: defineCollection<AlertCommandRow>('alert_commands', [['actor_user_id', 'client_uuid']]),
  alertHistory: defineCollection<AlertHistoryRow>('alert_history', [], { indexes: [['advisory_id']] }),
  alertAreas: defineCollection<AlertAreaRow>('alert_areas', [['advisory_id', 'barangay_id']], {
    indexes: [['office_id'], ['barangay_id'], ['advisory_id']],
  }),
  alertOutreach: defineCollection<AlertOutreachRow>('alert_outreach', [], { indexes: [['advisory_id'], ['community_id']] }),
  alertFollowups: defineCollection<AlertFollowupRow>('alert_followups', [], {
    indexes: [['advisory_id'], ['community_id'], ['office_id']],
  }),
  alertFollowupHistory: defineCollection<AlertFollowupHistoryRow>('alert_followup_history', [], {
    indexes: [['followup_id'], ['advisory_id']],
  }),
  alertDeliveries: defineCollection<AlertDeliveryRow>('alert_deliveries', [], {
    // The last one finds the next messages to send without reading all that wait (a town's worth, for every 10 sent).
    indexes: [['advisory_id'], ['user_id'], ['state'], ['advisory_id', 'state', 'created_at', 'id']],
  }),
  alertReceipts: defineCollection<AlertReceiptRow>('alert_receipts', [['provider', 'event_id']], { indexes: [['delivery_id']] }),
  alertDeliveryHistory: defineCollection<AlertDeliveryHistoryRow>('alert_delivery_history', [], {
    indexes: [['delivery_id'], ['attempt_id']],
  }),
  // BE-24 (owner, 19 Nov 2026): the residents a published advisory reached. A published advisory reads normally to them
  // whatever happens to its audiences afterwards; residents added later are not in it.
  alertRecipients: defineCollection<AlertRecipientRow>('alert_recipients', [['advisory_id', 'user_id']], {
    indexes: [['advisory_id'], ['user_id']],
  }),
  alertLegacySources: defineCollection<AlertLegacySourceRow>('alert_legacy_sources', [['advisory_id']]),
  commandAdmissions: defineCollection<CommandAdmissionRow>('command_admissions', [['incident_id', 'revision']], {
    indexes: [['incident_id']],
  }),
  commandAdmissionClaims: defineCollection<CommandAdmissionClaim>('command_admission_claims', [['source_key', 'member_id']], {
    indexes: [['incident_id']],
  }),
  commandAdmissionReviews: defineCollection<CommandAdmissionReview>('command_admission_reviews', [], { indexes: [['incident_id']] }),
  commandCases: defineCollection<CommandCaseRow>('command_cases', [['incident_id']], {
    indexes: [['owner_user_id'], ['office_id'], ['barangay_id'], ['barangay'], ['phase'], ['event_id']],
  }),
  commandResources: defineCollection<CommandResourceRow>('command_resources', [], { indexes: [['office_id'], ['kind']] }),
  commandAssignments: defineCollection<CommandAssignmentRow>('command_assignments', [], {
    indexes: [['incident_id'], ['office_id'], ['state']],
  }),
  commandHandoffs: defineCollection<CommandHandoffRow>('command_handoffs', [], {
    indexes: [['incident_id'], ['receiver_user_id'], ['destination_office_id'], ['barangay_id'], ['event_id']],
  }),
  // E2E 11 Dec 2026: person_id as a plain index too (migration 0017), for the same reason as staff_profiles.person_id.
  commandAccess: defineCollection<CommandAccessRow>('command_office_access', [['person_id']], { indexes: [['person_id']] }),
  commandCommands: defineCollection<CommandCommandRow>('command_commands', [['actor_user_id', 'client_uuid']]),
  commandHistory: defineCollection<CommandHistoryRow>('command_history', [], { indexes: [['incident_id']] }),
  commandSeen: defineCollection<CommandSeenRow>('command_seen', [['incident_id']]),
  commandResourceHistory: defineCollection<CommandResourceHistoryRow>('command_resource_history', [], { indexes: [['resource_id']] }),
  commandPersonReservations: defineCollection<CommandPersonReservationRow>('command_person_reservations', [['person_id']], {
    indexes: [['assignment_id'], ['incident_id']],
  }),
  commandResourceAreas: defineCollection<CommandResourceAreaRow>('command_resource_areas', [['resource_id', 'barangay_id']], {
    indexes: [['resource_id'], ['office_id'], ['barangay_id']],
  }),
  disasterReports: defineCollection<DisasterReportRow>('disaster_report_snapshots', [['actor_user_id', 'client_uuid']], {
    indexes: [['event_id', 'scope_key']],
  }),
  reportAccess: defineCollection<ReportAccessRow>('report_office_access', [['person_id']]),
  improvements: defineCollection<ImprovementRow>('report_improvements', [], {
    indexes: [['report_id'], ['event_id'], ['barangay_id'], ['office_id']],
  }),
  improvementHistory: defineCollection<ImprovementHistoryRow>('report_improvement_history', [], {
    indexes: [['improvement_id'], ['event_id'], ['report_id'], ['office_id'], ['barangay_id']],
    sorted: ['recorded_at'],
  }),
  improvementCommands: defineCollection<ImprovementCommandRow>('report_improvement_commands', [['actor_user_id', 'client_uuid']]),
  damageEvents: defineCollection<DamageEventRow>('damage_events', [['client_uuid'], ['key']]),
  damageAssessments: defineCollection<DamageRow>('damage_assessments', [['event_id', 'barangay_id'], ['client_uuid']], {
    indexes: [['event_id'], ['barangay'], ['barangay_id'], ['office_id']],
  }),
  damageAccess: defineCollection<DamageAccessRow>('damage_office_access', [['person_id']]),
  centreTeams: defineCollection<CentreTeamRow>('centre_teams', [['event_id', 'centre_id']], { indexes: [['event_id']] }),
  centreTeamHistory: defineCollection<CentreTeamHistoryRow>('centre_team_history', [], { indexes: [['team_id'], ['event_id']] }),
  disasterSitreps: defineCollection<DisasterSitrepRow>(
    'disaster_sitreps',
    [
      ['event_id', 'number'],
      ['actor_user_id', 'client_uuid'],
    ],
    { indexes: [['event_id']] },
  ),
  reliefLists: defineCollection<ReliefListRow>('relief_lists', [['actor_user_id', 'client_uuid']], { indexes: [['cycle_id']] }),
  reliefListFamilies: defineCollection<ReliefListFamilyRow>('relief_list_families', [['list_id', 'family_id']], {
    indexes: [['family_id']],
  }),
  reliefListHandouts: defineCollection<ReliefListHandoutRow>('relief_list_handouts', [['actor_user_id', 'client_uuid']], {
    indexes: [['list_id'], ['row_id'], ['cycle_id']],
  }),
  casualties: defineCollection<CasualtyRow>('casualties', [['actor_user_id', 'client_uuid']], { indexes: [['event_id']] }),
  casualtyHistory: defineCollection<CasualtyHistoryRow>('casualty_history', [], { indexes: [['casualty_id']] }),
  casualtyLists: defineCollection<CasualtyListRow>(
    'casualty_lists',
    [
      ['event_id', 'number'],
      ['actor_user_id', 'client_uuid'],
    ],
    { indexes: [['event_id']] },
  ),
  barangayUpdates: defineCollection<BarangayUpdateRow>('barangay_updates', [['actor_user_id', 'client_uuid']], {
    indexes: [['barangay_id'], ['status'], ['kind']],
  }),
  imports: defineCollection<ImportJobRow>('imports', [['ref'], ['actor_user_id', 'client_uuid']], { indexes: [['kind']] }),
  importRows: defineCollection<ImportRowRow>('import_rows', [['import_id', 'row_no']], {
    indexes: [['import_id'], ['import_id', 'group_key']],
  }),
  evacueeRecords: defineCollection<EvacueeRecordRow>('evacuee_records', [], {
    indexes: [['event_id'], ['import_id'], ['event_id', 'person_key']],
  }),
  damageCommands: defineCollection<DamageCommandRow>('damage_commands', [['actor_user_id', 'client_uuid']]),
  damageHistory: defineCollection<DamageHistoryRow>('damage_history', [], { indexes: [['assessment_id']], sorted: ['recorded_at'] }),
  preparednessAssessments: defineCollection<AssessmentRow>('preparedness_assessments', [['barangay_id']], { indexes: [['barangay']] }),
  preparednessChecklists: defineCollection<ChecklistRow>('preparedness_checklists', [['owner_account_id']], {
    indexes: [['family_id'], ['household_id']],
  }),
  preparednessHistory: defineCollection<PreparednessHistoryRow>('preparedness_history', [], { indexes: [['entity', 'entity_id']] }),
  vulnerability: defineCollection<VulnerabilityRow>('family_vulnerability', [['family_id']], {
    indexes: [['owner_account_id'], ['household_id']],
  }),
  vulnerabilityHistory: defineCollection<VulnerabilityHistoryRow>('family_vulnerability_history', [], { indexes: [['family_id']] }),
  barangays: defineCollection<BarangayRow>('barangays', [['code'], ['name']]),
  offices: defineCollection<OfficeRow>('offices', [['key']], { indexes: [['name']] }),
  statusLabels: defineCollection<StatusLabelRow>('status_labels', [['key'], ['label']]),
  systemSettings: defineCollection<SystemSettingRow>('system_settings', [['key']]),
  referenceSequences: defineCollection<ReferenceSequenceRow>('reference_sequences', [['prefix', 'year']]),
  ...IdentityCollections,
  ...AccessCollections,
  ...AuditCollections,
  ...FileCollections,
  ...EventCollections,
  ...ResidentCollections,
  ...PaymentCollections,
  ...TulongCollections,
  ...IdCollections,
  ...SakunaCollections,
  ...ContentCollections,
  ...AppContentCollections,
  ...DirectoryCollections,
  ...NotificationCollections,
  ...SupportCollections,
  ...ReportCollections,
  ...StaffNoticeCollections,
  ...OverviewCollections,
  ...VerificationCollections,
  ...CatalogCollections,
  ...RequestCollections,

  checkoutCohorts: defineCollection<Row & z.infer<typeof CheckoutSchemas.CohortData>>('synthetic_checkout_cohorts', [['key']]),
  checkoutPolicies: defineCollection<Row & z.infer<typeof CheckoutSchemas.PolicyData>>('synthetic_checkout_policies', [['source_id']], {
    indexes: [['office_id']],
  }),
  checkoutPolicyHistory: defineCollection<Row & { policy_id: string; snapshot: z.infer<typeof CheckoutSchemas.Policy> }>(
    'synthetic_checkout_policy_history',
    [],
    { indexes: [['policy_id']] },
  ),
  checkoutDrafts: defineCollection<Row & z.infer<typeof CheckoutSchemas.DraftData>>('synthetic_checkout_drafts', [], {
    indexes: [['aggregate_id'], ['actor_user_id']],
  }),
  checkoutCommands: defineCollection<Row & z.infer<typeof CheckoutSchemas.CommandData>>(
    'synthetic_checkout_commands',
    [['actor_user_id', 'client_uuid']],
    { indexes: [['aggregate_id']] },
  ),
  checkoutEvents: defineCollection<Row & z.infer<typeof CheckoutSchemas.EventData>>(
    'synthetic_checkout_events',
    [['actor_user_id', 'command_uuid']],
    { indexes: [['source_id'], ['aggregate_id']] },
  ),
  checkoutJournal: defineCollection<Row & z.infer<typeof CheckoutSchemas.JournalData>>(
    'synthetic_checkout_journal',
    [['actor_user_id', 'command_uuid']],
    { indexes: [['source_id'], ['aggregate_id']] },
  ),
  arrivalCohorts: defineCollection<Row & z.infer<typeof ArrivalCohortData>>('synthetic_arrival_cohorts', [['key']]),
  arrivalSources: defineCollection<Row & z.infer<typeof ArrivalSourceData>>('synthetic_arrival_sources', [['centre_id']], {
    indexes: [['office_id']],
  }),
  arrivalCounters: defineCollection<Row & z.infer<typeof ArrivalCounterData>>('synthetic_arrival_counters', [['source_id']]),
  arrivalDrafts: defineCollection<Row & z.infer<typeof ArrivalDraftData>>('synthetic_arrival_drafts', [], {
    indexes: [['aggregate_id'], ['actor_user_id']],
  }),
  arrivalCommands: defineCollection<Row & z.infer<typeof ArrivalCommandData>>(
    'synthetic_arrival_commands',
    [['actor_user_id', 'client_uuid']],
    { indexes: [['aggregate_id']] },
  ),
  arrivalEvents: defineCollection<Row & z.infer<typeof ArrivalEventData>>('synthetic_arrival_events', [['actor_user_id', 'command_uuid']], {
    indexes: [['source_id'], ['aggregate_id']],
  }),
  planningSources: defineCollection<PlanningSourceRow>('evacuation_planning_sources', [], { indexes: [['family_id'], ['office_id']] }),
  reviewTrust: defineCollection<ReviewTrustRow>('centre_review_trust', [['configuration_id']]),
  reviewCases: defineCollection<ReviewCaseRow>('centre_review_cases', [], { indexes: [['configuration_id']] }),
  reviewDecisions: defineCollection<ReviewDecisionRow>('centre_review_decisions', [['case_id']], { indexes: [['configuration_id']] }),
  reviewLineage: defineCollection<ReviewLineageRow>('centre_review_lineage', [['configuration_id']]),
  reviewProvenance: defineCollection<ReviewProvenanceRow>('centre_review_provenance', [['configuration_id']]),
  reviewCommands: defineCollection<ReviewCommandRow>('centre_review_commands', [['actor_user_id', 'client_uuid']], {
    indexes: [['configuration_id']],
  }),
  reviewEvents: defineCollection<ReviewEventRow>('centre_review_events', [], { indexes: [['configuration_id'], ['case_id']] }),
} as const;
