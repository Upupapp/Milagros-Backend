/**
 * Historical imports (Kim, 20 Nov 2026): what one kind of import (citizen registry, MSWDO Tulong history, …) tells the
 * shared engine (./routes.ts). A new kind is one file exporting an `ImportHandler`, added to KINDS in ./registry.ts.
 *
 * The engine reads the file, matches its columns, turns cells into values (./fields.ts), keeps the import and its rows,
 * makes re-sending a row safe, and writes the audit rows. The kind says who may import, which columns there are, and
 * what a row means: whether it is a duplicate, what it links to, what it creates, and how undo removes it.
 */
import type { ImportFill, ImportJobContext, ImportJobRow, ImportRecordRef, ImportRowRow } from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Person } from '../access/portal/types.ts';
import type { StaffContext } from '../access/service.ts';
import type { FieldDef, Normalized } from './fields.ts';

/** Staff's answer for one row: link it to this resident account (or to none), or leave the row out. */
export interface Choice {
  link_to?: string | undefined;
  skip?: boolean | undefined;
}
export interface Candidate {
  id: string;
  name: string;
  detail: string;
}

/** One file row after its cells became values. `errors`: missing or unreadable cells. */
export interface PreparedRow {
  row_no: number;
  cells: string[];
  values: Normalized;
  errors: string[];
  choice: Choice | null;
  /** Set by the kind's `plan` (rows that belong together, and this row's part in them). */
  group_key: string | null;
  role: string | null;
}

export type CheckOutcome = 'ok' | 'error' | 'duplicate' | 'linked' | 'possible';
export interface CheckResult {
  row_no: number;
  outcome: CheckOutcome;
  messages: string[];
  candidates?: Candidate[];
}

export interface WriteResult {
  outcome: 'created' | 'linked' | 'duplicate';
  record_id: string | null;
  record_ref: string | null;
  message: string;
  /** What the row created, with each record's version right after (undo removes only what is still that version). */
  created: ImportRecordRef[];
  /** residents with on_match fill: the blanks it filled on an existing record (undo empties them again). */
  filled?: ImportFill[];
}

/** A row that cannot be saved; the message is for staff ("Barangay is missing."). Nothing the row wrote is kept. */
export class RowProblem extends Error {}

export interface ImportContext {
  tx: RepositoryFactory;
  deps: Deps;
  staff: StaffContext;
  now: Date;
  /** Manila date. */
  today: string;
  /** Reference data read once per request (barangays, services, a barangay's accounts). */
  memo: <T>(key: string, load: () => Promise<T>) => Promise<T>;
  /** What the whole import is tied to, chosen at start (the disaster a past evacuee list belongs to); null for most kinds. */
  context: ImportJobContext | null;
}

export interface ImportHandler {
  kind: string;
  /** What staff call it ("Resident registry"). */
  label: string;
  /** The portal tab, the sub function the import sits on, and the action it needs. */
  tab: string;
  sub: string;
  action: string;
  /**
   * May this person import this kind at all. The engine also asks for whole-municipality access (./routes.ts); rows can
   * still be refused one by one.
   */
  allowed(p: Person): boolean;
  fields(tx: RepositoryFactory): Promise<FieldDef[]>;
  /** Two example rows for the template, one cell per field in `fields` order. */
  examples: string[][];
  /** Lines for the template's Instructions sheet. */
  notes: string[];
  /** The dry run: what each row would do. Writes nothing. */
  check(c: ImportContext, rows: PreparedRow[]): Promise<CheckResult[]>;
  /** The order rows of one batch are saved in, with their group and part (a household's head before its members). */
  plan(c: ImportContext, imp: ImportJobRow, rows: PreparedRow[]): Promise<PreparedRow[]>;
  /** Saves one row (inside its own unit of work); throws RowProblem when it cannot. A duplicate creates nothing. */
  write(c: ImportContext, imp: ImportJobRow, row: PreparedRow): Promise<WriteResult>;
  /**
   * The kind's file is a numbered form whose unused lines keep row numbers and formula results (the Pre-Disaster
   * Profile): such a line (`isBlankFormLine`) is a blank line, left out and counted, not a row that needs fixing.
   */
  numberedForm?: boolean;
  /** The kind's own template file (the LGU form staff already fill in), sent instead of a generated one. */
  templateFile?(): { bytes: Buffer; filename: string };
  /** Checks the import's `context` (dry run and start). A kind without this takes none. */
  checkContext?(c: ImportContext, context: ImportJobContext | null): Promise<void>;
  /** When staff finish the import: anything the kind does then, in a plain sentence (or null). */
  finish?(c: ImportContext, imp: ImportJobRow, rows: ImportRowRow[]): Promise<string | null>;
  /** Removes what the rows created, if unchanged since; returns the rows kept and why. */
  undo(c: ImportContext, imp: ImportJobRow, rows: ImportRowRow[]): Promise<Array<{ row_no: number; reason: string }>>;
}
