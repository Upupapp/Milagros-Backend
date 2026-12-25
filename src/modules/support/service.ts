import { revokeAllSessions } from '../identity/sessions.ts';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  C,
  type FaqRow,
  type PostCommentReply,
  type PrivacyErasure,
  type PrivacyRequestRow,
  type PrivacyStatus,
  type PrivacyType,
  type PrivacyVia,
  type ProblemReplyRow,
  type ProblemReportRow,
  type ResidentAccountRow,
  type UserRow,
} from '../../data/collections.ts';
import type { Deps } from '../../container.ts';
import { AppError } from '../../lib/errors.ts';
import { zip } from '../../lib/zip.ts';
import { UniqueViolationError, type RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { inScope } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeIn, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { discardUnrecorded, storeThenRecord } from '../files/service.ts';
import { citizenDto as citizenCommandDto } from '../command/media.ts';
import { currentMembership } from '../alerts/audience.ts';
import { safeEvacuationExport } from '../evacuees/service.ts';
import { safeReliefExport } from '../relief/service.ts';
import { assertVersion, saveChange } from '../audit/no-change.ts';
import { retentionRules, RETENTION_RECORDS, type RetentionRule } from '../directory/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { foldText } from '../../lib/fold-text.ts';
import { maskMobile } from '../../lib/mask-mobile.ts';
import { officerName } from './privacy-settings.ts';
import { isOpen } from '../verification/service.ts';
import { FAQ_CORRECTIONS, FAQ_SEED } from './faq-seed.ts';
import { deleteRequestChat } from '../request-chat/service.ts';
import { formatDate, formatDateTime } from '../../lib/format-date.ts';
import { PRIVACY_STATUS_RESIDENT } from '../../lib/status-labels.ts';
import { exportFileName } from '../../lib/file-names.ts';

const TAB = 'support';
/** Days the LGU gives itself to answer a privacy request. A placeholder until a DPO is named (open decision). */
const PRIVACY_DUE_DAYS = 30;
const DAY = 86_400_000;

async function staff(req: FastifyRequest, sub: string, action: 'View' | 'Reply' | 'Close') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, sub);
  if (action !== 'View') assertCan(ctx.person, TAB, sub, action);
  return ctx;
}

// ================================================================ problem reports
/** BE-18: a closed report reads Completed to the resident, the app's existing label ("closed with nothing left to do"). */
const REPORT_LABEL: Record<ProblemReportRow['status'], string> = { New: 'Sent', Replied: 'Replied', Closed: 'Completed' };
const saidAt = (r: ProblemReplyRow) => r.said_at ?? r.created_at;
const replyDto = (r: ProblemReplyRow) => ({ id: r.id, by: r.by, text: r.text, at: saidAt(r) });
/** Everything written after the report itself, oldest first. */
const thread = (replies: ProblemReplyRow[]) =>
  [...replies].sort((a, b) => saidAt(a).localeCompare(saidAt(b)) || a.created_at.localeCompare(b.created_at));
const reportDto = (r: ProblemReportRow, replies: ProblemReplyRow[]) => ({
  id: r.id,
  ref: r.ref,
  category: r.category,
  screen: r.screen,
  text: r.text,
  status: r.status,
  status_label: REPORT_LABEL[r.status],
  // The staff replies only, as before: an app without `messages` never shows the resident's own words as the office's.
  replies: thread(replies)
    .filter((x) => !x.from_resident)
    .map(replyDto),
  messages: thread(replies).map((x) => ({
    from: x.from_resident ? ('you' as const) : ('office' as const),
    text: x.text,
    at: saidAt(x),
  })),
  can_write_back: r.status !== 'New',
  created_at: r.created_at,
  closed_at: r.closed_at,
  closing_note: r.closing_note ?? null,
});
const staffReportDto = (r: ProblemReportRow, replies: ProblemReplyRow[]) => ({
  ...reportDto(r, replies),
  closed_by: r.closed_by ?? null,
  name: r.name,
  barangay: r.barangay,
  about: r.screen ? `${r.category} · ${r.screen}` : r.category,
  app_version: r.app_version,
  version: r.version,
});
const repliesFor = async (tx: RepositoryFactory, id: string) => tx.repo(C.problemReplies).all({ report_id: id });

export async function submitProblem(
  req: FastifyRequest,
  body: {
    client_uuid: string;
    category: ProblemReportRow['category'];
    screen?: string | null | undefined;
    text: string;
    app_version?: string | undefined;
  },
) {
  const { user, account } = await requireCitizen(req);
  const { store, refs } = req.server.deps;
  const prior = await store.repo(C.problemReports).findOne({ user_id: user.id, client_uuid: body.client_uuid });
  if (prior) return { created: false, dto: reportDto(prior, await repliesFor(store, prior.id)) };
  const ref = await refs.next('PR');
  try {
    return await store.run(async (tx) => {
      const row = await tx.repo(C.problemReports).insert({
        ref,
        client_uuid: body.client_uuid,
        user_id: user.id,
        account_id: account.id,
        name: fullName(account),
        barangay: account.barangay,
        category: body.category,
        screen: body.screen?.trim() || null,
        text: body.text.trim(),
        app_version: body.app_version ?? null,
        status: 'New',
        closed_at: null,
      });
      return { created: true, dto: reportDto(row, []) };
    });
  } catch (e) {
    // A racing replay lost on the unique (user_id, client_uuid) key: answer with the winner. Any other error surfaces.
    if (!(e instanceof UniqueViolationError)) throw e;
    const again = await store.repo(C.problemReports).findOne({ user_id: user.id, client_uuid: body.client_uuid });
    if (again) return { created: false, dto: reportDto(again, await repliesFor(store, again.id)) };
    throw e;
  }
}
export async function myProblems(req: FastifyRequest) {
  const { user } = await requireCitizen(req);
  const { store } = req.server.deps;
  const rows = (await store.repo(C.problemReports).all({ user_id: user.id })).sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { items: await Promise.all(rows.map(async (r) => reportDto(r, await repliesFor(store, r.id)))) };
}

/**
 * SUP-09 (25 Dec 2026): the resident writes back on a report staff replied to or closed. The words join the thread and the
 * report is New again, so it returns to the staff queue. A closing note moves into the thread, where it stays readable.
 */
