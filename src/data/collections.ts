import { defineCollection, type Row } from '../ports/repository.ts';
import type { StatusKind } from '../modules/reference/data.ts';

/** Every collection (a table in the future Postgres adapter) and its unique keys. */

export interface BarangayRow extends Row {
  code: string;
  name: string;
  alt_name: string | null;
  population_2020: number;
  hall_address: string | null;
}
export interface OfficeRow extends Row {
  key: string;
  name: string;
  head_title: string;
  group: string;
  basis: string;
}
export interface StatusLabelRow extends Row {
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
export interface ReferenceSequenceRow extends Row {
  prefix: string;
  year: number;
  next_val: number;
}



// ---- Identity (Sprint 3)

export type UserKind = 'citizen' | 'staff';
export interface UserRow extends Row {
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
  demo: boolean;
}

export type Sex = 'Male' | 'Female' | 'Prefer not';
export interface ResidentAccountRow extends Row {
  user_id: string;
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
}

export type DevicePlatform = 'android' | 'ios' | 'web';
export interface DeviceRow extends Row {
  user_id: string;
  /** Push token (FCM later). Stored only; the mock channel (Sprint 7) records what would be sent. */
  push_token: string;
  platform: DevicePlatform;
  app_version: string | null;
  last_seen_at: string;
}

export interface MockIdentityRow extends Row {
  email: string | null;
  mobile: string | null;
  /** null for identities created by phone OTP. */
  password_hash: string | null;
  display_name: string;
}

export interface MockOtpChallengeRow extends Row {
  mobile: string;
  expires_at: string;
  attempts: number;
  consumed_at: string | null;
}

export const IdentityCollections = {
  users: defineCollection<UserRow>('users', [['auth_uid'], ['email'], ['mobile']]),
  residentAccounts: defineCollection<ResidentAccountRow>('resident_accounts', [['user_id'], ['resident_no']]),
  devices: defineCollection<DeviceRow>('devices', [['push_token']]),
  mockIdentities: defineCollection<MockIdentityRow>('mock_identities', [['email'], ['mobile']]),
  mockOtpChallenges: defineCollection<MockOtpChallengeRow>('mock_otp_challenges'),
} as const;

export const C = {
  barangays: defineCollection<BarangayRow>('barangays', [['code'], ['name']]),
  offices: defineCollection<OfficeRow>('offices', [['key']]),
  statusLabels: defineCollection<StatusLabelRow>('status_labels', [['key'], ['label']]),
  systemSettings: defineCollection<SystemSettingRow>('system_settings', [['key']]),
  referenceSequences: defineCollection<ReferenceSequenceRow>('reference_sequences', [['prefix', 'year']]),
  ...IdentityCollections,
} as const;
