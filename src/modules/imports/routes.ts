/**
 * Historical imports (Kim, 20 Nov 2026): bring existing records into the system from a spreadsheet (citizen registry,
 * MSWDO Tulong history; Sakuna kinds later), one shared engine for every kind (./kinds.ts, ./registry.ts).
 *
 * The flow, after the Esperanza project's imports:
 * 1. GET  /staff/imports/{kind}/template: the standard template (.xlsx: the columns, two example rows, Instructions).
 * 2. POST /staff/imports/{kind}/parse: the uploaded file read on the server (.xlsx or CSV): its header row, its rows,
 *    and a suggested matching of its columns to the fields (column names may differ). Writes nothing.
 * 3. POST /staff/imports/{kind}/check: the dry run: per row ok, error (missing, invalid), duplicate, linked or possible
 *    (with up to 5 candidates to choose from). Writes nothing.
 * 4. POST /staff/imports: starts an import (IMP-YYYY-NNNN) with the file name and the column matching.
 * 5. POST /staff/imports/{id}/rows: saves rows in batches of up to 500. A row already saved (or found a duplicate)
 *    answers with what it got the first time; a row that failed is tried again, with the cells sent now, so fixing a row
 *    and sending it again never duplicates the others.
 * 6. POST /staff/imports/{id}/finish; GET …/rows?outcome=failed and …/rows.csv to fix and re-import what failed.
 * 7. POST /staff/imports/{id}/undo: removes what the import created and nobody changed since; the rest is listed.
 *
 * A new import of a corrected file is safe too: each kind skips rows already in the system (its duplicate rule).
 */
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  C,
  type ImportCounts,
  type ImportJobRow,
  type ImportMapping,
  type ImportOutcome,
  type ImportRowRow,
} from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { pageAfterId } from '../../lib/pagination.ts';
import { manilaDate } from '../../lib/time.ts';
import { exportFileName, templateFileName } from '../../lib/file-names.ts';
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, SheetError, readTable } from '../../lib/xlsx-read.ts';
import { xlsxBook } from '../../lib/xlsx.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { tabByKey, visibleBarangays } from '../access/engine.ts';
import type { Person } from '../access/portal/types.ts';
import { assertSub, denyMissingAction, requireStaff, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { toCsv } from '../reports/service.ts';
import { notifyStaff } from '../staff-notices/service.ts';
import { scanUpload } from '../files/scan.ts';
import {
  columnNames,
  guessHeaderRow,
  isBlankFormLine,
  isBlankRow,
  isTotalRow,
  normalizeRow,
  optionOf,
  suggestMapping,
  type FieldDef,
} from './fields.ts';
import { RowProblem, type ImportContext, type ImportHandler, type PreparedRow } from './kinds.ts';
import type { ImportJobContext } from '../../data/collections.ts';
import { KIND_KEYS, handlerOf } from './registry.ts';

const MAX_BATCH = 500;
const MAX_CELLS = 200;
const OUTCOMES = ['created', 'linked', 'duplicate', 'failed', 'skipped'] as const;
const bearer = [{ bearerAuth: [] }];
const base = { tags: ['imports'], security: bearer };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const Kind = z.enum(KIND_KEYS).meta({
  description:
    '`residents` (Residents › Resident registry, needs Import residents), `tulong_history` (Tulong › Applications, needs Import past records), or the Sakuna ' +
    'history kinds `disasters`, `incidents` and `evacuees` (Sakuna › Reports & executive View, needs Import records)',
});
const Context = z
  .object({
    event_id: z.uuid().optional().meta({ description: 'evacuees: the disaster the list belongs to (required for that kind)' }),
    on_match: z.enum(['skip', 'fill']).optional().meta({
      description:
        'residents: what to do with a person already in the registry (same name, date of birth and barangay). skip (default): leave the record as it is; fill: fill in only the details the record is missing (Esperanza’s option; nothing already filled in is changed, and undo empties them again).',
    }),
  })
  .strict()
  .meta({
    id: 'ImportContext',
    description:
      'What the whole import is tied to: `evacuees` its disaster; `residents` optionally `on_match`; the other kinds refuse one.',
  });
const Field = z
  .object({
    key: z.string(),
    label: z.string(),
    required: z.boolean(),
    kind: z.enum(['text', 'date', 'month', 'number', 'enum']).meta({
      description: 'month: a month or only a year, such as 2019-03, 03/2019, Mar 2019 or 2019',
    }),
    options: z.array(z.string()).optional().meta({ description: 'enum: the allowed values' }),
    option_labels: z
      .record(z.string(), z.string())
      .optional()
      .meta({ description: 'enum: how to show an option that is a stored key (e.g. storm_surge → Storm surge)' }),
    hint: z.string(),
  })
  .meta({ id: 'ImportField' });
const Mapping = z
  .object({
    fields: z
      .record(
        z.string(),
        z
          .number()
          .int()
          .min(0)
          .max(MAX_CELLS - 1)
          .nullable(),
      )
      .meta({ description: 'Field key → the file column (0-based) it is read from, or null' }),
    values: z
      .record(z.string(), z.record(z.string(), z.string().max(200)))
      .optional()
      .meta({ description: 'Per field, a cell value → the option it means (e.g. barangay {"Poblacion Tawad": "Tawad"}); for enum fields' }),
  })
  .strict()
  .meta({ id: 'ImportMapping' });
const Cells = z.array(z.string().max(1000)).max(MAX_CELLS);
const Choice = z
  .object({
    link_to: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .meta({ description: 'A resident account id to link the row to, or "none" to save it with the name only (Tulong past records)' }),
    skip: z.boolean().optional().meta({ description: 'Leave this row out (outcome skipped)' }),
  })
  .strict();
const RowIn = z.object({ row_no: z.number().int().min(1).max(1_000_000), values: Cells, choice: Choice.optional() }).strict();
const Counts = z.object({
  created: z.number().int(),
  linked: z.number().int(),
  duplicate: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
});
const ImportDto = z
  .object({
    id: z.string(),
    ref: z.string(),
    kind: z.string(),
    kind_label: z.string(),
    filename: z.string(),
    columns: z.array(z.string()),
    status: z.enum(['open', 'finished', 'undone']),
    mapping: Mapping,
    counts: Counts,
    created_by: z.string(),
    created_at: z.string(),
    finished_at: z.string().nullable(),
    finished_by: z.string().nullable(),
    finish_note: z.string().nullable().meta({ description: 'What finishing did besides closing it (e.g. past Tulong records linked)' }),
    undone_at: z.string().nullable(),
    undone_by: z.string().nullable(),
    undone_reason: z.string().nullable(),
    undo_kept: z
      .array(z.object({ row_no: z.number().int(), reason: z.string() }))
      .meta({ description: 'Rows whose records undo kept, because they changed after the import' }),
    context: Context.nullable(),
    total_rows: z.number().int().nullable().meta({
      description:
        'The rows of the file, as sent at start (null on older imports). Fewer saved rows on an open import: the rest were never sent (“990 rows were never sent”)',
    }),
    undo_removed: z.object({ created: z.number().int(), linked: z.number().int() }).nullable().meta({
      description: 'After undo: the records it removed, by their rows’ outcome (counts keep what the import did). Null before undo',
    }),
    version: z.number().int(),
  })
  .meta({ id: 'Import' });
const RowResult = z
  .object({
    row_no: z.number().int(),
    outcome: z.enum(OUTCOMES),
    record_id: z.string().nullable(),
    record_ref: z.string().nullable().meta({ description: 'The resident number or reference number' }),
    message: z.string(),
    replayed: z.boolean().meta({ description: 'Already saved by an earlier send: this is what it got then (nothing new was saved)' }),
  })
  .meta({ id: 'ImportRowResult' });
const StoredRow = z
  .object({
    row_no: z.number().int(),
    outcome: z.enum(OUTCOMES),
    record_id: z.string().nullable(),
    record_ref: z.string().nullable(),
    message: z.string(),
    values: z.array(z.string()),
    undone: z.boolean(),
  })
  .meta({ id: 'ImportRow' });
const IdParams = z.object({ id: z.uuid() });
const KindParams = z.object({ kind: Kind });

const dto = (h: ImportHandler | undefined, r: ImportJobRow) => ({
  id: r.id,
  ref: r.ref,
  kind: r.kind,
  kind_label: h?.label ?? r.kind,
  filename: r.filename,
  columns: r.columns,
  status: r.status,
  mapping: { fields: r.mapping.fields, values: r.mapping.values },
  counts: r.counts,
  created_by: r.created_by,
  created_at: r.created_at,
  finished_at: r.finished_at,
  finished_by: r.finished_by,
  finish_note: r.finish_note,
  undone_at: r.undone_at,
  undone_by: r.undone_by,
  undone_reason: r.undone_reason,
  undo_kept: r.undo_kept,
  context: r.context ?? null,
  total_rows: r.total_rows ?? null,
  undo_removed: r.undo_removed ?? null,
  version: r.version,
});
const storedResult = (r: ImportRowRow, replayed: boolean) => ({
  row_no: r.row_no,
  outcome: r.outcome,
  record_id: r.record_id,
  record_ref: r.record_ref,
  message: r.message,
  replayed,
});
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
/** A blank line: only fillers, or on a numbered form (evacuees) also row numbers and formula results. Left out, counted. */
const blankLine = (h: ImportHandler, cells: readonly string[]) => isBlankRow(cells) || (!!h.numberedForm && isBlankFormLine(cells));
const BLANK_LINE = 'Blank line: skipped.';

/** The import's summary page in the portal: residents, tulong and sakuna each list their own imports (`/<tab>/imports/<id>`). */
const importLink = (h: ImportHandler | undefined, r: ImportJobRow) => `/${h?.tab ?? 'residents'}/imports/${r.id}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** "118 rows saved · 2 need fixing": the server's counts, in the order staff read them; empty parts left out. */
function countsLine(c: ImportCounts): string {
  const saved = c.created + c.linked;
  return [
    plural(saved, 'row saved', 'rows saved'),
    c.duplicate && `${c.duplicate} already in the system`,
    c.skipped && `${c.skipped} skipped`,
    c.failed && plural(c.failed, 'needs fixing', 'need fixing'),
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Edge check X1 (25 Dec 2026): an upload covers the whole town, and its rows keep the file's own values (names, birth
 * dates), so imports are only for staff whose access covers every barangay. Every import route goes through here, the
 * upload and its undo as well as the reads: someone limited to some barangays could open any past upload of a kind they
 * may import.
 */
function assertWholeTown(p: Person, h: ImportHandler): void {
  if (visibleBarangays(p, tabByKey(h.tab)) !== null)
    throw new AppError(
      403,
      'NO_ACCESS',
      'Imports cover the whole municipality: only staff who cover it can import records or open past imports.',
      { tab: h.tab },
    );
}
/** The staff member may use this kind of import. */
async function importer(req: FastifyRequest, kind: string): Promise<{ ctx: StaffContext; h: ImportHandler }> {
  const ctx = await requireStaff(req);
  const h = handlerOf(kind);
  if (!h) throw new AppError(404, 'NOT_FOUND', `No import of kind "${kind}"`);
  assertSub(ctx.person, h.tab, h.sub);
  if (!h.allowed(ctx.person)) throw denyMissingAction(h.tab, h.sub, h.action);
  assertWholeTown(ctx.person, h);
  return { ctx, h };
}
async function loadImport(req: FastifyRequest, tx: RepositoryFactory, id: string) {
  const row = await tx.repo(C.imports).get(id);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'This import can’t be found');
  return { row, ...(await importer(req, row.kind)) };
}

/** The matching names known fields, and every required field has a column. */
function checkMapping(fields: readonly FieldDef[], m: z.infer<typeof Mapping>): ImportMapping {
  const keys = new Set(fields.map((f) => f.key));
  for (const k of [...Object.keys(m.fields), ...Object.keys(m.values ?? {})]) {
    if (!keys.has(k))
      throw new AppError(400, 'VALIDATION_FAILED', `“${k}” is not a column of this import.`, [
        { path: `/mapping/fields/${k}`, message: 'Unknown field' },
      ]);
  }
  const missing = fields.filter((f) => f.required && (m.fields[f.key] === null || m.fields[f.key] === undefined));
  if (missing.length)
    throw new AppError(400, 'MAPPING_INCOMPLETE', `Choose the file’s column for ${missing.map((f) => f.label).join(', ')}.`, {
      fields: missing.map((f) => f.key),
    });
  return { fields: Object.fromEntries(fields.map((f) => [f.key, m.fields[f.key] ?? null])), values: m.values ?? {} };
}

function context(req: FastifyRequest, ctx: StaffContext, tx: RepositoryFactory, job: ImportJobContext | null = null): ImportContext {
  const now = req.server.deps.clock.now();
  const cache = new Map<string, unknown>();
  return {
    tx,
    deps: req.server.deps,
    staff: ctx,
    now,
    today: manilaDate(now),
    context: job,
    memo: async <T>(key: string, load: () => Promise<T>) => {
      if (!cache.has(key)) cache.set(key, await load());
      return cache.get(key) as T;
    },
  };
}
function prepare(fields: readonly FieldDef[], mapping: ImportMapping, rows: Array<z.infer<typeof RowIn>>, today: string): PreparedRow[] {
  const seen = new Set<number>();
  return rows.map((r) => {
    if (seen.has(r.row_no))
      throw new AppError(400, 'VALIDATION_FAILED', `Row ${r.row_no} is sent twice.`, [{ path: '/rows', message: 'Each row_no once' }]);
    seen.add(r.row_no);
    const { values, errors } = normalizeRow(fields, mapping, r.values, today);
    return { row_no: r.row_no, cells: r.values, values, errors, choice: r.choice ?? null, group_key: null, role: null };
  });
}
/** The kind checks the import's context; a kind that takes none refuses one. */
async function checkContext(h: ImportHandler, c: ImportContext, job: ImportJobContext | null): Promise<void> {
  if (h.checkContext) return h.checkContext(c, job);
  if (job && Object.values(job).some((v) => v !== undefined))
    throw new AppError(400, 'VALIDATION_FAILED', `${h.label} takes no context.`, [{ path: '/context', message: 'Not used by this kind' }]);
}
async function countsOf(tx: RepositoryFactory, importId: string): Promise<ImportCounts> {
  const by = await tx.repo(C.importRows).countBy('outcome', { where: { import_id: importId } });
  return {
    created: by['created'] ?? 0,
    linked: by['linked'] ?? 0,
    duplicate: by['duplicate'] ?? 0,
    failed: by['failed'] ?? 0,
    skipped: by['skipped'] ?? 0,
  };
}

/** The template: the columns, two example rows, and an Instructions sheet. */
async function template(h: ImportHandler, tx: RepositoryFactory, at: Date): Promise<Buffer> {
  const fields = await h.fields(tx);
  return xlsxBook(
    [
      {
        sheet: h.label,
        title: h.label,
        meta: [],
        plain: true,
        columns: fields.map((f) => ({ header: f.label, width: Math.max(12, Math.min(28, f.label.length + 4)), text: f.kind === 'month' })),
        rows: h.examples,
      },
      {
        sheet: 'Instructions',
        title: `${h.label}: how to fill in this template`,
        meta: [...h.notes, 'The two rows on the first sheet are examples: replace them with your records. Sample data only.'],
        columns: [
          { header: 'Column', width: 26 },
          { header: 'Required', width: 10 },
          { header: 'What to enter', width: 90 },
        ],
        rows: fields.map((f) => [f.label, f.required ? 'Yes' : 'No', f.hint]),
      },
    ],
    at,
  );
}

/**
 * For each choice field matched to a column, the file's values the server already understands under another spelling
 * ("Bagyo" → typhoon, "Signal No. 2" → signal_2), so staff only map the ones it cannot place.
 */
function knownValues(
  fields: readonly FieldDef[],
  mapped: Record<string, number | null>,
  rows: readonly string[][],
): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const f of fields) {
    const col = mapped[f.key];
    if (f.kind !== 'enum' || col === null || col === undefined) continue;
    for (const raw of new Set(rows.map((r) => (r[col] ?? '').trim()).filter(Boolean))) {
      const o = optionOf(f, raw, undefined);
      if (o && o !== raw) (out[f.key] ??= {})[raw] = o;
    }
  }
  return out;
}

export const importRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store, clock, refs } = app.deps;

  app.get(
    '/staff/imports/:kind/template',
    {
      schema: {
        ...base,
        operationId: 'downloadImportTemplate',
        summary: 'The standard template for one kind of import (.xlsx: the columns, two example rows and an Instructions sheet)',
        description:
          '`evacuees`: the LGU’s own Pre-DisasterProfile form, empty, so staff fill the familiar form offline and upload it back.',
        params: KindParams,
        response: { 200: z.any().meta({ description: 'The .xlsx bytes' }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req, reply) => {
      const { h } = await importer(req, req.params.kind);
      const own = h.templateFile?.();
      const bytes = own ? own.bytes : await template(h, store, clock.now());
      return reply
        .header('content-type', XLSX)
        .header('content-disposition', `attachment; filename="${own?.filename ?? templateFileName(h.kind, 'xlsx')}"`)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .send(bytes);
    },
  );

  app.post(
    '/staff/imports/:kind/parse',
    {
      bodyLimit: Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 64 * 1024,
      schema: {
        ...base,
        operationId: 'parseImportFile',
        summary:
          'Read an uploaded file (.xlsx or CSV, 5 MB and 5,000 rows at most): its header row, its rows, and a suggested column matching',
        description:
          'Writes nothing. The header row is the one naming the most fields (else the first row of at least two text cells); a column the header names twice, or not at ' +
          'all, takes the heading above it (“PERSON WITH DISABILITY · Male”). Rows end above a TOTAL row. Blank rows (or rows of a form’s fillers such as “-” and “Please choose”; on the ' +
          'evacuee form also row numbers and formula results such as 0) are left out, and `blank_lines` counts those that were not wholly empty; `row_numbers[i]` is the ' +
          'sheet row of `rows[i]` (send it as `row_no`). Dates in date-formatted cells come back as YYYY-MM-DD. 400 FILE_UNREADABLE (not .xlsx or CSV, an old .xls, empty, no header row), ' +
          '413-like limits as 400 FILE_TOO_LARGE / TOO_MANY_ROWS.',
        params: KindParams,
        body: z
          .object({
            filename: z.string().trim().min(1).max(200),
            content_base64: z
              .string()
              .min(1)
              .max(Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 8),
            sheet: z.string().trim().max(100).optional().meta({ description: 'An .xlsx sheet name (default: the first sheet)' }),
          })
          .strict(),
        response: {
          200: z.object({
            columns: z.array(z.string()),
            rows: z.array(z.array(z.string())),
            row_numbers: z.array(z.number().int()),
            header_row: z.number().int().meta({ description: 'The sheet row of the header (1-based)' }),
            blank_lines: z.number().int().meta({
              description:
                'Blank lines left out (“N blank lines skipped”): fillers only, or on the evacuee form row numbers and formula results. Wholly empty rows are not counted.',
            }),
            suggested_mapping: Mapping,
            fields: z.array(Field),
          }),
          ...errorResponses(400, 401, 403, 404, 422, 503),
        },
      },
    },
    async (req) => {
      const { h } = await importer(req, req.params.kind);
      const bytes = Buffer.from(req.body.content_base64, 'base64');
      if (bytes.length > MAX_IMPORT_BYTES)
        throw new AppError(
          400,
          'FILE_TOO_LARGE',
          `The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB. Split it into smaller files.`,
        );
      await scanUpload(app.deps, bytes, bytes.subarray(0, 2).toString('latin1') === 'PK' ? 'xlsx' : 'csv');
      let table: string[][];
      try {
        table = readTable(bytes, req.body.sheet);
      } catch (e) {
        if (e instanceof SheetError) throw new AppError(400, /more than/.test(e.message) ? 'TOO_MANY_ROWS' : 'FILE_UNREADABLE', e.message);
        throw e;
      }
      const fields = await h.fields(store);
      const header = guessHeaderRow(table, fields);
      if (header < 0)
        throw new AppError(
          400,
          'FILE_UNREADABLE',
          'The file has no header row (a row naming its columns). Add one, or start from the template.',
        );
      const rows: string[][] = [],
        numbers: number[] = [];
      let blankLines = 0;
      const total = table.findIndex((row, i) => i > header && isTotalRow(row));
      table.forEach((row, i) => {
        if (i <= header || (total >= 0 && i >= total)) return;
        if (!blankLine(h, row)) {
          rows.push(row);
          numbers.push(i + 1);
        } else if (row.some((c) => c.trim() !== '')) blankLines++;
      });
      if (!rows.length) throw new AppError(400, 'FILE_UNREADABLE', 'The file has no rows under its header.');
      if (rows.length > MAX_IMPORT_ROWS)
        throw new AppError(
          400,
          'TOO_MANY_ROWS',
          `The file has ${rows.length} rows; at most ${MAX_IMPORT_ROWS} can be imported at once. Split it into smaller files.`,
        );
      const width = Math.min(MAX_CELLS, Math.max(table[header]!.length, ...rows.map((r) => r.length)));
      const columns = columnNames(table, header, width);
      markNoChange(req);
      const suggested = suggestMapping(fields, columns);
      return {
        columns,
        rows: rows.map((r) => r.slice(0, width)),
        row_numbers: numbers,
        header_row: header + 1,
        blank_lines: blankLines,
        suggested_mapping: { fields: suggested, values: knownValues(fields, suggested, rows) },
        fields: fields.map(({ key, label, required, kind, options, optionLabels, hint }) => ({
          key,
          label,
          required,
          kind,
          ...(options ? { options } : {}),
          ...(optionLabels ? { option_labels: optionLabels } : {}),
          hint,
        })),
      };
    },
  );

  app.post(
    '/staff/imports/:kind/check',
    {
      bodyLimit: 16 * 1024 * 1024,
      schema: {
        ...base,
        operationId: 'checkImportRows',
        summary: 'The dry run: what each row would do (ok, error, duplicate, linked, possible), before anything is saved',
        description:
          'Writes nothing. `error`: missing or invalid cells, or outside your barangays; `duplicate`: already in the system (or earlier in the file); `linked`: will be linked to ' +
          'the resident named; `possible`: several residents could be this person (up to 5 `candidates`; choose one with `choice.link_to`, or "none"). A blank line (fillers only; on the evacuee form also ' +
          'row numbers and formula results such as 0) gets no item and is counted in `summary.blank`. 400 MAPPING_INCOMPLETE when a required field has no column.',
        params: KindParams,
        body: z.object({ mapping: Mapping, rows: z.array(RowIn).min(1).max(MAX_IMPORT_ROWS), context: Context.optional() }).strict(),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                row_no: z.number().int(),
                outcome: z.enum(['ok', 'error', 'duplicate', 'linked', 'possible']),
                messages: z.array(z.string()),
                candidates: z.array(z.object({ id: z.string(), name: z.string(), detail: z.string() })).optional(),
                normalized: z
                  .record(z.string(), z.union([z.string(), z.number(), z.null()]))
                  .meta({ description: 'The values as they would be saved' }),
              }),
            ),
            summary: z.object({
              ok: z.number().int(),
              error: z.number().int(),
              duplicate: z.number().int(),
              linked: z.number().int(),
              possible: z.number().int(),
              blank: z.number().int().meta({ description: 'Blank lines sent, skipped without an item (“N blank lines skipped”)' }),
            }),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const { ctx, h } = await importer(req, req.params.kind);
      const fields = await h.fields(store);
      const mapping = checkMapping(fields, req.body.mapping);
      const c = context(req, ctx, store, req.body.context ?? null);
      await checkContext(h, c, c.context);
      const sent = prepare(fields, mapping, req.body.rows, c.today);
      const rows = sent.filter((r) => !blankLine(h, r.cells));
      const results = await h.check(c, rows);
      const skipped = new Set(rows.filter((r) => r.choice?.skip).map((r) => r.row_no));
      const items = rows.map((r, i) => ({
        ...results[i]!,
        ...(skipped.has(r.row_no) ? { messages: ['Left out (your choice).', ...results[i]!.messages] } : {}),
        normalized: r.values,
      }));
      const summary = { ok: 0, error: 0, duplicate: 0, linked: 0, possible: 0, blank: sent.length - rows.length };
      for (const it of items) summary[it.outcome]++;
      markNoChange(req);
      return { items, summary };
    },
  );

  app.post(
    '/staff/imports',
    {
      schema: {
        ...base,
        operationId: 'startImport',
        summary: 'Start an import (numbered IMP-YYYY-NNNN) with the file name and the column matching; then send its rows',
        description:
          'The same `client_uuid` again returns the import already started (201); with different details 409 IDEMPOTENCY_CONFLICT. 400 MAPPING_INCOMPLETE when a required field has no column. ' +
          '`evacuees` needs `context.event_id` (400 CONTEXT_REQUIRED; 404 when the disaster is not found); the other kinds take no context. Audited (import.start).',
        body: z
          .object({
            client_uuid: z.uuid(),
            kind: Kind,
            filename: z.string().trim().min(1).max(200),
            columns: z
              .array(z.string().max(200))
              .max(MAX_CELLS)
              .default([])
              .meta({ description: 'The file’s header row (from parse), for the failed-rows CSV' }),
            mapping: Mapping,
            context: Context.optional(),
            total_rows: z
              .number()
              .int()
              .min(1)
              .max(MAX_IMPORT_ROWS)
              .optional()
              .meta({ description: 'The rows of the file (from parse), so an import that stops partway can say how many were never sent' }),
          })
          .strict(),
        response: { 201: ImportDto, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const saved = await store.run(async (tx) => {
        const { ctx, h } = await importer(req, b.kind);
        const mapping = checkMapping(await h.fields(tx), b.mapping);
        const job = b.context ?? null;
        const hash = sha({ kind: b.kind, filename: b.filename, columns: b.columns, mapping, ...(job ? { context: job } : {}) });
        const prior = await tx.repo(C.imports).findOne({ actor_user_id: ctx.user.id, client_uuid: b.client_uuid });
        if (prior) {
          if (prior.request_hash !== hash)
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'This import was already started with other details. Start again from the upload.',
            );
          markNoChange(req);
          return prior;
        }
        await checkContext(h, context(req, ctx, tx, job), job);
        const row = await tx.repo(C.imports).insert({
          ref: await refs.next('IMP'),
          kind: b.kind,
          filename: b.filename,
          columns: b.columns,
          status: 'open',
          mapping,
          counts: { created: 0, linked: 0, duplicate: 0, failed: 0, skipped: 0 },
          client_uuid: b.client_uuid,
          actor_user_id: ctx.user.id,
          request_hash: hash,
          created_by: ctx.actor.name,
          finished_at: null,
          finished_by: null,
          finish_note: null,
          undone_at: null,
          undone_by: null,
          undone_reason: null,
          undo_kept: [],
          context: job,
          total_rows: b.total_rows ?? null,
          undo_removed: null,
        });
        await appendAudit(tx, req, { action: 'import.start', entity: 'import', entity_id: row.id, after: dto(h, row) });
        return row;
      });
      return reply.code(201).send(dto(handlerOf(saved.kind), saved));
    },
  );

  app.get(
    '/staff/imports',
    {
      schema: {
        ...base,
        operationId: 'listImports',
        summary: 'Imports of the kinds you may import, newest first',
        description:
          'Every import route, reads included, needs access to the whole municipality: 403 NO_ACCESS for staff limited to some barangays (an upload covers them all).',
        querystring: z.object({
          kind: Kind.optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ items: z.array(ImportDto), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      const kinds = req.query.kind
        ? [(await importer(req, req.query.kind)).h]
        : KIND_KEYS.map(handlerOf).filter((h): h is ImportHandler => !!h && h.allowed(ctx.person));
      if (!kinds.length) throw new AppError(403, 'NO_ACCESS', 'You cannot import records.');
      for (const h of kinds) assertWholeTown(ctx.person, h);
      const rows = (await store.repo(C.imports).find({ in: { kind: kinds.map((k) => k.kind) } })).sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      );
      const page = pageAfterId(rows, req.query.cursor, req.query.limit);
      return { items: page.items.map((r) => dto(handlerOf(r.kind), r)), next_cursor: page.next_cursor };
    },
  );

  app.get(
    '/staff/imports/:id',
    {
      schema: {
        ...base,
        operationId: 'getImport',
        summary: 'One import, with its counts',
        params: IdParams,
        response: { 200: ImportDto, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => {
      const { row, h } = await loadImport(req, store, req.params.id);
      return dto(h, row);
    },
  );

  app.post(
    '/staff/imports/:id/rows',
    {
      bodyLimit: 4 * 1024 * 1024,
      schema: {
        ...base,
        operationId: 'saveImportRows',
        summary: 'Save a batch of rows (500 at most); a row already saved answers with what it got then, a failed row is tried again',
        description:
          'Each row is saved on its own: one that fails (missing, invalid, outside your barangays) is recorded as failed with the reason and changes nothing. ' +
          '`choice.skip` leaves a row out; `choice.link_to` picks the resident (Tulong past records). A blank line (as in check) is saved as skipped, message “Blank line: skipped.” ' +
          'Residents: keep a household’s rows in one batch. ' +
          '409 IMPORT_CLOSED once the import is finished or undone. Audited once per batch (import.rows).',
        params: IdParams,
        body: z.object({ rows: z.array(RowIn).min(1).max(MAX_BATCH) }).strict(),
        response: { 200: z.object({ import: ImportDto, items: z.array(RowResult) }), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => {
      const { row: imp, ctx, h } = await loadImport(req, store, req.params.id);
      if (imp.status !== 'open')
        throw new AppError(
          409,
          'IMPORT_CLOSED',
          `This import is ${imp.status === 'finished' ? 'finished' : 'undone'}. Start a new import for more rows.`,
        );
      const fields = await h.fields(store);
      const c = context(req, ctx, store, imp.context ?? null);
      const prepared = prepare(fields, imp.mapping, req.body.rows, c.today);
      const stored = new Map(
        (await store.repo(C.importRows).find({ where: { import_id: imp.id }, in: { row_no: prepared.map((r) => r.row_no) } })).map((r) => [
          r.row_no,
          r,
        ]),
      );
      const results = new Map<number, ReturnType<typeof storedResult>>();
      const todo: PreparedRow[] = [];
      for (const r of prepared) {
        const s = stored.get(r.row_no);
        if (s && s.outcome !== 'failed' && s.outcome !== 'skipped') results.set(r.row_no, storedResult(s, true));
        else todo.push(r);
      }
      const saveRow = async (
        tx: RepositoryFactory,
        r: PreparedRow,
        out: {
          outcome: ImportOutcome;
          record_id: string | null;
          record_ref: string | null;
          message: string;
          created: ImportRowRow['created'];
          filled?: ImportRowRow['filled'];
        },
      ) => {
        const data = {
          import_id: imp.id,
          row_no: r.row_no,
          outcome: out.outcome,
          record_id: out.record_id,
          record_ref: out.record_ref,
          message: out.message,
          values: r.cells,
          group_key: r.group_key,
          role: r.role,
          created: out.created,
          ...(out.filled?.length ? { filled: out.filled } : {}),
          undone_at: null,
        };
        const prior = await tx.repo(C.importRows).findOne({ import_id: imp.id, row_no: r.row_no });
        return prior ? tx.repo(C.importRows).update(prior.id, data, prior.version) : tx.repo(C.importRows).insert(data);
      };
      const blanks = todo.filter((r) => blankLine(h, r.cells));
      for (const r of await h.plan(
        { ...c, tx: store },
        imp,
        todo.filter((r) => !blankLine(h, r.cells)),
      )) {
        let saved: ImportRowRow;
        if (r.choice?.skip)
          saved = await store.run((tx) =>
            saveRow(tx, r, { outcome: 'skipped', record_id: null, record_ref: null, message: 'Left out (your choice).', created: [] }),
          );
        else {
          try {
            saved = await store.run(async (tx) => saveRow(tx, r, await h.write({ ...c, tx }, imp, r)));
          } catch (e) {
            if (!(e instanceof RowProblem) && !(e instanceof AppError)) throw e;
            saved = await store.run((tx) =>
              saveRow(tx, r, { outcome: 'failed', record_id: null, record_ref: null, message: e.message, created: [] }),
            );
          }
        }
        results.set(r.row_no, storedResult(saved, false));
      }
      for (const r of blanks) {
        results.set(
          r.row_no,
          storedResult(
            await store.run((tx) =>
              saveRow(tx, r, { outcome: 'skipped', record_id: null, record_ref: null, message: BLANK_LINE, created: [] }),
            ),
            false,
          ),
        );
      }
      const items = prepared.map((r) => results.get(r.row_no)!);
      const updated = await store.run(async (tx) => {
        const fresh = await tx.repo(C.imports).require(imp.id);
        if (!todo.length) {
          markNoChange(req);
          return fresh;
        }
        const after = await tx.repo(C.imports).update(fresh.id, { counts: await countsOf(tx, imp.id) }, fresh.version);
        await appendAudit(tx, req, {
          action: 'import.rows',
          entity: 'import',
          entity_id: imp.id,
          after: {
            ref: imp.ref,
            rows: items.filter((i) => !i.replayed).map((i) => ({ row_no: i.row_no, outcome: i.outcome, record_ref: i.record_ref })),
            counts: after.counts,
          },
        });
        return after;
      });
      return { import: dto(h, updated), items };
    },
  );

  app.get(
    '/staff/imports/:id/rows',
    {
      schema: {
        ...base,
        operationId: 'listImportRows',
        summary: 'An import’s rows as saved, in file order (filter by outcome, e.g. failed)',
        params: IdParams,
        querystring: z.object({
          outcome: z.enum(OUTCOMES).optional(),
          cursor: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({ items: z.array(StoredRow), total: z.number().int(), next_cursor: z.string().nullable() }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const { row: imp } = await loadImport(req, store, req.params.id);
      const rows = (
        await store.repo(C.importRows).find({ where: { import_id: imp.id, ...(req.query.outcome ? { outcome: req.query.outcome } : {}) } })
      ).sort((a, b) => a.row_no - b.row_no);
      const page = pageAfterId(rows, req.query.cursor, req.query.limit);
      return {
        items: page.items.map((r) => ({
          row_no: r.row_no,
          outcome: r.outcome,
          record_id: r.record_id,
          record_ref: r.record_ref,
          message: r.message,
          values: r.values,
          undone: r.undone_at !== null,
        })),
        total: rows.length,
        next_cursor: page.next_cursor,
      };
    },
  );

  app.get(
    '/staff/imports/:id/rows.csv',
    {
      schema: {
        ...base,
        operationId: 'downloadImportRows',
        summary:
          'The rows that failed (or another outcome) as CSV: the file’s own columns, then the row number and the problem. Fix them and import the file again',
        params: IdParams,
        querystring: z.object({ outcome: z.enum(OUTCOMES).default('failed') }),
        response: { 200: z.string().meta({ description: 'CSV (UTF-8 with BOM)' }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req, reply) => {
      const { row: imp } = await loadImport(req, store, req.params.id);
      const rows = (await store.repo(C.importRows).find({ where: { import_id: imp.id, outcome: req.query.outcome } })).sort(
        (a, b) => a.row_no - b.row_no,
      );
      const width = Math.max(imp.columns.length, ...rows.map((r) => r.values.length));
      const head = [...Array.from({ length: width }, (_, i) => imp.columns[i] || `Column ${i + 1}`), 'Row in file', 'Problem'];
      const csv = toCsv(
        head,
        rows.map((r) => [...Array.from({ length: width }, (_, i) => r.values[i] ?? ''), r.row_no, r.message]),
      );
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="${exportFileName(`import-${imp.ref}-${req.query.outcome}`, 'csv', { date: clock.now() })}"`,
        )
        .header('cache-control', 'private, no-store')
        .send(csv);
    },
  );

  app.post(
    '/staff/imports/:id/finish',
    {
      schema: {
        ...base,
        operationId: 'finishImport',
        summary:
          'Finish an import: no more rows; the kind’s last step runs (registry: past Tulong records waiting for these residents are linked)',
        description: 'Finishing a finished import again changes nothing. 409 IMPORT_CLOSED for an undone import. Audited (import.finish).',
        params: IdParams,
        body: z.object({}).strict().optional(),
        response: { 200: ImportDto, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const { row: imp, ctx, h } = await loadImport(req, tx, req.params.id);
        if (imp.status === 'finished') {
          markNoChange(req);
          return dto(h, imp);
        }
        if (imp.status !== 'open') throw new AppError(409, 'IMPORT_CLOSED', 'This import was undone.');
        const c = context(req, ctx, tx, imp.context ?? null);
        const note = h.finish ? await h.finish(c, imp, await tx.repo(C.importRows).find({ where: { import_id: imp.id } })) : null;
        const saved = await tx.repo(C.imports).update(
          imp.id,
          {
            status: 'finished',
            finished_at: c.now.toISOString(),
            finished_by: ctx.actor.name,
            finish_note: note,
            counts: await countsOf(tx, imp.id),
          },
          imp.version,
        );
        await appendAudit(tx, req, {
          action: 'import.finish',
          entity: 'import',
          entity_id: imp.id,
          before: { status: imp.status },
          after: { status: saved.status, counts: saved.counts, finish_note: note },
        });
        // Staff notices (owner, 27 Nov 2026): to the person who ran it, with the counts; a warning when rows need fixing.
        await notifyStaff(tx, [imp.actor_user_id], {
          category: 'imports',
          level: saved.counts.failed ? 'warning' : 'success',
          title: `Import ${saved.ref} finished`,
          detail: countsLine(saved.counts),
          link: importLink(h, saved),
          link_label: 'Open the import',
          key: `import:${saved.id}:finished`,
        });
        return dto(h, saved);
      }),
  );

  app.post(
    '/staff/imports/:id/undo',
    {
      schema: {
        ...base,
        operationId: 'undoImport',
        summary: 'Undo an import: remove what it created, unless changed since (those are kept and listed in undo_kept)',
        description:
          'Rows found to be duplicates created nothing and are left alone. A registry record is kept once someone changed it, added to its household, linked a record to it, ' +
          'or it is in a duplicate pair; a past Tulong record once it was changed or linked. A family with an evacuation center record is kept as a whole, ' +
          'its imported members too, whether it is inside a center or not; the rest of the list is undone. 409 ALREADY_UNDONE. Audited (import.undo).',
        params: IdParams,
        body: z.object({ reason: z.string().trim().min(5).max(500), expected_version: z.number().int().min(1).optional() }).strict(),
        response: { 200: ImportDto, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) =>
      store.run(async (tx) => {
        const { row: imp, ctx, h } = await loadImport(req, tx, req.params.id);
        assertVersion('import', imp, req.body.expected_version);
        if (imp.status === 'undone') throw new AppError(409, 'ALREADY_UNDONE', 'This import was already undone.');
        const c = context(req, ctx, tx, imp.context ?? null);
        const made = (await tx.repo(C.importRows).find({ where: { import_id: imp.id } }))
          .filter((r) => (r.outcome === 'created' || r.outcome === 'linked' || !!r.filled?.length) && !r.undone_at)
          .sort((a, b) => a.row_no - b.row_no);
        const kept = await h.undo(c, imp, made);
        const keptRows = new Set(kept.map((k) => k.row_no));
        const at = c.now.toISOString();
        for (const r of made) if (!keptRows.has(r.row_no)) await tx.repo(C.importRows).update(r.id, { undone_at: at }, r.version);
        const saved = await tx.repo(C.imports).update(
          imp.id,
          {
            status: 'undone',
            undone_at: at,
            undone_by: ctx.actor.name,
            undone_reason: req.body.reason,
            undo_kept: kept,
            undo_removed: {
              created: made.filter((r) => r.outcome === 'created' && !keptRows.has(r.row_no)).length,
              linked: made.filter((r) => r.outcome === 'linked' && !keptRows.has(r.row_no)).length,
            },
          },
          imp.version,
        );
        await appendAudit(tx, req, {
          action: 'import.undo',
          entity: 'import',
          entity_id: imp.id,
          before: { status: imp.status, counts: imp.counts },
          after: { status: 'undone', reason: req.body.reason, removed: made.length - kept.length, kept },
        });
        // Staff notices: to the person who ran it (naming the role of whoever undid it, when that was someone else).
        const removed = made.length - kept.length;
        await notifyStaff(tx, [imp.actor_user_id], {
          category: 'imports',
          level: 'info',
          title: `Import ${saved.ref} was undone`,
          detail: [
            plural(removed, 'record removed', 'records removed'),
            kept.length && `${kept.length} kept, see why on the import's page`,
            imp.actor_user_id !== ctx.user.id && `Undone by ${ctx.actor.role}`,
          ]
            .filter(Boolean)
            .join(' · '),
          link: importLink(h, saved),
          link_label: 'Open the import',
          key: `import:${saved.id}:undone`,
        });
        return dto(h, saved);
      }),
  );
};