export async function writeBack(req: FastifyRequest, id: string, message: string) {
  const { user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const text = message.trim();
  return store.run(async (tx) => {
    const r = await tx.repo(C.problemReports).get(id);
    if (!r || r.user_id !== user.id) throw new AppError(404, 'NOT_FOUND', 'This report can’t be found');
    const replies = thread(await repliesFor(tx, r.id));
    if (r.status === 'New') {
      // The same words sent again after a lost answer are already saved.
      const last = replies.at(-1);
      if (last?.from_resident && last.text === text) return reportDto(r, replies);
      throw new AppError(409, 'REPORT_WAITING', 'Your report is already waiting for an answer from the office.');
    }
    if (r.closing_note)
      await tx.repo(C.problemReplies).insert({
        report_id: r.id,
        by: r.closed_by ?? 'Milagros LGU',
        by_user_id: null,
        text: r.closing_note,
        said_at: r.closed_at ?? r.updated_at,
      });
    await tx.repo(C.problemReplies).insert({ report_id: r.id, by: r.name, by_user_id: user.id, text, from_resident: true });
    const saved = await tx
      .repo(C.problemReports)
      .update(
        r.id,
        { status: 'New', closed_at: null, closing_note: null, closed_by: null, reopened_at: clock.now().toISOString() },
        r.version,
      );
    return reportDto(saved, await repliesFor(tx, r.id));
  });
}

export async function staffProblems(
  req: FastifyRequest,
  q: { status?: ProblemReportRow['status'] | undefined; barangay?: string | undefined },
) {
  const ctx = await staff(req, 'Problem reports', 'View');
  const { store } = req.server.deps;
  let rows = (await store.repo(C.problemReports).all()).filter((r) => inScope(ctx.person, TAB, r.barangay));
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  if (q.barangay) rows = rows.filter((r) => r.barangay === q.barangay);
  const all = (await store.repo(C.problemReports).all()).filter((r) => inScope(ctx.person, TAB, r.barangay));
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    counts: {
      New: all.filter((r) => r.status === 'New').length,
      Replied: all.filter((r) => r.status === 'Replied').length,
      Closed: all.filter((r) => r.status === 'Closed').length,
    },
    items: await Promise.all(rows.map(async (r) => staffReportDto(r, await repliesFor(store, r.id)))),
  };
}
async function reportFor(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const r = (await tx.repo(C.problemReports).get(id)) ?? (await tx.repo(C.problemReports).findOne({ ref: id }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No problem report "${id}"`);
  assertInScope(ctx.person, TAB, r.barangay);
  return r;
}
export async function staffProblem(req: FastifyRequest, id: string) {
  const ctx = await staff(req, 'Problem reports', 'View');
  const { store } = req.server.deps;
  const r = await reportFor(store, ctx, id);
  return staffReportDto(r, await repliesFor(store, r.id));
}
export async function replyProblem(req: FastifyRequest, id: string, text: string, expectedVersion?: number | undefined) {
  const ctx = await staff(req, 'Problem reports', 'Reply');
  const { store, notifier } = req.server.deps;
  return store.run(async (tx) => {
    const r = await reportFor(tx, ctx, id);
    if (r.status === 'Closed') throw new AppError(409, 'REPORT_CLOSED', 'This report is already closed. Your reply was not sent.');
    // SUP-05 (25 Dec 2026): someone else answered since this person read it.
    assertVersion('problem_report', r, expectedVersion);
    await tx.repo(C.problemReplies).insert({ report_id: r.id, by: ctx.actor.name, by_user_id: ctx.user.id, text: text.trim() });
    // Written on every reply, so the version moves and a second answer from an old page is noticed.
    const saved = await tx.repo(C.problemReports).update(r.id, { status: 'Replied' }, r.version);
    // "A reply appears in their Alerts inbox" (portal Problem reports page).
    await notifier.notify(tx, {
      user_id: r.user_id,
      category: 'account',
      kind: 'support.replied',
      level: 'info',
      title: 'Reply to your problem report',
      body: `${r.ref}: ${text.trim().slice(0, 200)}`,
      deep_link: `milagros://support/reports/${r.id}`,
      data: { report_id: r.id, ref: r.ref },
      dedupe_key: `support-reply:${r.id}:${(await repliesFor(tx, r.id)).length}`,
    });
    await appendAudit(tx, req, {
      action: 'problem_report.reply',
      entity: 'problem_report',
      entity_id: r.id,
      before: { status: r.status },
      after: { status: saved.status, reply: text.trim() },
    });
    return staffReportDto(saved, await repliesFor(tx, r.id));
  });
}
/**
 * BE-18 (owner, 18 Nov 2026): whoever holds Close on Problem reports (the MIO, head and staff, and the Super Admin) closes a
 * report with a short note. The resident sees the note on the report and gets it as a notice, like a reply.
 * BE-22 (owner, 18 Nov 2026): a new report can be closed before anyone replied (a duplicate, already fixed, spam). The note
 * is then the only answer the resident reads, so it is required (400 VALIDATION_FAILED on `note`); on a replied report it
 * stays optional, as v1 has it.
 */
export async function closeProblem(req: FastifyRequest, id: string, note: string | undefined) {
  const ctx = await staff(req, 'Problem reports', 'Close');
  const { store, clock, notifier } = req.server.deps;
  return store.run(async (tx) => {
    const r = await reportFor(tx, ctx, id);
    if (r.status === 'Closed')
      throw new AppError(409, 'INVALID_TRANSITION', 'This report is already closed', { from: r.status, to: 'Closed' });
    const text = note?.trim() || null;
    if (r.status === 'New' && !text) {
      throw new AppError(
        400,
        'VALIDATION_FAILED',
        'Write a closing note for the resident: their message has no reply yet, so the note is their answer',
        [
          {
            path: '/note',
            field: 'note',
            message: 'Write a closing note (5 to 500 characters); it is the answer the resident reads',
          },
        ],
      );
    }
    const saved = await tx
      .repo(C.problemReports)
      .update(r.id, { status: 'Closed', closed_at: clock.now().toISOString(), closing_note: text, closed_by: ctx.actor.name }, r.version);
    await notifier.notify(tx, {
      user_id: r.user_id,
      category: 'account',
      kind: 'support.closed',
      level: 'info',
      title: 'Your problem report is closed',
      body: text ? `${r.ref}: ${text.slice(0, 200)}` : `${r.ref} is closed.`,
      deep_link: `milagros://support/reports/${r.id}`,
      data: { report_id: r.id, ref: r.ref },
      // One per closing: a report the resident wrote back on can be closed again.
      dedupe_key: `support-closed:${r.id}:${r.version}`,
    });
    await appendAudit(tx, req, {
      action: 'problem_report.close',
      entity: 'problem_report',
      entity_id: r.id,
      before: { status: r.status },
      after: { status: 'Closed', note: text },
    });
    return staffReportDto(saved, await repliesFor(tx, r.id));
  });
}

