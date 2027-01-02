/**
 * The registry as Esperanza runs it (Kim, 24 Nov 2026: "check if the registry of the milagros works the same as the
 * esperanza; if not, make records, imports and report exports like esperanza ... tailor the report to milagros"):
 * - GET  /staff/registry/people: everyone (resident records and household members), with Esperanza's filters;
 * - GET  /staff/registry/exports/:dataset: the registry or households list as CSV or PDF (Esperanza's list exports);
 * - GET  /staff/registry/reports/:key: Population Summary (PDF/Excel) and Profiling Coverage (CSV/PDF), with a JSON
 *   preview;
 * - POST /staff/residents: add one resident by hand (Esperanza's "New resident").
 * Counts are exact; files need Export on the Resident registry (households list: Export on Households); every file is
 * audited with its filters and row count, never personal values.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { C, type RequestRow, type ResidentAccountRow } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { foldText } from '../../lib/fold-text.ts';
import { manilaDate } from '../../lib/time.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import { canOpenTab, tabByKey, visibleBarangays } from '../access/engine.ts';
import { assertCan, assertInScope, atCheckInDesk, requireStaff, staffGuard, staffGuardOrDesk } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { recordInUse } from '../duplicates/kept.ts';
import { splitFullName } from '../imports/fields.ts';
import { accountMatchKey, accountNameKey, accountParts, namesAgree } from '../imports/link.ts';
import { freeResidentNo } from '../imports/residents.ts';
import { STATUS } from '../reference/data.ts';
import { barangayFilter } from '../reference/barangay-ref.ts';
import { ensureHousehold } from '../residents/households.ts';
import { CLASS_LABELS, fourPsSince, keepFourPsSince, OPTIONS } from '../residents/options.ts';
import { completeness, individualFromAccount } from '../residents/profile.ts';
import { LatestVerificationStatus, residentFlags } from '../residents/flags.ts';
import {
  AGE_GROUPS,
  SECTORS,
  byName,
  filterPeople,
  loadRegistry,
  sectorText,
  type PeopleFilter,
  type RegistryHousehold,
  type RegistryPerson,
} from './people.ts';
import { reportPdf } from './report-pdf.ts';
import { reportXlsx } from './report-xlsx.ts';
import { populationSummary, profilingCoverage, type ReportOptions } from './reports.ts';
import { csvText, listPdf } from './table-pdf.ts';
import { cellDate, formatDate, formatDateTime, formatLongDateTime, formatMonth } from '../../lib/format-date.ts';
import { formatCount } from '../../lib/format-money.ts';
import { sortedName } from '../../lib/format-name.ts';
import { optionLabel } from '../../lib/display-words.ts';
import { exportFileName } from '../../lib/file-names.ts';

const base = { tags: ['registry'], security: [{ bearerAuth: [] }] };
const Filters = z.object({
  barangay: z.string().optional(),
  barangay_id: z.uuid().optional(),
  q: z.string().trim().max(100).optional(),
  kind: z.enum(['resident', 'member']).optional(),
  status: z.string().max(40).optional(),
  sector: z.enum(SECTORS).optional(),
  sex: z
    .enum([...OPTIONS.sex, 'not_recorded'])
    .optional()
    .meta({ description: 'The stored sex ("Prefer not" is "Prefer not to say"), or not_recorded' }),
  age: z.enum(['0-5', '6-12', '13-17', '18-30', '31-59', '60+', 'unknown']).optional(),
  life: z.enum(['living', 'deceased', 'moved_out', 'all']).default('living'),
  imported: z.stringbool().optional(),
});
type FilterQuery = z.infer<typeof Filters>;
const Person = z.object({
  key: z.string(),
  kind: z.enum(['resident', 'member']),
  account_id: z.string().nullable(),
  household_id: z.string().nullable(),
  resident_no: z.string().nullable(),
  name: z.string(),
  last_name: z.string(),
  first_name: z.string(),
  sex: z.string().nullable(),
  age: z.number().int().nullable(),
  birthdate: z.string().nullable(),
  barangay: z.string(),
  purok: z.string().nullable(),
  household: z.string().nullable(),
  relationship: z.string().nullable(),
  sectors: z.array(z.string()),
  status: z.string(),
  stored_status: z.string().nullable().meta({ description: 'Resident records: the stored label (Pending Review, Resubmitted …)' }),
  info_requested: z.boolean(),
  has_open_duplicate: z.boolean().meta({ description: 'Resident records in an open pair in Duplicate accounts' }),
  latest_verification_status: LatestVerificationStatus,
  life: z.enum(['living', 'deceased', 'moved_out']),
  imported: z.boolean(),
});

async function scope(req: FastifyRequest, q: { barangay?: string; barangay_id?: string }) {
  const ctx = await requireStaff(req);
  const { store, clock } = req.server.deps;
  const brgy = (await barangayFilter(store, { barangay: q.barangay, barangay_id: q.barangay_id })) ?? null;
  if (brgy) assertInScope(ctx.person, 'residents', brgy);
  const all = (await store.repo(C.barangays).all()).map((b) => b.name).sort((a, b) => a.localeCompare(b));
  const visible = visibleBarangays(ctx.person, tabByKey('residents'));
  const barangays = brgy ? [brgy] : visible ? all.filter((b) => visible.includes(b)) : all;
  const day = manilaDate(clock.now());
  const reg = await loadRegistry(store, ctx.person, day, brgy ?? undefined);
  return { ctx, brgy, barangays, day, reg, now: clock.now() };
}
const peopleFilter = (q: FilterQuery): PeopleFilter => ({
  q: q.q,
  kind: q.kind,
  status: q.status,
  sector: q.sector,
  sex: q.sex,
  age: q.age as PeopleFilter['age'],
  life: q.life,
  imported: q.imported,
});
/** The filters in words, for a file's subtitle and the audit row (which says only "Search used": audit/policy.ts `minimise`). */
function filterWords(q: FilterQuery, brgy: string | null): string[] {
  const out = [brgy ? `Brgy. ${brgy}` : 'All barangays'];
  if (q.kind) out.push(q.kind === 'resident' ? 'Registered residents' : 'Household members');
  if (q.status) out.push(q.status);
  if (q.sector) out.push(sectorText([q.sector]));
  if (q.sex) out.push(q.sex === 'not_recorded' ? 'Sex not recorded' : optionLabel(q.sex));
  if (q.age) out.push(q.age === 'unknown' ? 'Age not recorded' : `Age ${AGE_GROUPS.find((g) => g.key === q.age)?.label}`);
  if (q.life !== 'living')
    out.push(q.life === 'all' ? 'Including deceased and moved out' : q.life === 'deceased' ? 'Deceased' : 'Moved out');
  if (q.imported !== undefined) out.push(q.imported ? 'Imported' : 'Not imported');
  if (q.q) out.push(`Search "${q.q}"`);
  return out;
}
const dto = (p: RegistryPerson) => ({
  key: p.key,
  kind: p.kind,
  account_id: p.account_id,
  household_id: p.household_id,
  resident_no: p.resident_no,
  name: p.name,
  last_name: p.last_name,
  first_name: p.first_name,
  sex: p.sex,
  age: p.age,
  birthdate: p.birthdate,
  barangay: p.barangay,
  purok: p.purok,
  household: p.household,
  relationship: p.relationship,
  sectors: [...p.sectors],
  status: p.status,
  stored_status: p.stored_status,
  life: p.life,
  imported: p.imported,
});
/** A CSV cell keeps the date as "2026-11-24"; the PDF reads "24 Nov 2026" (standards batch 1). */
type DayText = (day: string) => string;
const lifeText = (p: RegistryPerson, day: DayText) =>
  p.life === 'deceased'
    ? `Deceased${p.deceased_on ? ` ${day(p.deceased_on)}` : ''}`
    : p.life === 'moved_out'
      ? `Moved out${p.moved_out_on ? ` ${day(p.moved_out_on)}` : ''}`
      : '';

