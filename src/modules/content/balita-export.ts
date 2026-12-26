import type { FastifyRequest } from 'fastify';
import { C, type PostRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { docx } from '../../lib/docx.ts';
import { pdfTable } from '../../lib/pdf-table.ts';
import { DAY_MS, manilaDate } from '../../lib/time.ts';
import { xlsxBook, type Cell } from '../../lib/xlsx.ts';
import { exportFileName } from '../../lib/file-names.ts';
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { preparedFor } from '../overview/exports.ts';
import { testDataReasons } from '../overview/envelope.ts';
import { commentTotal, postCounts, repliesOf, SUB } from './balita-overview.ts';
import { formatDate, formatDateTime } from '../../lib/format-date.ts';
import { formatCount, formatPesoPlain } from '../../lib/format-money.ts';

/**
 * BL-30 (Q-73): the Balita summary report as PDF, Excel or Word, for Balita posts Publish holders, with an optional
 * free-text "Prepared for" (120 characters) and no scheduled email. It follows the overview exports (OVERVIEW-SPEC §1.6):
 * the header and "Exported by", no resident names (comment authors are "Resident"), one audit row per file, and every
 * refusal audited. Hidden comments are listed as hidden, without their text.
 */
export const BALITA_INCLUDE = ['summary', 'published', 'comments', 'drafts'] as const;
type BalitaInclude = (typeof BALITA_INCLUDE)[number];
type Format = 'pdf' | 'xlsx' | 'docx';
const MAX_ROWS = 5000;
/** An instant as a cell: a date-time cell in the workbook, "24 Nov 2026, 3:42 PM" (Manila) in the PDF and Word file. */
const stamp = (iso: string): Cell => ({ datetime: iso });
const inPeriod = (iso: string | null | undefined, from: string, to: string) => {
  if (!iso) return false;
  const d = manilaDate(new Date(iso));
  return d >= from && d <= to;
};

async function refuse(req: FastifyRequest, code: string, message: string, after: Record<string, unknown>): Promise<never> {
  await req.server.deps.store.run((tx) =>
    appendAudit(tx, req, {
      action: 'balita.export_refused',
      entity: 'balita_export',
      entity_id: 'balita',
      after: { ...after, reason: code },
    }),
  );
  throw new AppError(403, code, message);
}

export async function balitaExport(
  req: FastifyRequest,
  body: { format: Format; period?: 7 | 30 | 90 | undefined; include?: BalitaInclude[] | undefined; prepared_for?: string | undefined },
) {
  const ctx = await requireStaff(req);
  const forWhom = preparedFor(body.prepared_for);
  const include = [...new Set(body.include ?? [...BALITA_INCLUDE])];
  if (!include.length) throw new AppError(400, 'VALIDATION_FAILED', 'Choose at least one part to include', { field: 'include' });
  const period = body.period ?? 30;
  const base = { format: body.format, period, include, prepared_for: forWhom };
  if (ctx.viewingAs) await refuse(req, 'ACTUAL_ACTOR_REQUIRED', 'Export as yourself, not while viewing as someone else', base);
  if (!canOpenSub(ctx.person, 'balita', subSlug(SUB.posts)) || !can(ctx.person, 'balita', SUB.posts, 'Publish'))
    await refuse(req, 'MISSING_ACTION', 'Exporting the Balita summary needs Publish on Balita posts', base);
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const to = manilaDate(now),
    from = manilaDate(new Date(now.getTime() - (period - 1) * DAY_MS));
  const posts = await store.repo(C.posts).all();
  const cats = new Map((await store.repo(C.postCategories).all()).map((c) => [c.key, c.name]));
  const audience = (p: PostRow) => p.barangay ?? 'Whole LGU';
  /** For the PDF, whose rows have no column names. `unit`: the word for one, beside the number; `named`: the header first. */
  const sections: Array<{ name: string; columns: Array<{ header: string; width: number; unit?: string; named?: true }>; rows: Cell[][] }> =
    [];
  const published = posts
    .filter((p) => p.status === 'Published' && inPeriod(p.published_at, from, to))
    .sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? ''));
  const comments = (await store.repo(C.postComments).all())
    .filter((c) => inPeriod(c.created_at, from, to))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  const drafts = posts.filter((p) => p.status === 'Draft').sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  if (include.includes('summary')) {
    const live = posts.filter((p) => p.status === 'Published').length;
    const scheduled = drafts.filter((p) => p.scheduled_at).length;
    const shown = comments.filter((c) => c.status === 'Visible');
    sections.push({
      name: 'Summary and key figures',
      columns: [
        { header: 'Figure', width: 60 },
        { header: 'Value', width: 30 },
      ],
      rows: [
        ['Posts live now', live],
        ['Posts published in the period', published.length],
        ['Drafts now', drafts.length],
        ['Of them scheduled', scheduled],
        ['Comments in the period (visible, with LGU replies)', commentTotal(shown)],
        ['Comments hidden by the LGU (of those in the period)', comments.length - shown.length],
        ['Comments answered', comments.filter((c) => repliesOf(c).length).length],
      ],
    });
  }
  if (include.includes('published')) {
    const counts = await postCounts(
      store,
      published.map((p) => p.id),
    );
    sections.push({
      name: 'Published posts',
      columns: [
        { header: 'Published', width: 18 },
        { header: 'Title', width: 50 },
        { header: 'Kind', width: 12 },
        { header: 'Category', width: 18 },
        { header: 'Audience', width: 16 },
        { header: 'Comments', width: 10, unit: 'comment' },
        { header: 'Likes', width: 8, unit: 'like' },
        { header: 'Views', width: 8, unit: 'view' },
      ],
      rows: published.map((p) => {
        const c = counts.get(p.id)!;
        return [
          stamp(p.published_at!),
          p.title,
          p.kind,
          p.category_key ? (cats.get(p.category_key) ?? p.category_key) : 'No category',
          audience(p),
          c.comment_count,
          c.like_count,
          c.view_count,
        ];
      }),
    });
  }
  if (include.includes('comments')) {
    const titles = new Map(posts.map((p) => [p.id, p.title]));
    // No resident names (Q-17): every author is "Resident"; a hidden comment's text is not printed.
    sections.push({
      name: 'Comments',
      columns: [
        { header: 'Time', width: 18 },
        { header: 'Post', width: 40 },
        { header: 'Author', width: 12 },
        { header: 'Comment', width: 60 },
        { header: 'Status', width: 30 },
        { header: 'LGU reply', width: 60, named: true },
      ],
      rows: comments.map((c) => [
        stamp(c.created_at),
        titles.get(c.post_id) ?? '(deleted post)',
        c.by_lgu ? 'LGU' : 'Resident',
        c.status === 'Visible' ? c.body : 'Hidden by the LGU',
        c.status === 'Visible'
          ? 'Visible'
          : `Hidden by ${c.moderated_by ?? 'staff'}${c.moderation_reason ? ` · ${c.moderation_reason}` : ''}`,
        repliesOf(c)
          .map((r) => r.body)
          .join('\n'),
      ]),
    });
  }
  if (include.includes('drafts')) {
    sections.push({
      name: 'Drafts and scheduled posts',
      columns: [
        { header: 'Last edited', width: 18 },
        { header: 'Title', width: 50 },
        { header: 'Kind', width: 12 },
        { header: 'Audience', width: 16 },
        { header: 'Scheduled for', width: 18 },
      ],
      rows: drafts.map((p) => [
        stamp(p.updated_at),
        p.title,
        p.kind,
        audience(p),
        p.scheduled_at ? stamp(p.scheduled_at) : 'Not scheduled',
      ]),
    });
  }
  const rowCount = sections.reduce((t, s) => t + s.rows.length, 0);
  if (rowCount > MAX_ROWS)
    throw new AppError(409, 'EXPORT_TOO_LARGE', `More than ${MAX_ROWS} rows; choose a shorter period`, { rows: rowCount, max: MAX_ROWS });
  const flag = testDataReasons(req).length ? 'Test data' : null;
  const rangeLabel = `${formatDate(from)} to ${formatDate(to)}`;
  const title = `Balita summary · Last ${period} days · ${rangeLabel}`;
  const meta = [
    ...(forWhom ? [`Prepared for: ${forWhom}`] : []),
    `Exported by ${ctx.actor.name} on ${formatDateTime(now)} (Manila)`,
    'Figures from stored records only. Comment authors are shown as "Resident".',
    ...(flag ? [flag] : []),
  ];
  const footer = `Balita summary · ${rangeLabel}${flag ? ` · ${flag}` : ''}`;
  const text = (c: Cell) =>
    c === null || c === undefined
      ? ''
      : typeof c === 'object'
        ? 'datetime' in c
          ? formatDateTime(c.datetime)
          : 'peso' in c
            ? formatPesoPlain(c.peso)
            : formatDate(c.date)
        : typeof c === 'number'
          ? formatCount(c)
          : String(c);
  let bytes: Buffer;
  if (body.format === 'xlsx') {
    const about = {
      sheet: 'About',
      title,
      meta: [],
      columns: [{ header: 'About this file', width: 120 }],
      rows: meta.map((m) => [m] as Cell[]),
      footer,
    };
    bytes = xlsxBook(
      [about, ...sections.map((s) => ({ sheet: s.name, title: s.name, meta: [title], columns: s.columns, rows: s.rows, footer }))],
      now,
    );
  } else if (body.format === 'docx') {
    bytes = docx(
      {
        title,
        meta,
        sections: sections.map((s) => ({ heading: s.name, columns: s.columns, rows: s.rows.map((r) => r.map(text)) })),
        footer,
      },
      now,
    );
  } else {
    bytes = Buffer.from(
      await pdfTable(
        {
          title,
          meta,
          columns: [
            { header: 'Part', width: 22 },
            { header: 'Item', width: 70 },
            { header: 'Details', width: 90 },
          ],
          rows: sections.flatMap((s) =>
            s.rows.map((r) => {
              const named = r.map((c, i) => {
                const { unit, named: withHeader } = s.columns[i] ?? {};
                if (withHeader) return text(c) && `${s.columns[i]!.header}: ${text(c)}`;
                return unit ? `${text(c)} ${unit}${c === 1 ? '' : 's'}` : text(c);
              });
              return [s.name, named[0] ?? '', named.slice(1).filter(Boolean).join(' · ')];
            }),
          ),
          footer,
        },
        now,
      ),
    );
  }
  await store.run((tx) =>
    appendAudit(tx, req, {
      action: 'balita.export',
      entity: 'balita_export',
      entity_id: 'balita',
      after: { ...base, from, to, rows: rowCount, parts: sections.map((s) => s.name) },
    }),
  );
  return { bytes, rows: rowCount, filename: exportFileName('balita-summary', body.format, { date: now }) };
}

/** "Recent reports": the person's own last three Balita exports, from the export audit (no re-download). */
export async function recentBalitaExports(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  const rows = (await req.server.deps.store.repo(C.auditLog).find({ where: { action: 'balita.export', actor_user_id: ctx.user.id } }))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 3);
  return {
    items: rows.map((r) => {
      const a = (r.after ?? {}) as { format?: string; period?: number; from?: string; to?: string; prepared_for?: string | null };
      return {
        at: r.created_at,
        by: r.actor_name,
        format: a.format ?? null,
        period_days: a.period ?? null,
        from: a.from ?? null,
        to: a.to ?? null,
        prepared_for: a.prepared_for ?? null,
      };
    }),
  };
}