// ================================================================ FAQ
const faqDto = (f: FaqRow) => ({
  id: f.id,
  section: f.section,
  question: f.question,
  answer: f.answer,
  status: f.status,
  sort: f.sort,
  edited_by: f.edited_by,
  updated_at: f.updated_at,
  version: f.version,
});
export async function publicFaq(deps: Deps, q: { q?: string | undefined }) {
  let rows = (await deps.store.repo(C.faq).all({ status: 'Published' })).sort((a, b) => a.sort - b.sort);
  if (q.q) {
    const n = q.q.toLowerCase();
    rows = rows.filter((f) => f.question.toLowerCase().includes(n) || f.answer.toLowerCase().includes(n));
  }
  const sections: Array<{ section: string; items: Array<{ id: string; question: string; answer: string }> }> = [];
  for (const f of rows) {
    let s = sections.find((x) => x.section === f.section);
    if (!s) sections.push((s = { section: f.section, items: [] }));
    s.items.push({ id: f.id, question: f.question, answer: f.answer });
  }
  return { sections };
}
export async function staffFaq(req: FastifyRequest) {
  await staff(req, 'Help & FAQ', 'View');
  const rows = (await req.server.deps.store.repo(C.faq).all()).sort((a, b) => a.sort - b.sort);
  return {
    counts: {
      published: rows.filter((f) => f.status === 'Published').length,
      drafts: rows.filter((f) => f.status === 'Draft').length,
      // IMP-02 (25 Dec 2026): one count per tab, under the tab's own status.
      Published: rows.filter((f) => f.status === 'Published').length,
      Draft: rows.filter((f) => f.status === 'Draft').length,
      sections: new Set(rows.map((f) => f.section)).size,
    },
    items: rows.map(faqDto),
  };
}
/** IMP-03 (25 Dec 2026): "dokyu" joins the section "Dokyu" instead of making one of its own. */
const sectionLike = (rows: FaqRow[], section: string) =>
  rows.find((f) => f.section.toLowerCase() === section.trim().toLowerCase())?.section ?? section.trim();
/** IMP-03: the same question twice would show residents two answers. */
function assertNewQuestion(rows: FaqRow[], question: string, ownId?: string) {
  const asked = question.trim().toLowerCase();
  const same = rows.find((f) => f.id !== ownId && f.question.trim().toLowerCase() === asked);
  if (same)
    throw new AppError(409, 'DUPLICATE_QUESTION', `This question is already under ${same.section}. Edit that one instead.`, {
      field: 'question',
      id: same.id,
      section: same.section,
    });
}
/** FAQ edits use the tab's Reply action (the portal has View / Reply / Close on Support). */
export async function createFaq(
  req: FastifyRequest,
  body: { section: string; question: string; answer: string; status?: FaqRow['status'] | undefined; sort?: number | undefined },
) {
  const ctx = await staff(req, 'Help & FAQ', 'Reply');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const all = await tx.repo(C.faq).all();
    assertNewQuestion(all, body.question);
    const max = Math.max(0, ...all.map((f) => f.sort));
    const row = await tx.repo(C.faq).insert({
      section: sectionLike(all, body.section),
      question: body.question.trim(),
      answer: body.answer.trim(),
      status: body.status ?? 'Draft',
      sort: body.sort ?? max + 10,
      edited_by: ctx.actor.name,
    });
    await appendAudit(tx, req, { action: 'faq.create', entity: 'faq', entity_id: row.id, before: null, after: faqDto(row) });
    return faqDto(row);
  });
}
export async function updateFaq(
  req: FastifyRequest,
  id: string,
  input: Partial<Pick<FaqRow, 'section' | 'question' | 'answer' | 'status' | 'sort'>> & { expected_version?: number | undefined },
) {
  const { expected_version, ...patch } = input;
  const ctx = await staff(req, 'Help & FAQ', 'Reply');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const f = await tx.repo(C.faq).get(id);
    if (!f) throw new AppError(404, 'NOT_FOUND', `No FAQ entry "${id}"`);
    const clean = Object.fromEntries(
      Object.entries(patch)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]),
    ) as Partial<FaqRow>;
    const others = (await tx.repo(C.faq).all()).filter((x) => x.id !== f.id);
    if (clean.question !== undefined && clean.question !== f.question) assertNewQuestion(others, clean.question);
    if (clean.section !== undefined && clean.section !== f.section) clean.section = sectionLike(others, clean.section);
    const { saved } = await saveChange(tx, req, tx.repo(C.faq), f, clean, {
      expectedVersion: expected_version,
      meta: { edited_by: ctx.actor.name },
      audit: (saved) => ({ action: 'faq.update', entity: 'faq', entity_id: f.id, before: faqDto(f), after: faqDto(saved) }),
    });
    return faqDto(saved);
  });
}
export async function deleteFaq(req: FastifyRequest, id: string, expectedVersion?: number | undefined) {
  await staff(req, 'Help & FAQ', 'Reply');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const f = await tx.repo(C.faq).get(id);
    if (!f) throw new AppError(404, 'NOT_FOUND', `No FAQ entry "${id}"`);
    assertVersion('faq', f, expectedVersion);
    await tx.repo(C.faq).delete(f.id);
    await appendAudit(tx, req, { action: 'faq.delete', entity: 'faq', entity_id: f.id, before: faqDto(f), after: null });
    return { deleted: true as const };
  });
}
export async function seedFaq(store: Deps['store']) {
  return store.run(async (tx) => {
    if ((await tx.repo(C.faq).count()) > 0) {
      // SUP-10 (25 Dec 2026): file answers that still read as first seeded get the right file types and button names.
      for (const [question, answer, fixed] of FAQ_CORRECTIONS) {
        const f = await tx.repo(C.faq).findOne({ question });
        if (f && f.answer === answer) await tx.repo(C.faq).update(f.id, fixed, f.version);
      }
      return { inserted: 0 };
    }
    let sort = 0;
    for (const [section, question, answer] of FAQ_SEED)
      await tx.repo(C.faq).insert({ section, question, answer, status: 'Published', sort: (sort += 10), edited_by: null });
    return { inserted: FAQ_SEED.length };
  });
}