function send(reply: FastifyReply, bytes: Uint8Array | Buffer | string, type: string, filename: string, rows: number) {
  return reply
    .header('content-type', type)
    .header('content-disposition', `attachment; filename="${filename}"`)
    .header('x-export-rows', String(rows))
    .header('cache-control', 'private, no-store')
    .header('x-content-type-options', 'nosniff')
    .send(typeof bytes === 'string' ? bytes : Buffer.from(bytes));
}
const TYPES = {
  csv: 'text/csv; charset=utf-8',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
} as const;
/** The one barangay a file covers: the barangay chosen, or the only one the viewer covers; null for several. */
const oneBarangay = (s: { brgy: string | null; barangays: string[] }) => s.brgy ?? (s.barangays.length === 1 ? s.barangays[0]! : null);

/** No name typed, or the signed-in person's own. */
const ownName = (typed: string | undefined, own: string) => !typed || typed.toLowerCase() === own.trim().toLowerCase();

export const registryRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/registry/people',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        ...base,
        operationId: 'listRegistryPeople',
        summary: 'Everyone in the registry: resident records and household members (your barangays)',
        description:
          'As Esperanza lists its registry: one row per person. `kind` resident (an MM-RES record) or member (listed in a household, no resident number). ' +
          '`life` defaults to living (deceased and moved-out people are left out). Senior: the sector mark or 60 or older. Ordered by barangay, surname, first name.',
        querystring: Filters.extend({
          page: z.coerce.number().int().min(1).default(1),
          limit: z.coerce.number().int().min(1).max(100).default(25),
        }),
        response: {
          200: z.object({
            items: z.array(Person),
            total: z.number().int(),
            counts: z.object({ residents: z.number().int(), members: z.number().int() }),
            as_of: z.string(),
          }),
          ...errorResponses(400, 401, 403, 404),
        },
      },
    },
    async (req) => {
      const q = req.query;
      const s = await scope(req, q);
      const list = filterPeople(s.reg.people, peopleFilter(q)).sort(byName);
      const page = list.slice((q.page - 1) * q.limit, q.page * q.limit);
      // As the old list: "Info requested" and "Possible duplicate" on resident records.
      const ids = page.filter((p) => p.account_id).map((p) => p.account_id!);
      const accounts = ids.length ? await req.server.deps.store.repo(C.residentAccounts).find({ in: { id: ids } }) : [];
      const flags = await residentFlags(req.server.deps.store, accounts);
      return {
        items: page.map((p) => {
          const f = p.account_id ? flags.get(p.account_id) : undefined;
          return {
            ...dto(p),
            info_requested: !!f?.info_request,
            has_open_duplicate: f?.duplicate_status === 'open',
            latest_verification_status: f?.latest_verification_status ?? null,
          };
        }),
        total: list.length,
        counts: { residents: list.filter((p) => p.kind === 'resident').length, members: list.filter((p) => p.kind === 'member').length },
        as_of: s.day,
      };
    },
  );

  app.get(
    '/staff/registry/exports/:dataset',
    {
      preHandler: staffGuard({ tab: 'residents' }),
      schema: {
        ...base,
        operationId: 'exportRegistryList',
        summary: 'The registry (everyone) or the households list as CSV or PDF, with the list’s filters (audited)',
        description:
          'Esperanza’s list exports, tailored to Milagros. people: Export on Resident registry; households: Export on Households. CSV: UTF-8 with BOM, CRLF. PDF: A4 landscape with the Milagros letterhead line. ' +
          'Households name everyone who lives there, head first, as many as Members (in the CSV the last column); the PDF leaves water, toilet, electricity, internet and income to the CSV. ' +
          'At most 20,000 rows (409 EXPORT_TOO_LARGE).',
        params: z.object({ dataset: z.enum(['people', 'households']) }),
        querystring: Filters.extend({ format: z.enum(['csv', 'pdf']) }),
        response: { 200: z.any(), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const q = req.query;
      const { dataset } = req.params;
      const ctx = await requireStaff(req);
      assertCan(ctx.person, 'residents', dataset === 'people' ? 'Resident registry' : 'Households', 'Export');
      const s = await scope(req, q);
      const words = filterWords(q, s.brgy);
      const day: DayText = q.format === 'csv' ? cellDate : formatDate;
      let header: string[], rows: string[][], title: string, numeric: number[];
      let wide: number[] = [];
      if (dataset === 'people') {
        const list = filterPeople(s.reg.people, peopleFilter(q)).sort(byName);
        title = 'Resident registry';
        header = [
          'Resident no.',
          'Name',
          'Record',
          'Status',
          'Sex',
          'Age',
          'Date of birth',
          'Civil status',
          'Barangay',
          'Purok / Sitio',
          'Household',
          'Relationship',
          'Occupation',
          'Sectors',
          'Life events',
          '4Ps member since',
        ];
        numeric = [5];
        rows = list.map((p) => [
          p.resident_no ?? '',
          sortedName(p),
          p.kind === 'resident' ? 'Resident' : 'Household member',
          p.kind === 'resident' ? p.status : '',
          optionLabel(p.sex),
          p.age === null ? '' : String(p.age),
          p.birthdate ? day(p.birthdate) : '',
          optionLabel(p.civil_status),
          p.barangay,
          p.purok ?? '',
          p.household ?? '',
          p.relationship ?? '',
          p.occupation ?? '',
          sectorText(p.sectors),
          lifeText(p, day),
          formatMonth(p.four_ps_since),
        ]);
      } else {
        // With `sector`, only households with at least one living member (the head included) in it, as the list counts them.
        const inSector = q.sector ? new Set(filterPeople(s.reg.people, { sector: q.sector }).map((p) => p.household_id)) : null;
        const list = s.reg.households
          .filter((h) => !inSector || inSector.has(h.id))
          .sort((a, b) => a.barangay.localeCompare(b.barangay) || a.label.localeCompare(b.label));
        title = 'Households';
        header = [
          'Household',
          'Head',
          'Resident no.',
          'Barangay',
          'Purok / Sitio',
          'Members',
          'Families',
          'Housing',
          'House type',
          'Water',
          'Toilet',
          'Electricity',
          'Internet',
          'Monthly income',
          'Names of members',
        ];
        numeric = [5, 6];
        // One Name column reads "Last, First Middle Suffix" (standards batch 2), from the head's own record.
        const heads = new Map(s.reg.people.filter((p) => p.kind === 'resident' && p.resident_no).map((p) => [p.resident_no!, p]));
        const headOf = (h: RegistryHousehold) => (heads.has(h.head_resident_no) ? sortedName(heads.get(h.head_resident_no)) : h.head_name);
        rows = list.map((h) => [
          h.label,
          headOf(h),
          h.head_resident_no,
          h.barangay,
          h.purok ?? '',
          String(h.members),
          String(h.families),
          // Option values in sentence case (standards batch 3); the stored values stay as they are.
          optionLabel(h.housing_ownership),
          optionLabel(h.housing_type),
          optionLabel(h.water),
          optionLabel(h.toilet),
          optionLabel(h.electricity),
          h.internet === null ? '' : h.internet ? 'Yes' : 'No',
          h.monthly_income ?? '',
          h.names.join('; '),
        ]);
        // 2 Jan 2027: on paper people ask who lives in the house, so the names get the widest column. Water, toilet, electricity,
        // internet and income are in the CSV only, and the thin columns are joined.
        if (q.format === 'pdf') {
          header = ['Household', 'Who lives there', 'Head', 'Resident no.', 'Barangay', 'Members', 'Families', 'House'];
          numeric = [5, 6];
          wide = [1];
          rows = list.map((h) => [
            h.label,
            h.names.join('; '),
            headOf(h),
            h.head_resident_no,
            [h.barangay, h.purok].filter(Boolean).join(', '),
            String(h.members),
            String(h.families),
            [optionLabel(h.housing_type), optionLabel(h.housing_ownership)].filter(Boolean).join(', '),
          ]);
        }
      }
      if (rows.length > 20_000)
        throw new AppError(409, 'EXPORT_TOO_LARGE', 'More than 20,000 rows: choose a barangay or more filters, and export again.');
      // Standards batch 4: milagros-<what>[-<barangay>]-<Manila day>.
      const name = (ext: string) =>
        exportFileName(dataset === 'people' ? 'resident-registry' : 'households', ext, { barangay: oneBarangay(s), date: s.day });
      await req.server.deps.store.run((tx) =>
        appendAudit(tx, req, {
          action: 'registry.export',
          entity: 'registry_export',
          entity_id: dataset,
          after: { dataset, format: q.format, filters: words, rows: rows.length },
        }),
      );
      if (q.format === 'csv') return send(reply, csvText(header, rows), TYPES.csv, name('csv'), rows.length);
      const bytes = await listPdf(
        {
          title,
          subtitle: [
            `${words.join(' • ')} • Made ${formatDateTime(s.now)} • ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`,
          ],
          columns: header.map((h, i) => ({
            header: h,
            align: numeric.includes(i) ? ('right' as const) : ('left' as const),
            wide: wide.includes(i),
          })),
          rows,
        },
        s.now,
      );
      return send(reply, bytes, TYPES.pdf, name('pdf'), rows.length);
    },
  );

  app.get(
    '/staff/registry/reports/:key',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        ...base,
        operationId: 'registryReport',
        summary: 'Population Summary (PDF, Excel) or Profiling Coverage (CSV, PDF), for one barangay or all you cover; json previews it',
        description:
          'Esperanza’s registry reports, tailored to Milagros. Exact counts of living people (resident records and household members). Files need Export on Resident registry and are audited; ' +
          'json needs View. Signature names are printed as given and never saved.',
        params: z.object({ key: z.enum(['population-summary', 'profiling-coverage']) }),
        querystring: z.object({
          barangay: z.string().optional(),
          barangay_id: z.uuid().optional(),
          format: z.enum(['json', 'pdf', 'xlsx', 'csv']).default('json'),
          prepared_by: z.string().trim().max(80).optional(),
          prepared_position: z.string().trim().max(80).optional(),
          noted_by: z.string().trim().max(80).optional(),
          approved_by: z.string().trim().max(80).optional(),
        }),
        response: { 200: z.any(), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => {
      const q = req.query;
      const { key } = req.params;
      if (key === 'population-summary' && q.format === 'csv')
        throw new AppError(400, 'FORMAT_NOT_OFFERED', 'The Population Summary comes as PDF or Excel.');
      if (key === 'profiling-coverage' && q.format === 'xlsx')
        throw new AppError(400, 'FORMAT_NOT_OFFERED', 'Profiling Coverage comes as CSV or PDF.');
      const ctx = await requireStaff(req);
      if (q.format !== 'json') assertCan(ctx.person, 'residents', 'Resident registry', 'Export');
      const s = await scope(req, q);
      const o: ReportOptions = {
        day: s.day,
        barangay: s.brgy,
        barangays: s.barangays,
        preparedBy: q.prepared_by ?? ctx.profile.display_name,
        // 28 Dec 2026: the position printed is that of the person who prepared it, or none. A name typed for someone else,
        // the Super Admin and an account without a role have no position this server knows, so the line is left to hand.
        preparedPosition:
          q.prepared_position ??
          (ownName(q.prepared_by, ctx.profile.display_name) && !ctx.profile.super_admin && ctx.profile.role_title !== 'Custom'
            ? ctx.profile.role_title
            : ''),
        notedBy: q.noted_by ?? '',
        approvedBy: q.approved_by ?? '',
        generated: `Generated from the Milagros, Masbate admin portal on ${formatLongDateTime(s.now)} by ${ctx.profile.display_name}.`,
      };
      const audit = (rows: number) =>
        req.server.deps.store.run((tx) =>
          appendAudit(tx, req, {
            action: 'registry.report',
            entity: 'registry_report',
            entity_id: key,
            after: { report: key, format: q.format, barangay: s.brgy ?? 'all', rows },
          }),
        );
      const file = (ext: string) => exportFileName(key, ext, { barangay: oneBarangay(s), date: s.day });
      if (key === 'population-summary') {
        const r = populationSummary(s.reg, o);
        if (q.format === 'json') return r;
        await audit(r.sections.reduce((a, x) => a + x.rows.length, 0));
        if (q.format === 'pdf') return send(reply, await reportPdf(r, s.now), TYPES.pdf, file('pdf'), 0);
        return send(reply, reportXlsx(r, s.now), TYPES.xlsx, file('xlsx'), 0);
      }
      const c = profilingCoverage(s.reg, o);
      const header = ['Barangay', 'Residents', 'Profiled', '% Profiled', 'Households', 'Households profiled', '% Households', 'Status'];
      const rows = c.rows.map((r) => [
        r.barangay,
        String(r.residents),
        String(r.profiled),
        `${r.pct}%`,
        String(r.households),
        String(r.households_profiled),
        `${r.households_pct}%`,
        r.status,
      ]);
      const pct = (a: number, b: number) => `${b ? Math.round((a / b) * 100) : 0}%`;
      const totals = [
        'Total',
        String(c.total.residents),
        String(c.total.profiled),
        pct(c.total.profiled, c.total.residents),
        String(c.total.households),
        String(c.total.households_profiled),
        pct(c.total.households_profiled, c.total.households),
        '',
      ];
      if (q.format === 'json')
        return { title: 'Resident Profiling Coverage', as_of: s.day, summary: c.summary, columns: header, rows, totals };
      await audit(rows.length);
      if (q.format === 'csv')
        return send(
          reply,
          csvText(header, rows, [
            ['Total: residents', String(c.total.residents)],
            ['Total: profiled', String(c.total.profiled)],
            ['Total: households', String(c.total.households)],
            ['Total: households profiled', String(c.total.households_profiled)],
          ]),
          TYPES.csv,
          file('csv'),
          rows.length,
        );
      const bytes = await listPdf(
        {
          title: 'Resident Profiling Coverage',
          subtitle: [
            `${s.brgy ? `Brgy. ${s.brgy}` : 'All barangays'} • Made ${formatDateTime(s.now)} • ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`,
          ],
          summary: c.summary,
          columns: header.map((h, i) => ({ header: h, align: i > 0 && i < 7 ? ('right' as const) : ('left' as const) })),
          rows,
          totals,
        },
        s.now,
      );
      return send(reply, bytes, TYPES.pdf, file('pdf'), rows.length);
    },
  );

  const Req = z.object({
    id: z.string(),
    reference_no: z.string(),
    kind: z.enum(['dokyu', 'tulong']),
    service: z.string(),
    status: z.string(),
    submitted_at: z.string(),
    closed_at: z.string().nullable(),
    source: z.string(),
    amount_centavos: z.number().int().nullable(),
    name_in_file: z.string().nullable(),
    version: z.number().int(),
  });
  app.get(
    '/staff/residents/:id/requests',
    {
      preHandler: staffGuard({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        ...base,
        operationId: 'residentRequests',
        summary:
          'A resident’s Dokyu requests and Tulong applications, past imported records included (Esperanza’s “Dokyu & Tulong Received”)',
        description:
          'Newest first. Dokyu needs the Dokyu tab, Tulong the Tulong tab; a kind you cannot open is left out and named in withheld. ' +
          'released_centavos: the cash released to this resident in all (payouts and imported releases). possible: imported past Tulong records linked to nobody whose name agrees with this resident (same barangay, or the same date of birth); staff with Import past records link them with POST /staff/requests/{id}/link-resident.',
        params: z.object({ id: z.string().min(1) }),
        response: {
          200: z.object({
            items: z.array(Req),
            possible: z.array(Req),
            released_centavos: z.number().int(),
            withheld: z.array(z.enum(['dokyu', 'tulong'])),
          }),
          ...errorResponses(401, 403, 404),
        },
      },
    },
    async (req) => {
      const ctx = await requireStaff(req);
      const { store } = req.server.deps;
      const repo = store.repo(C.residentAccounts);
      const a = (await repo.get(req.params.id)) ?? (await repo.findOne({ resident_no: req.params.id }));
      if (!a) throw new AppError(404, 'NOT_FOUND', 'This resident is not in the registry.');
      assertInScope(ctx.person, 'residents', a.barangay);
      const kinds = (['dokyu', 'tulong'] as const).filter((k) => canOpenTab(ctx.person, k));
      const withheld = (['dokyu', 'tulong'] as const).filter((k) => !kinds.includes(k));
      const payouts = new Map((await store.repo(C.tulongPayouts).all({ account_id: a.id })).map((p) => [p.request_id, p]));
      const dto = (r: RequestRow) => ({
        id: r.id,
        reference_no: r.reference_no,
        kind: r.kind,
        service: r.type_name,
        status: r.status,
        submitted_at: r.submitted_at,
        closed_at: r.closed_at,
        source: r.source,
        amount_centavos: payouts.get(r.id)?.amount_centavos ?? r.imported?.amount_centavos ?? null,
        name_in_file: r.imported?.name_in_file ?? null,
        version: r.version,
      });
      const mine = (await store.repo(C.requests).all({ applicant_account_id: a.id }))
        .filter((r) => (kinds as readonly string[]).includes(r.kind))
        .sort((x, y) => (y.closed_at ?? y.submitted_at).localeCompare(x.closed_at ?? x.submitted_at));
      const released = mine
        .filter((r) => r.kind === 'tulong' && ['Released', 'Completed'].includes(r.status))
        .reduce((sum, r) => sum + (dto(r).amount_centavos ?? 0), 0);
      const possible: ReturnType<typeof dto>[] = [];
      if (kinds.includes('tulong')) {
        const seen = new Set<string>();
        for (const k of new Set([accountMatchKey(a), accountNameKey(a)]))
          for (const r of await store.repo(C.requests).find({ where: { link_key: k } })) {
            if (seen.has(r.id) || r.applicant_account_id || r.source !== 'Imported' || !r.imported) continue;
            seen.add(r.id);
            const sameWhere = r.imported.birthdate ? r.imported.birthdate === a.birthdate : r.barangay_id === a.barangay_id;
            if (sameWhere && namesAgree(splitFullName(r.imported.name_in_file), accountParts(a))) possible.push(dto(r));
          }
      }
      return { items: mine.map(dto), possible, released_centavos: released, withheld };
    },
  );

  app.post(
    '/staff/residents',
    {
      preHandler: staffGuardOrDesk({ tab: 'residents', sub: 'Resident registry' }),
      schema: {
        ...base,
        operationId: 'addResident',
        summary: 'Add one resident to the registry by hand (Esperanza’s “New resident”)',
        description:
          'Edit on Resident registry, or the check-in desk (Evacuee monitoring: Register evacuees, Manage evacuation and View evacuee needs), the barangay in your scope. Makes an MM-RES record without a sign-in (status Unverified, source Barangay Encoder) with its household; ' +
          'the resident can sign up later and is matched as a possible duplicate. 409 ALREADY_IN_REGISTRY when the same name and date of birth are already in that barangay. ' +
          'Someone who checks families in may leave out `birthdate` when nobody knows it (27 Dec 2026): it is added later, and then the same name in that barangay is enough for the 409.',
        body: z.object({
          firstName: z.string().trim().min(1).max(80),
          middleName: z.string().trim().max(80).nullable().optional(),
          lastName: z.string().trim().min(1).max(80),
          suffix: z.string().trim().max(10).nullable().optional(),
          birthdate: z.iso.date().nullable().optional(),
          sex: z.enum(OPTIONS.sex).nullable().optional(),
          civilStatus: z
            .enum(OPTIONS.civilStatus as unknown as [string, ...string[]])
            .nullable()
            .optional(),
          barangay: z.string().trim().min(1),
          purok: z.string().trim().max(100).nullable().optional(),
          address: z.string().trim().max(200).nullable().optional(),
          mobile: z.string().trim().max(20).nullable().optional(),
          occupation: z.string().trim().max(100).nullable().optional(),
          education: z
            .enum(OPTIONS.educationalAttainment as unknown as [string, ...string[]])
            .nullable()
            .optional(),
          classes: z.array(z.enum(CLASS_LABELS as [string, ...string[]])).default([]),
          rsbsa_no: z.string().trim().max(40).nullable().optional(),
          fishr_no: z.string().trim().max(40).nullable().optional(),
          four_ps_since: fourPsSince,
        }),
        response: { 201: z.object({ id: z.string(), resident_no: z.string() }), ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => {
      const ctx = await requireStaff(req);
      const desk = atCheckInDesk(ctx);
      if (!desk) assertCan(ctx.person, 'residents', 'Resident registry', 'Edit');
      const b = req.body;
      const { store, clock } = req.server.deps;
      // Decided 26 Dec 2026: in a disaster a family isn't left at the door because nobody knows its head's date of birth.
      const born = b.birthdate ?? null;
      if (!born && !desk)
        throw new AppError(400, 'VALIDATION_FAILED', 'The date of birth is required.', [{ path: '/birthdate', message: 'Required' }]);
      if (born && born > manilaDate(clock.now())) throw new AppError(400, 'BIRTHDATE_IN_FUTURE', 'The date of birth is in the future.');
      const mobile = b.mobile ? normalizeMobile(b.mobile) : null;
      if (b.mobile && !mobile) throw new AppError(400, 'INVALID_MOBILE', 'Enter an 11-digit mobile number starting with 09.');
      const has = (label: string) => b.classes.includes(label);
      const memberSince = keepFourPsSince(has('4Ps Beneficiary'), b.four_ps_since, clock);
      const saved = await store.run(async (tx) => {
        const brgy = (await tx.repo(C.barangays).all()).find((x) => x.name.toLowerCase() === b.barangay.toLowerCase());
        if (!brgy) throw new AppError(404, 'BARANGAY_NOT_FOUND', 'That barangay is not one of the 27 barangays of Milagros.');
        assertInScope(ctx.person, 'residents', brgy.name);
        const key = accountNameKey({ first_name: b.firstName, last_name: b.lastName });
        // Without a date the name has to do; a middle name tells two people of one name apart.
        const middle = foldText(b.middleName ?? '');
        const namesakes = (await tx.repo(C.residentAccounts).find({ where: born ? { birthdate: born } : { barangay_id: brgy.id } })).filter(
          (a) => accountNameKey(a) === key && (born || !middle || foldText(a.middle_name ?? '') === middle),
        );
        // An account that was deleted at the resident's request can't be used any more, so its record doesn't stand in the way of
        // a new one: they come back to the counter, or to a center in a storm (26 Dec 2026). A closed copy names the account that
        // was kept, because the registry list doesn't find the copy.
        const same = await recordInUse(tx, namesakes, brgy.id);
        if (same)
          throw new AppError(409, 'ALREADY_IN_REGISTRY', `Already in the registry as ${same.resident_no}. Open that record instead.`);
        const account = await tx.repo(C.residentAccounts).insert({
          user_id: null,
          resident_no: await freeResidentNo({ deps: req.server.deps, tx }),
          first_name: b.firstName,
          middle_name: b.middleName ?? null,
          last_name: b.lastName,
          suffix: b.suffix ?? null,
          birthdate: born,
          sex: (b.sex ?? null) as ResidentAccountRow['sex'],
          email: null,
          mobile,
          mobile_source: mobile ? 'staff' : null,
          mobile_verified_at: null,
          barangay: brgy.name,
          barangay_id: brgy.id,
          purok: b.purok ?? null,
          address: b.address ?? null,
          civil_status: b.civilStatus ?? null,
          occupation: b.occupation ?? null,
          status: STATUS.unverified!,
          profile_completeness: 0,
          blocked: false,
          terms_accepted_at: null,
          demo_scenario: null,
        });
        const ib = individualFromAccount(account, 'Barangay Encoder');
        const ind = await tx.repo(C.individuals).insert({
          ...ib,
          educational_attainment: b.education ?? null,
          is_senior_citizen: has('Senior Citizen'),
          is_pwd: has('Person with Disability (PWD)'),
          is_solo_parent: has('Solo Parent'),
          is_voter: has('Registered Voter'),
          is_four_ps_beneficiary: has('4Ps Beneficiary'),
          is_farmer: has('Farmer'),
          is_fisherfolk: has('Fisherfolk'),
          rsbsa_no: has('Farmer') ? (b.rsbsa_no ?? null) : null,
          fishr_no: has('Fisherfolk') ? (b.fishr_no ?? null) : null,
          four_ps_since: memberSince,
          mobile_source: mobile ? 'staff' : null,
          household: { ...ib.household, sitio_purok: b.purok ?? null, complete_address: b.address ?? null },
        });
        const acc = await tx.repo(C.residentAccounts).update(account.id, { profile_completeness: completeness(ind).overall });
        await ensureHousehold(tx, acc, ind);
        await appendAudit(tx, req, {
          action: 'resident.create',
          entity: 'resident',
          entity_id: acc.id,
          after: { resident_no: acc.resident_no, barangay: acc.barangay },
        });
        return acc;
      });
      return reply.code(201).send({ id: saved.id, resident_no: saved.resident_no });
    },
  );
};
