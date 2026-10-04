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

export const C = {
  barangays: defineCollection<BarangayRow>('barangays', [['code'], ['name']]),
  offices: defineCollection<OfficeRow>('offices', [['key']]),
  statusLabels: defineCollection<StatusLabelRow>('status_labels', [['key'], ['label']]),
  systemSettings: defineCollection<SystemSettingRow>('system_settings', [['key']]),
  referenceSequences: defineCollection<ReferenceSequenceRow>('reference_sequences', [['prefix', 'year']]),
} as const;