// ================================================================ privacy requests (RA 10173)
const PRIVACY_TYPE_LABEL: Record<PrivacyType, string> = {
  access: 'Copy of my data',
  correct: 'Correct my data',
  delete: 'Delete my account and data',
};
const VIA_WORDS = { email: 'by e-mail', counter: 'at the counter' } as const;
/** The resident's words for each status: the status module's (standards batch 4). */
const RESIDENT_PRIVACY_LABEL: Record<PrivacyStatus, string> = PRIVACY_STATUS_RESIDENT;
const privacyDto = (r: PrivacyRequestRow) => ({
  id: r.id,
  ref: r.ref,
  type: r.type,
  type_label: PRIVACY_TYPE_LABEL[r.type],
  details: r.details,
  status: r.status,
  status_label: RESIDENT_PRIVACY_LABEL[r.status],
  due_at: r.due_at,
  export_file_id: r.export_file_id,
  erasure: r.erasure,
  history: r.history,
  created_at: r.created_at,
  completed_at: r.completed_at,
  received_via: r.received_via ?? ('app' as const),
});
/** desk-X03 (25 Dec 2026): how staff checked the identity is an internal remark; the resident never gets it. */
const residentHistory = (r: PrivacyRequestRow) => r.history.map((h) => (h.status === 'Under Verification' ? { ...h, note: null } : h));
const residentPrivacyDto = (r: PrivacyRequestRow) => ({ ...privacyDto(r), history: residentHistory(r) });
const staffPrivacyDto = (r: PrivacyRequestRow, now: Date) => ({
  ...privacyDto(r),
  name: r.name,
  barangay: r.barangay,
  handled_by: r.handled_by ?? 'Unassigned',
  recorded_by: r.recorded_by ?? null,
  overdue: !r.completed_at && new Date(r.due_at).getTime() < now.getTime(),
});

interface NewPrivacyRequest {
  type: PrivacyType;
  details?: string | null | undefined;
}
/**
 * Files a privacy request for a resident: the same reference, due date, first status and one-open-request rule whether
 * they sent it in the app (`staff` null) or staff recorded it for them (S1), which is also audited.
 */
async function filePrivacyRequest(
  req: FastifyRequest,
  { user, account }: { user: UserRow; account: ResidentAccountRow },
  body: NewPrivacyRequest,
  staff: { ctx: StaffContext; via: Exclude<PrivacyVia, 'app'> } | null,
): Promise<PrivacyRequestRow> {
  const { store, refs, clock, notifier } = req.server.deps;
  const details = body.details?.trim() || null;
  if (body.type === 'correct' && (!details || details.length < 10))
    throw new AppError(400, 'VALIDATION_FAILED', 'Say what should be corrected (at least 10 characters)', { field: 'details' });
  const open = (await store.repo(C.privacyRequests).all({ user_id: user.id, type: body.type })).find(
    (r) => r.status === 'Pending Review' || r.status === 'Under Verification',
  );
  if (open)
    throw new AppError(
      409,
      'PRIVACY_REQUEST_OPEN',
      staff
        ? `This resident already has an open request of this kind (${open.ref}).`
        : `You already have an open request of this kind (${open.ref})`,
      { ref: open.ref, id: open.id },
    );
  const ref = await refs.next('DP');
  return store.run(async (tx) => {
    const now = clock.now();
    const row = await tx.repo(C.privacyRequests).insert({
      ref,
      user_id: user.id,
      account_id: account.id,
      name: fullName(account),
      barangay: account.barangay,
      type: body.type,
      details,
      status: 'Pending Review',
      handled_by: null,
      handled_by_user_id: null,
      due_at: new Date(now.getTime() + PRIVACY_DUE_DAYS * DAY).toISOString(),
      history: [{ status: 'Pending Review', by: staff?.ctx.actor.name ?? fullName(account), at: now.toISOString(), note: null }],
      export_file_id: null,
      erasure: null,
      completed_at: null,
      received_via: staff?.via ?? 'app',
      recorded_by_user_id: staff?.ctx.user.id ?? null,
      recorded_by: staff?.ctx.actor.name ?? null,
    });
    await notifier.notify(tx, {
      user_id: user.id,
      category: 'account',
      kind: 'privacy.received',
      level: 'info',
      title: 'Privacy request received',
      body: staff
        ? `${ref}: ${PRIVACY_TYPE_LABEL[body.type]}. Staff recorded the request you made ${VIA_WORDS[staff.via]}. If you did not ask for this, tell the Municipality.`
        : `${ref}: ${PRIVACY_TYPE_LABEL[body.type]}. The municipality will confirm your identity first.`,
      deep_link: `milagros://privacy/${row.id}`,
      data: { privacy_request_id: row.id, ref },
      dedupe_key: `privacy:${row.id}:received`,
    });
    if (staff)
      await appendAudit(tx, req, {
        action: 'privacy_request.record',
        entity: 'privacy_request',
        entity_id: row.id,
        after: { ref, type: body.type, received_via: staff.via },
      });
    return row;
  });
}
export async function createPrivacyRequest(req: FastifyRequest, body: NewPrivacyRequest) {
  return residentPrivacyDto(await filePrivacyRequest(req, await requireCitizen(req), body, null));
}

/** At most this many residents come back from the search for whom a request can be recorded. */
const RESIDENT_MATCHES = 10;
/**
 * S1: the residents staff can record a request for: an app account that is still open, in the person's barangays. Every
 * word typed must be in the name; or the resident number, or at least 4 digits of the mobile number, match.
 */
export async function privacyResidents(req: FastifyRequest, q: string) {
  const ctx = await staff(req, 'Privacy requests', 'Reply');
  const { store } = req.server.deps;
  const words = foldText(q).split(' ');
  const digits = /^[\d\s+()-]+$/.test(q) ? q.replace(/\D/g, '').replace(/^63/, '') : '';
  const scope = scopeIn<ResidentAccountRow>(ctx.person, TAB);
  const found = (
    await store
      .repo(C.residentAccounts)
      .project({ where: { blocked: false }, ...(scope ? { in: scope } : {}) }, [
        'id',
        'user_id',
        'resident_no',
        'first_name',
        'middle_name',
        'last_name',
        'suffix',
        'barangay',
        'mobile',
      ])
  )
    .map((a) => ({ ...a, name: fullName(a) }))
    .filter((a) => {
      if (!a.user_id) return false;
      const name = foldText(a.name);
      return (
        words.every((w) => name.includes(w)) ||
        a.resident_no.toLowerCase().includes(q.toLowerCase()) ||
        (digits.length >= 4 && (a.mobile ?? '').includes(digits))
      );
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.resident_no.localeCompare(b.resident_no));
  const users = await store.repo(C.users).project({ in: { id: found.map((a) => a.user_id!) } }, ['id', 'disabled_at']);
  const open = new Set(users.filter((u) => !u.disabled_at).map((u) => u.id));
  return {
    items: found
      .filter((a) => open.has(a.user_id!))
      .slice(0, RESIDENT_MATCHES)
      .map((a) => ({ id: a.id, name: a.name, barangay: a.barangay, resident_no: a.resident_no, mobile_masked: maskMobile(a.mobile) })),
  };
}
/** S1: staff record the request a resident made by e-mail or at the counter. Identity is still checked in the next step. */
export async function recordPrivacyRequest(
  req: FastifyRequest,
  body: NewPrivacyRequest & { resident_id: string; received_via: Exclude<PrivacyVia, 'app'> },
) {
  const ctx = await staff(req, 'Privacy requests', 'Reply');
  const { store, clock } = req.server.deps;
  const account = await store.repo(C.residentAccounts).get(body.resident_id);
  const user = account?.user_id ? await store.repo(C.users).get(account.user_id) : null;
  // The same answer for a resident who is not there and one outside the person's barangays.
  if (!account || !user || !inScope(ctx.person, TAB, account.barangay))
    throw new AppError(404, 'NOT_FOUND', 'No resident with an app account matches');
  if (account.blocked || user.disabled_at) throw new AppError(409, 'ACCOUNT_CLOSED', 'This account is already closed.');
  return staffPrivacyDto(await filePrivacyRequest(req, { user, account }, body, { ctx, via: body.received_via }), clock.now());
}
export async function myPrivacyRequests(req: FastifyRequest) {
  const { user } = await requireCitizen(req);
  const rows = await req.server.deps.store.repo(C.privacyRequests).all({ user_id: user.id });
  return { items: rows.sort((a, b) => b.created_at.localeCompare(a.created_at)).map(residentPrivacyDto) };
}

export async function staffPrivacyRequests(req: FastifyRequest, q: { status?: PrivacyStatus | undefined }) {
  const ctx = await staff(req, 'Privacy requests', 'View');
  const { store, clock } = req.server.deps;
  const all = (await store.repo(C.privacyRequests).all()).filter((r) => inScope(ctx.person, TAB, r.barangay));
  const rows = (q.status ? all.filter((r) => r.status === q.status) : all).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const officer = await officerName(store);
  return {
    note: officer
      ? `Requests under the Data Privacy Act of 2012 (RA 10173). Data Protection Officer: ${officer}.`
      : 'Requests under the Data Privacy Act of 2012 (RA 10173). The LGU needs a Data Protection Officer to own these; none is named yet.',
    counts: {
      open: all.filter((r) => !r.completed_at).length,
      completed: all.filter((r) => r.status === 'Released').length,
      access: all.filter((r) => r.type === 'access').length,
      delete: all.filter((r) => r.type === 'delete').length,
      // IMP-02 (25 Dec 2026): one count per tab, under the tab's own status.
      ...Object.fromEntries(
        (['Pending Review', 'Under Verification', 'Released', 'Rejected'] as const).map((s) => [
          s,
          all.filter((r) => r.status === s).length,
        ]),
      ),
    },
    items: rows.map((r) => staffPrivacyDto(r, clock.now())),
  };
}
async function privacyFor(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const r = (await tx.repo(C.privacyRequests).get(id)) ?? (await tx.repo(C.privacyRequests).findOne({ ref: id }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No privacy request "${id}"`);
  assertInScope(ctx.person, TAB, r.barangay);
  return r;
}
export async function staffPrivacyRequest(req: FastifyRequest, id: string) {
  const ctx = await staff(req, 'Privacy requests', 'View');
  return staffPrivacyDto(await privacyFor(req.server.deps.store, ctx, id), req.server.deps.clock.now());
}

const PRIVACY_NEXT: Record<'verify' | 'complete' | 'decline', { from: PrivacyStatus[]; to: PrivacyStatus; action: 'Reply' | 'Close' }> = {
  verify: { from: ['Pending Review'], to: 'Under Verification', action: 'Reply' },
  complete: { from: ['Under Verification'], to: 'Released', action: 'Close' },
  // SUP-07 (25 Dec 2026): also before the identity is confirmed, for someone it can't be confirmed for.
  decline: { from: ['Pending Review', 'Under Verification'], to: 'Rejected', action: 'Close' },
};
/** Pending Review → (identity confirmed) Under Verification → Released (done); Rejected (declined, with a reason) from either. */
export async function movePrivacyRequest(req: FastifyRequest, id: string, step: keyof typeof PRIVACY_NEXT, note: string) {
  const t = PRIVACY_NEXT[step];
  const ctx = await staff(req, 'Privacy requests', t.action);
  const { store, clock, jobs, notifier } = req.server.deps;
  return store.run(async (tx) => {
    const r = await privacyFor(tx, ctx, id);
    if (!t.from.includes(r.status))
      throw new AppError(409, 'INVALID_TRANSITION', `A ${r.status} request cannot be moved to ${t.to}`, { from: r.status, to: t.to });
    const at = clock.now().toISOString();
    const done = t.to === 'Released' || t.to === 'Rejected';
    const saved = await tx.repo(C.privacyRequests).update(
      r.id,
      {
        status: t.to,
        handled_by: ctx.actor.name,
        handled_by_user_id: ctx.user.id,
        completed_at: done ? at : null,
        history: [...r.history, { status: t.to, by: ctx.actor.name, at, note: note.trim() }],
      },
      r.version,
    );
    if (t.to === 'Released' && r.type === 'access')
      await jobs.enqueue('privacy.export', { privacy_request_id: r.id }, { key: `privacy-export:${r.id}`, tx });
    if (t.to === 'Released' && r.type === 'delete')
      await jobs.enqueue('privacy.erase', { privacy_request_id: r.id }, { key: `privacy-erase:${r.id}`, tx });
    const body =
      t.to === 'Under Verification'
        ? `${r.ref}: your identity is confirmed and the request is being worked on.`
        : t.to === 'Rejected'
          ? `${r.ref} was declined: ${note.trim()}`
          : r.type === 'access'
            ? `${r.ref}: your data copy is being prepared. You will get another notice when it is ready.`
            : r.type === 'delete'
              ? `${r.ref}: your account is being closed. Records the law requires us to keep are kept until their period ends.`
              : `${r.ref}: ${note.trim()}`;
    await notifier.notify(tx, {
      user_id: r.user_id,
      category: 'account',
      kind: 'privacy.updated',
      level: t.to === 'Rejected' ? 'warning' : 'info',
      title: 'Privacy request update',
      body,
      deep_link: `milagros://privacy/${r.id}`,
      data: { privacy_request_id: r.id, ref: r.ref, status: t.to },
      dedupe_key: `privacy:${r.id}:${t.to}`,
    });
    await appendAudit(tx, req, {
      action: `privacy_request.${step}`,
      entity: 'privacy_request',
      entity_id: r.id,
      before: { status: r.status },
      after: { status: t.to, note: note.trim() },
    });
    return staffPrivacyDto(saved, clock.now());
  });
}

// ---------------------------------------------------------------- export (access)
const SECRET_KEYS = /(_enc|password|secret|hash|token_version|auth_uid|^key$|^strokes$)/;
function clean<T extends object>(row: T): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([k]) => !SECRET_KEYS.test(k))
      .map(([k, v]) => [k, k === 'push_token' && typeof v === 'string' ? `…${v.slice(-4)}` : v]),
  );
}
/** Everything the system holds about the resident, as JSON files in a zip (secrets and encrypted values left out). */
export async function collectResidentData(tx: RepositoryFactory, userId: string, accountId: string, at: Date) {
  const byUser = async <K extends keyof typeof C>(k: K, field = 'user_id') =>
    (await tx.repo(C[k] as never as typeof C.devices).all())
      .filter((r) => (r as unknown as Record<string, unknown>)[field] === userId)
      .map(clean);
  const byAccount = async <K extends keyof typeof C>(k: K, field = 'account_id') =>
    (await tx.repo(C[k] as never as typeof C.devices).all())
      .filter((r) => (r as unknown as Record<string, unknown>)[field] === accountId)
      .map(clean);
  const user = await tx.repo(C.users).get(userId);
  const account = await tx.repo(C.residentAccounts).get(accountId);
  const reports = await tx.repo(C.problemReports).all({ user_id: userId });
  const replies = (await tx.repo(C.problemReplies).all()).filter((r) => reports.some((p) => p.id === r.report_id));
  const files = (await tx.repo(C.files).all()).filter(
    (f) => !f.deleted_at && (f.owner_user_id === userId || f.subject_user_id === userId) && f.purpose !== 'privacy_export',
  );
  // BE-21: a resident may be in several advisory communities; the file lists each membership (an empty list for none).
  const safeMemberships = [];
  for (const membership of await tx.repo(C.alertMemberships).find({ where: { user_id: userId } })) {
    const community = await tx.repo(C.alertCommunities).get(membership.community_id);
    if (community)
      safeMemberships.push({
        community_id: community.id,
        community_name: community.name,
        barangay_id: community.barangay_id,
        active: membership.active,
        checked_at: membership.provenance.checked_at,
        expires_at: membership.provenance.expires_at,
        source_current: (await currentMembership(tx, membership, community, at.toISOString())).current,
      });
  }
  return {
    'account.json': { user: user ? clean(user) : null, resident_account: account ? clean(account) : null },
    'profile.json': {
      individual: await byAccount('individuals'),
      emergency_contacts: await byAccount('emergencyContacts'),
      households: await byAccount('households', 'owner_account_id'),
      families: await byAccount('families', 'owner_account_id'),
      profile_changes: await byAccount('profileChanges'),
    },
    'verification.json': await byAccount('verificationSubmissions'),
    'requests.json': await byUser('requests', 'applicant_user_id'),
    'payments.json': await byAccount('payments'),
    'incident-reports.json': await byUser('incidents'),
    'command-reports.json': (await tx.repo(C.commandCases).find({ where: { owner_user_id: userId } })).map(citizenCommandDto),
    'advisory-membership.json': safeMemberships,
    'evacuation.json': await safeEvacuationExport(tx, userId),
    'relief.json': await safeReliefExport(tx, userId),
    'ids.json': {
      resident_id: await byAccount('residentIds'),
      resident_id_opened: await byAccount('residentIdClaims'),
      wallet: await byAccount('walletIds'),
      signature: await byAccount('signatures'),
    },
    'master-file.json': await byAccount('masterFile'),
    'notifications.json': {
      inbox: await byUser('notifications'),
      preferences: await byUser('notificationPreferences'),
      devices: await byUser('devices'),
    },
    'community.json': {
      // B14: the LGU's reply is in the copy without the staff who wrote it.
      comments: (await byUser('postComments')).map((c) => {
        const reply = c['reply'] as PostCommentReply | null | undefined;
        return reply ? { ...c, reply: { body: reply.body, at: reply.at } } : c;
      }),
      likes: await byUser('postLikes'),
      saves: await byUser('postSaves'),
      event_interests: await byUser('eventInterests'),
    },
    'support.json': {
      problem_reports: reports.map(clean),
      replies: replies.map(clean),
      privacy_requests: (await tx.repo(C.privacyRequests).all({ user_id: userId })).map((r) =>
        clean({ ...r, history: residentHistory(r) }),
      ),
    },
    'files.json': files.map(clean),
  };
}
export async function buildExport(deps: Deps, id: string) {
  const { store, clock, ids, notifier } = deps;
  const r = await store.repo(C.privacyRequests).get(id);
  if (!r || r.type !== 'access' || r.status !== 'Released' || r.export_file_id) return;
  const now = clock.now();
  const data = await store.run((tx) => collectResidentData(tx, r.user_id, r.account_id, now));
  const readme = [
    `Milagros, Masbate: copy of your data (${r.ref})`,
    `Prepared ${formatDateTime(now)} (Manila time, UTC+8) under the Data Privacy Act of 2012 (RA 10173).`,
    'Each .json file holds one part of your records. Encrypted ID numbers, passwords and internal keys are not included;',
    'uploaded pictures and documents are listed in files.json and can be opened in the app.',
  ].join('\n');
  const bytes = zip(
    [{ name: 'README.txt', data: readme }, ...Object.entries(data).map(([name, v]) => ({ name, data: JSON.stringify(v, null, 2) }))],
    now,
  );
  const fileId = ids.uuid();
  const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}.zip`;
  // The zip is stored before the unit of work that records it (never storage I/O inside one); if another run recorded
  // its copy first, this one is removed again.
  const recorded = await storeThenRecord(deps, key, bytes, async (tx) => {
    const fresh = (await tx.repo(C.privacyRequests).get(id))!;
    if (fresh.export_file_id) return false;
    await tx.repo(C.files).insert({
      id: fileId,
      owner_user_id: r.user_id,
      subject_user_id: r.user_id,
      barangay: r.barangay,
      barangay_id: null,
      purpose: 'privacy_export',
      key,
      mime: 'application/zip',
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      width: null,
      height: null,
      original_name: exportFileName('data-copy', 'zip', { date: now }),
      scan_status: 'skipped',
      attached_to: { entity: 'privacy_request', entity_id: r.id },
      retention_until: new Date(now.getTime() + PRIVACY_DUE_DAYS * DAY).toISOString(),
      deleted_at: null,
    });
    await tx.repo(C.privacyRequests).update(r.id, { export_file_id: fileId });
    await notifier.notify(tx, {
      user_id: r.user_id,
      category: 'account',
      kind: 'privacy.export_ready',
      level: 'success',
      title: 'Your data copy is ready',
      body: `${r.ref}: download it from the app within ${PRIVACY_DUE_DAYS} days.`,
      deep_link: `milagros://privacy/${r.id}`,
      data: { privacy_request_id: r.id, file_id: fileId },
      dedupe_key: `privacy:${r.id}:export`,
    });
    return true;
  });
  if (!recorded) await discardUnrecorded(deps, key);
}

// ---------------------------------------------------------------- erasure (delete), retention-aware
type Decision = { erase: true } | { erase: false; reason: string };
export function retentionDecision(rule: RetentionRule | undefined, createdAt: string, now: Date): Decision {
  if (!rule || rule.status !== 'Set')
    return { erase: false, reason: 'Retention period not set yet: nothing is deleted until the LGU sets it' };
  if (rule.action === 'keep' || rule.keep_days === null)
    return { erase: false, reason: `Kept by the retention rule${rule.basis ? ` (${rule.basis})` : ''}` };
  const until = new Date(new Date(createdAt).getTime() + rule.keep_days * DAY);
  if (now.getTime() < until.getTime()) return { erase: false, reason: `Kept until ${formatDate(until)} under the retention rule` };
  if (rule.action === 'archive') return { erase: false, reason: 'Archived under the retention rule (not deleted)' };
  return { erase: true };
}

/** Records kept after a deletion that the retention settings do not list, in words staff read on the request (desk-X04). */
const KEPT_LABELS: Record<string, string> = {
  ...RETENTION_RECORDS,
  advisory_accountability: 'Advisories sent to the resident',
  evacuation_accountability: 'Evacuation records',
  relief_accountability: 'Relief requests',
};
/**
 * Closes the account and erases what the resident gave by consent (devices, inbox, preferences, community activity,
 * wallet, signature, master file). Records under a retention rule (requests, payments, verification, incident
 * reports, the profile they hang on) are erased only when their period has passed and the rule says delete;
 * otherwise they are kept and the reason is recorded. The audit log is never erased by a privacy request.
 */
export async function eraseResident(deps: Deps, id: string) {
  const { store, clock } = deps;
  const rules = await retentionRules(store);
  await store.run(async (tx) => {
    const r = await tx.repo(C.privacyRequests).get(id);
    if (!r || r.type !== 'delete' || r.status !== 'Released' || r.erasure) return;
    const now = clock.now();
    const erased: Record<string, number> = {};
    const kept = new Map<string, { record: string; label: string; count: number; reason: string }>();
    const fileIds = new Set<string>();
    const bump = (k: string, n = 1) => {
      if (n) erased[k] = (erased[k] ?? 0) + n;
    };
    const keep = (record: string, reason: string, n = 1) => {
      const k = `${record}|${reason}`;
      const cur = kept.get(k) ?? { record, label: KEPT_LABELS[record] ?? record, count: 0, reason };
      cur.count += n;
      kept.set(k, cur);
    };
    const wipe = async (coll: typeof C.devices, rows: Array<{ id: string }>, name: string, files: string[] = []) => {
      for (const row of rows) {
        for (const f of files) {
          const v = (row as unknown as Record<string, unknown>)[f];
          if (typeof v === 'string') fileIds.add(v);
        }
        await tx.repo(coll).delete(row.id);
      }
      bump(name, rows.length);
    };
    const u = r.user_id;
    const a = r.account_id;
    // Consent-based data: always erased.
    await wipe(C.devices, await tx.repo(C.devices).all({ user_id: u }), 'devices');
    await wipe(
      C.notificationPreferences as never,
      await tx.repo(C.notificationPreferences).all({ user_id: u }),
      'notification_preferences',
    );
    await wipe(C.notifications as never, await tx.repo(C.notifications).all({ user_id: u }), 'notifications');
    await wipe(C.postLikes as never, await tx.repo(C.postLikes).all({ user_id: u }), 'post_likes');
    await wipe(C.postSaves as never, await tx.repo(C.postSaves).all({ user_id: u }), 'post_saves');
    await wipe(C.postViewers as never, await tx.repo(C.postViewers).all({ user_id: u }), 'post_viewers');
    await wipe(C.eventInterests as never, await tx.repo(C.eventInterests).all({ user_id: u }), 'event_interests');
    await wipe(C.postComments as never, await tx.repo(C.postComments).all({ user_id: u }), 'post_comments');
    await wipe(C.walletIds as never, await tx.repo(C.walletIds).all({ account_id: a }), 'wallet_ids', ['front_file_id', 'back_file_id']);
    await wipe(C.signatures as never, await tx.repo(C.signatures).all({ account_id: a }), 'signatures', ['file_id']);
    await wipe(C.masterFile as never, await tx.repo(C.masterFile).all({ account_id: a }), 'master_file_documents', ['file_id']);
    await wipe(C.emergencyContacts as never, await tx.repo(C.emergencyContacts).all({ account_id: a }), 'emergency_contacts');
    // Dashboards (Q-53): when the resident first opened their Digital ID; a usage record about them, erased with the account.
    await wipe(C.residentIdClaims as never, await tx.repo(C.residentIdClaims).all({ account_id: a }), 'resident_id_claims');
    // Records under retention rules.
    const groups: Array<[string, typeof C.devices, Array<{ id: string; created_at: string }>, string[]]> = [
      [
        'verification_documents',
        C.verificationSubmissions as never,
        await tx.repo(C.verificationSubmissions).all({ account_id: a }),
        ['id_scan_file_id', 'selfie_file_id'],
      ],
      [
        'document_requests',
        C.requests as never,
        (await tx.repo(C.requests).all({ applicant_user_id: u })).filter((x) => x.kind === 'dokyu'),
        [],
      ],
      [
        'assistance_applications',
        C.requests as never,
        (await tx.repo(C.requests).all({ applicant_user_id: u })).filter((x) => x.kind === 'tulong'),
        [],
      ],
      ['payments', C.payments as never, await tx.repo(C.payments).all({ account_id: a }), []],
      ['incident_reports', C.incidents as never, await tx.repo(C.incidents).all({ user_id: u }), ['photo_file_id']],
    ];
    let anyKept = false;
    const advisoryRecords =
      (await tx.repo(C.alertMemberships).count({ user_id: u })) +
      (await tx.repo(C.alertDeliveries).count({ user_id: u })) +
      (await tx.repo(C.alertRecipients).count({ user_id: u }));
    if (advisoryRecords) {
      keep('advisory_accountability', 'Shows who was warned and when. Kept: the LGU has no deletion rule for it yet', advisoryRecords);
      anyKept = true;
    }
    const evacuationRecords =
      (await tx.repo(C.evacuationFamilies).count({ owner_user_id: u })) +
      (await tx.repo(C.evacuationRequests).count({ owner_user_id: u })) +
      (await tx.repo(C.evacuationMembers).count({ identity_key: `account:${a}` }));
    if (evacuationRecords) {
      keep(
        'evacuation_accountability',
        'Shows who stayed at a center and what help they got. Kept: the LGU has no deletion rule for it yet',
        evacuationRecords,
      );
      anyKept = true;
    }
    const reliefRecords = await tx.repo(C.reliefRequests).count({ owner_user_id: u });
    if (reliefRecords) {
      keep(
        'relief_accountability',
        'Shows what relief the family asked for and got. Kept: the LGU has no deletion rule for it yet',
        reliefRecords,
      );
      anyKept = true;
    }
    for (const [record, coll, rows, files] of groups) {
      const del: typeof rows = [];
      for (const row of rows) {
        if (record === 'incident_reports' && (row as { command_managed?: boolean }).command_managed) {
          keep(record, 'Part of the emergency response record. Kept: the LGU has no deletion rule for it yet');
          anyKept = true;
          continue;
        }
        const d = retentionDecision(rules[record], row.created_at, now);
        if (d.erase) del.push(row);
        else {
          keep(record, d.reason);
          anyKept = true;
        }
      }
      // BE-10: a request's chat goes with it (chat messages follow the request's retention).
      if (record === 'document_requests' || record === 'assistance_applications')
        for (const row of del) bump('request_chat_messages', await deleteRequestChat(tx, row.id, now.toISOString()));
      await wipe(coll, del, record, files);
    }
    // desk-X05 (25 Dec 2026): a verification still waiting is closed with the account; nobody can review it any more.
    for (const s of await tx.repo(C.verificationSubmissions).all({ account_id: a }))
      if (isOpen(s))
        await tx.repo(C.verificationSubmissions).update(s.id, {
          status: 'Rejected',
          rejection: { reason: 'The account was closed at the resident’s request.', fixes: '' },
          decided_at: now.toISOString(),
          decided_by_user_id: r.handled_by_user_id,
          decided_by_name: r.handled_by,
        });
    // The profile stays while anything else is kept (those records name the resident).
    const account = (await tx.repo(C.residentAccounts).get(a))!;
    const pd = retentionDecision(rules['resident_profiles'], account.created_at, now);
    let anonymised = false;
    if (anyKept) keep('resident_profiles', 'Needed while the records above are kept');
    else if (!pd.erase) keep('resident_profiles', pd.reason);
    else {
      await tx.repo(C.residentAccounts).update(a, {
        first_name: 'Deleted',
        middle_name: null,
        last_name: 'Resident',
        suffix: null,
        birthdate: null,
        sex: null,
        email: null,
        mobile: null,
        mobile_source: null,
        mobile_verified_at: null,
        purok: null,
        address: null,
        civil_status: null,
        occupation: null,
      });
      await wipe(C.individuals as never, await tx.repo(C.individuals).all({ account_id: a }), 'individuals');
      const user = await tx.repo(C.users).get(u);
      if (user) {
        await tx.repo(C.users).update(u, { email: null, mobile: null, display_name: 'Deleted resident' });
        const ident = await tx.repo(C.mockIdentities).get(user.auth_uid);
        if (ident) await tx.repo(C.mockIdentities).update(ident.id, { email: null, mobile: null, password_hash: null });
      }
      anonymised = true;
      bump('resident_profiles');
    }
    keep('audit_log', 'Accountability record: never erased by a privacy request', 0);
    // Files of erased records are soft-deleted (the cleanup job removes the bytes).
    for (const fid of fileIds) {
      const f = await tx.repo(C.files).get(fid);
      if (f && !f.deleted_at) await tx.repo(C.files).update(fid, { deleted_at: now.toISOString() });
    }
    bump('files', fileIds.size);
    // Sign-in is closed in every case.
    const user = await tx.repo(C.users).get(u);
    if (user) await revokeAllSessions(tx, user, { disabled_at: now.toISOString() });
    await tx.repo(C.residentAccounts).update(a, {
      blocked: true,
      ...(['Pending Review', 'Resubmitted'].includes(account.status) ? { status: 'Rejected' } : {}),
    });
    const erasure: PrivacyErasure = { erased, kept: [...kept.values()], profile_anonymised: anonymised };
    await tx.repo(C.privacyRequests).update(r.id, { erasure });
  });
}
