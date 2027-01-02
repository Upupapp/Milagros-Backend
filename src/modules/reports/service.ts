import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  C,
  type BarangayUpdateRow,
  type CommandCaseRow,
  type DuplicateCandidateRow,
  type ExportDataset,
  type IncidentRow,
  type PaymentRow,
  type PrivacyRequestRow,
  type ProblemReportRow,
  type RequestRow,
  type ResidentAccountRow,
  type StaffExportRow,
  type VerificationStatus,
  type VerificationSubmissionRow,
} from '../../data/collections.ts';
import type { FindQuery, Row } from '../../ports/repository.ts';
import type { Deps } from '../../container.ts';
import { AppError } from '../../lib/errors.ts';
import { can, canOpenSub, canOpenTab, inScope, tabByKey, visibleBarangays, visibleItems, type Person } from '../access/engine.ts';
import { subSlug, TABS } from '../access/portal/nav.ts';
import { assertCan, assertSub, requireStaff, scopeIn } from '../access/service.ts';
import { SUB_DISPLAY, tabLabel } from '../access/section-permissions.ts';
import { appendAudit } from '../audit/audit.ts';
import { storeThenRecord } from '../files/service.ts';
import { notifyStaff } from '../staff-notices/service.ts';
import { visibleAdvisories } from '../alerts/access.ts';
import { wroteIt } from '../alerts/service.ts';
import { SUB as BARANGAY_UPDATES, canDecideKind } from '../barangay-updates/access.ts';
import { viewableFilters } from '../command/access.ts';
import { commandCounts, commandWorkItems } from '../command/work.ts';
import { INCIDENT_TYPES } from '../sakuna/service.ts';
import { DAY_MS, manilaDate, manilaDays, manilaMonth } from '../../lib/time.ts';
import { fullName, sortedName } from '../../lib/format-name.ts';
import { OPEN_REQUEST_STATUSES, isOpenRequest } from '../requests/dto.ts';
import { isCashier } from '../payments/cashier.ts';
import { refundDue, withReceipt } from '../payments/rows.ts';
import { ownRejection } from '../requests/appeals.ts';
import { nextSteps } from '../requests/portal/workflow.ts';
import { wrongLevel } from '../requests/staff.ts';
import { didYouMean, highlight, index, search, type Entry } from './search-text.ts';
import { sinceOf } from '../overview/service-analytics.ts';
import { dashboardExtras } from '../overview/dashboard.ts';
import { testData } from '../overview/envelope.ts';
import { cellDateTime } from '../../lib/format-date.ts';
import { formatCount, formatPeso, pesoCell } from '../../lib/format-money.ts';
import { optionLabel } from '../../lib/display-words.ts';
import { READY_FOR_PICKUP, residentStatusLabel } from '../../lib/status-labels.ts';
import { exportFileName } from '../../lib/file-names.ts';

const TAB = 'dashboard';
const PENDING_VERIFICATION: VerificationStatus[] = ['Pending Review', 'Resubmitted'];
const kinds = ['dokyu', 'tulong'] as const;
const ADVISORIES = 'Advisories & alerts';

const canQueue = (p: Person, kind: 'dokyu' | 'tulong') => canOpenSub(p, kind, subSlug(kind === 'dokyu' ? 'Request queue' : 'Applications'));
const total = (counts: Record<string, number>) => Object.values(counts).reduce((s, n) => s + n, 0);

/** Request columns the dashboard, queue and search read (a projection, so big queues are not deep-copied). */
const REQUEST_FIELDS = [
  'id',
  'kind',
  'item',
  'status',
  'handled_by',
  'claimed_by_user_id',
  'barangay',
  'reference_no',
  'type_name',
  'applicant_name',
  'updated_at',
  'submitted_at',
  'status_history',
  'appeal',
] as const;
type RequestView = Pick<RequestRow, (typeof REQUEST_FIELDS)[number]>;
/** The next step this person may take on a request. An open appeal waits for an approver other than whoever rejected it, or a Super Admin (requests/appeals.ts). */
const myStep = (p: Person, userId: string, r: RequestView): { action: string } | undefined =>
  r.appeal?.state === 'open'
    ? can(p, r.kind, r.item, 'Approve') && !ownRejection(p, r.appeal, userId)
      ? { action: 'Approve' }
      : undefined
    : nextSteps(r.kind, r.status).find((s) => can(p, r.kind, r.item, s.action));

/** A flagged request waits for the resident's correction; with an open appeal it waits for an approver (dash-16, 25 Dec 2026). */
const waitsForResident = (r: RequestView) => r.status === 'Under Review' && r.appeal?.state !== 'open';

/** Requests of one kind the person may open (scope and items pushed down to the repository, then the View check). */
async function requestsFor(
  store: Deps['store'],
  p: Person,
  kind: 'dokyu' | 'tulong',
  q: FindQuery<RequestRow> = {},
): Promise<RequestView[]> {
  const rows = await store
    .repo(C.requests)
    .project(
      { ...q, where: { ...q.where, kind }, in: { ...q.in, ...scopeIn<RequestRow>(p, kind, { barangay: 'barangay', item: 'item' }) } },
      REQUEST_FIELDS,
    );
  return rows.filter((r) => can(p, kind, r.item, 'View'));
}
const openRequests = (store: Deps['store'], p: Person, kind: 'dokyu' | 'tulong') =>
  requestsFor(store, p, kind, { in: { status: OPEN_REQUEST_STATUSES } });

// ================================================================ dashboard (Overview)
/**
 * Scoped counts for the tabs the person can open, computed from the backend's data. The portal may keep its
 * illustrative figures (3 Oct ruling, open decision 6); `figures: "live"` says these are real counts of local data.
 * Every card is an indexed count or a read of a bounded set (open records, today, this month), never a full scan.
 */
export async function dashboard(req: FastifyRequest) {
  const { person, user } = await requireStaff(req);
  assertSub(person, TAB, 'Overview');
  const { store, clock } = req.server.deps;
  const now = clock.now();
  const today = manilaDate(now);
  const cards: Array<{
    tab: string;
    key: string;
    label: string;
    value: number;
    oldest_waiting_days: number | null;
    oldest_waiting_hours: number | null;
  }> = [];
  const card = (
    tab: string,
    key: string,
    label: string,
    value: number,
    oldest: { days_waiting: number; hours_waiting: number } | null = null,
  ) =>
    cards.push({
      tab,
      key,
      label,
      value,
      oldest_waiting_days: oldest?.days_waiting ?? null,
      oldest_waiting_hours: oldest?.hours_waiting ?? null,
    });
  // Dashboards DB-40 / Q-47: oldest waiting, Mark to Release, overdue and the urgent-task candidates, from the same sources.
  const extra = await dashboardExtras(store, person, now);
  if (canOpenTab(person, 'residents')) {
    const scope = scopeIn<ResidentAccountRow>(person, 'residents');
    const byStatus = await store.repo(C.residentAccounts).countBy('status', { in: scope });
    const pending = await store
      .repo(C.verificationSubmissions)
      .countBy('status', { in: { status: PENDING_VERIFICATION, ...scopeIn<VerificationSubmissionRow>(person, 'residents') } });
    // A closed or blocked account can no longer be reviewed, so it is not waiting (desk-X05, 25 Dec 2026).
    const blocked = await store.repo(C.residentAccounts).project({ where: { blocked: true }, in: scope }, ['id']);
    const stuck = blocked.length
      ? await store
          .repo(C.verificationSubmissions)
          .countBy('status', { in: { status: PENDING_VERIFICATION, account_id: blocked.map((a) => a.id) } })
      : {};
    const dups = await store.repo(C.duplicateCandidates).count({ status: 'open' });
    card('residents', 'registered', 'Registered residents', total(byStatus));
    card('residents', 'verified', 'Verified', byStatus['Approved'] ?? 0);
    card('residents', 'pending_verification', 'Waiting for verification', total(pending) - total(stuck), extra.verification.oldest_waiting);
    card(
      'residents',
      'open_duplicates',
      'Possible duplicates',
      visibleBarangays(person, tabByKey('residents')) === null
        ? dups
        : (
            await store
              .repo(C.duplicateCandidates)
              .find({ where: { status: 'open' }, in: scopeIn<DuplicateCandidateRow>(person, 'residents') })
          ).length,
    );
  }
  for (const kind of kinds) {
    if (!canOpenTab(person, kind)) continue;
    const open = await openRequests(store, person, kind);
    card(kind, 'open', kind === 'dokyu' ? 'Open requests' : 'Open applications', open.length, extra.requests[kind]?.oldest_open);
    const marked = extra.requests[kind]?.mark_to_release;
    if (marked !== null && marked !== undefined)
      card(
        kind,
        'mark_to_release',
        kind === 'dokyu' ? READY_FOR_PICKUP : 'Waiting for payout',
        marked,
        extra.requests[kind]?.oldest_mark_to_release,
      );
    card(
      kind,
      'needs_attention',
      'Waiting on staff',
      open.filter((r) => !waitsForResident(r) && myStep(person, user.id, r) && !wrongLevel(person, r)).length,
    );
    card(
      kind,
      'submitted_today',
      'Filed today',
      (await requestsFor(store, person, kind, { range: { field: 'submitted_at', ...manilaDays(today, today) } })).length,
    );
    card(
      kind,
      'released_this_month',
      kind === 'dokyu' ? 'Released this month' : 'Completed this month',
      (
        await requestsFor(store, person, kind, {
          in: { status: ['Released', 'Completed'] },
          range: { field: 'updated_at', ...manilaMonth(today.slice(0, 7)) },
        })
      ).length,
    );
  }
  if (canOpenTab(person, 'sakuna')) {
    const inc = await store
      .repo(C.incidents)
      .countBy('status', { in: { ...scopeIn<IncidentRow>(person, 'sakuna'), command_managed: [false, undefined] } });
    // App-submitted reports are command cases (Command & response), counted only for people who may view them.
    const command = await commandCounts(person, store);
    // dash-15 (25 Dec 2026): someone who can't view those has no true count of incidents, so "0 open" is left out.
    if (command || total(inc)) {
      card('sakuna', 'new_incidents', 'New incident reports', inc['New'] ?? 0);
      card('sakuna', 'open_incidents', 'Open incident reports', total(inc) - (inc['Closed'] ?? 0));
    }
    if (command) {
      card('sakuna', 'command_received', 'New command reports', command.received);
      card('sakuna', 'command_active', 'Active command incidents', command.active);
    }
  }
  if (canOpenTab(person, 'payments')) {
    const scope = scopeIn<PaymentRow>(person, 'payments');
    card(
      'payments',
      'pending',
      'Pending payments',
      (await store.repo(C.payments).countBy('status', { where: { status: 'pending' }, in: scope }))['pending'] ?? 0,
    );
    const paidToday = await store
      .repo(C.payments)
      .find({ where: { status: 'paid' }, in: scope, range: { field: 'paid_at', ...manilaDays(today, today) } });
    card(
      'payments',
      'paid_today_centavos',
      'Collected today (centavos)',
      paidToday.reduce((s, p) => s + p.amount_centavos, 0),
    );
  }
  if (canOpenTab(person, 'support')) {
    const reports = await store.repo(C.problemReports).countBy('status', { in: scopeIn<ProblemReportRow>(person, 'support') });
    card('support', 'open_problem_reports', 'Open problem reports', total(reports) - (reports['Closed'] ?? 0));
    card(
      'support',
      'open_privacy_requests',
      'Open privacy requests',
      total(
        await store
          .repo(C.privacyRequests)
          .countBy('status', { where: { completed_at: null }, in: scopeIn<PrivacyRequestRow>(person, 'support') }),
      ),
    );
  }
  return {
    generated_at: now.toISOString(),
    figures: 'live' as const,
    note: 'Counts of the records you can open, in your barangays. Computed from local data; the portal may still show illustrative figures until that is decided.',
    scope: visibleBarangays(person, tabByKey(TAB)),
    cards,
    incidents: extra.incidents,
    requests: extra.requests,
    verification: extra.verification,
    urgent: extra.urgent,
    ...testData(req, canOpenTab(person, 'payments') ? ['MOCK_PAYMENTS'] : []),
  };
}

// ================================================================ My work queue
interface WorkItem {
  kind: string;
  id: string;
  ref: string;
  title: string;
  who: string | null;
  barangay: string | null;
  status: string;
  since: string;
  action: string;
  link: string;
  /** 'resident': listed so staff can follow it, but the resident acts next (a flagged request). Everything else is staff's. */
  waiting_for?: 'resident';
}
const UPDATE_TITLE: Record<BarangayUpdateRow['kind'], string> = {
  born: 'Birth to approve',
  died: 'Death to approve',
  moved_in: 'Move into the barangay to approve',
  moved_out: 'Move out of the barangay to approve',
};
/** Records waiting on an action this person holds, oldest first (or newest). Reads only open records (indexed by status). */
export async function workQueue(req: FastifyRequest, q: { limit?: number | undefined; sort?: 'oldest' | 'newest' | undefined }) {
  const { person, user } = await requireStaff(req);
  assertSub(person, TAB, 'My work queue');
  const { store, clock } = req.server.deps;
  const items: WorkItem[] = [];
  if (canOpenSub(person, 'residents', subSlug('Verification queue')) && can(person, 'residents', 'Verification queue', 'Verify')) {
    for (const s of await store
      .repo(C.verificationSubmissions)
      .find({ in: { status: PENDING_VERIFICATION, ...scopeIn<VerificationSubmissionRow>(person, 'residents') } })) {
      const a = await store.repo(C.residentAccounts).get(s.account_id);
      if (a?.blocked) continue; // closed or blocked: nobody can review it (desk-X05)
      items.push({
        kind: 'verification',
        id: s.id,
        ref: a?.resident_no ?? s.id,
        title: 'Verify a resident',
        who: a ? fullName(a) : null,
        barangay: s.barangay,
        status: s.status,
        since: s.created_at,
        action: 'Verify',
        link: `/residents/verification-queue?open=${s.id}`,
      });
    }
  }
  if (canOpenSub(person, 'residents', subSlug('Duplicate accounts')) && can(person, 'residents', 'Duplicate accounts', 'Verify')) {
    for (const d of await store
      .repo(C.duplicateCandidates)
      .find({ where: { status: 'open' }, in: scopeIn<DuplicateCandidateRow>(person, 'residents') })) {
      items.push({
        kind: 'duplicate',
        id: d.id,
        ref: d.ref,
        title: 'Settle a possible duplicate',
        who: null,
        barangay: d.barangay,
        status: 'Open',
        since: d.created_at,
        action: 'Verify',
        link: `/residents/duplicate-accounts?open=${d.ref}`,
      });
    }
  }
  // dash-04 (25 Dec 2026): births, deaths and moves the barangays sent, for whoever decides that kind and did not send it.
  if (canOpenSub(person, 'residents', subSlug(BARANGAY_UPDATES)) && can(person, 'residents', BARANGAY_UPDATES, 'View')) {
    for (const u of await store
      .repo(C.barangayUpdates)
      .find({ where: { status: 'Pending Review' }, in: scopeIn<BarangayUpdateRow>(person, 'residents') })) {
      if (u.actor_user_id === user.id || !canDecideKind(person, u.kind)) continue;
      items.push({
        kind: 'barangay_update',
        id: u.id,
        ref: '',
        title: UPDATE_TITLE[u.kind],
        who: u.person?.name ?? u.child?.full_name ?? u.arrival?.head_name ?? null,
        barangay: u.barangay,
        status: u.status,
        since: u.created_at,
        action: 'Approve',
        link: `/residents/barangay-updates/${u.id}`,
      });
    }
  }
  for (const kind of kinds) {
    if (!canQueue(person, kind)) continue;
    for (const r of await openRequests(store, person, kind)) {
      if (wrongLevel(person, r)) continue;
      const step = myStep(person, user.id, r);
      if (!step) continue;
      // Someone else's request stays theirs to work, except the decision: an approver sees it waiting to be approved even
      // when the staff member who verified it holds it (Start verification claims it, E2E 24 Dec 2026).
      if (r.claimed_by_user_id && r.claimed_by_user_id !== user.id && step.action !== 'Approve') continue;
      items.push({
        kind,
        id: r.id,
        ref: r.reference_no,
        title: r.type_name,
        who: r.applicant_name,
        barangay: r.barangay,
        status: r.status,
        // When this step started: setting a fee or ticking a paper does not restart the wait (D16, 25 Dec 2026).
        since: sinceOf(r),
        action: r.appeal?.state === 'open' ? 'Decide the appeal' : step.action,
        link: `/${kind}/${subSlug(kind === 'dokyu' ? 'Request queue' : 'Applications')}?open=${r.reference_no}`,
        ...(waitsForResident(r) ? { waiting_for: 'resident' as const } : {}),
      });
    }
  }
  // E2E 24 Dec 2026 (process gap): a fee waiting at the counter is the cashier's work. The same people Mark paid allows
  // (payments/cashier.ts): the Treasurer's offices and the Super Admin, a Barangay Treasurer only for barangay fees, within
  // the person's Payments scope, and only while the request is open. It opens the payment in Payments › Transactions.
  if (isCashier(person) && canOpenSub(person, 'payments', subSlug('Transactions'))) {
    const paid = await store.repo(C.payments).find({ in: { status: ['paid'], ...scopeIn<PaymentRow>(person, 'payments') } });
    const paidOf = new Map<string, PaymentRow[]>();
    for (const p of paid) paidOf.set(p.request_id, [...(paidOf.get(p.request_id) ?? []), p]);
    for (const p of await store
      .repo(C.payments)
      .find({ in: { status: ['pending'], provider: ['counter'], ...scopeIn<PaymentRow>(person, 'payments') } })) {
      const r = await store.repo(C.requests).get(p.request_id);
      if (!r || !isOpenRequest(r) || wrongLevel(person, r) || withReceipt(r, paidOf.get(r.id) ?? []).receipt) continue;
      items.push({
        kind: 'payment',
        id: p.id,
        ref: p.ref,
        title: `${r.type_name}: pay at the counter`,
        who: r.applicant_name,
        barangay: p.barangay,
        status: 'Pending',
        since: p.created_at,
        action: 'Mark paid',
        link: `/payments/transactions?open=${p.ref}`,
      });
    }
    // E2E 25 Dec 2026: so is money owed back (the request closed after it was paid, or it was paid twice).
    const ids = [...new Set(paid.map((p) => p.request_id))];
    const of = new Map((ids.length ? await store.repo(C.requests).find({ in: { id: ids } }) : []).map((r) => [r.id, r]));
    for (const p of paid) {
      const r = of.get(p.request_id);
      if (!r || !refundDue(p, r) || wrongLevel(person, r)) continue;
      items.push({
        kind: 'payment',
        id: p.id,
        ref: p.ref,
        title: `${r.type_name}: refund ${formatPeso(p.amount_centavos - p.refunded_centavos)}`,
        who: r.applicant_name,
        barangay: p.barangay,
        status: 'Paid',
        since: r.closed_at ?? p.paid_at ?? p.created_at,
        action: 'Refund',
        link: `/payments/transactions?open=${p.ref}`,
      });
    }
  }
  if (
    canOpenSub(person, 'sakuna', subSlug('Incident reports')) &&
    (person.superAdmin || can(person, 'sakuna', 'Incident reports', 'Respond'))
  ) {
    for (const i of await store
      .repo(C.incidents)
      .find({ in: { status: ['New', 'Acknowledged'], ...scopeIn<IncidentRow>(person, 'sakuna'), command_managed: [false, undefined] } })) {
      items.push({
        kind: 'incident',
        id: i.id,
        ref: i.ref,
        title: i.title,
        who: i.reporter_name,
        barangay: i.barangay,
        status: i.status,
        since: i.updated_at,
        action: 'Respond',
        link: `/sakuna/incident-reports?open=${i.ref}`,
      });
    }
  }
  items.push(...(await commandWorkItems(person, store)));
  // dash-05 (25 Dec 2026): reviewed advisories waiting for approval, for an approver of their office who did not write them.
  if (
    canOpenSub(person, 'sakuna', subSlug(ADVISORIES)) &&
    can(person, 'sakuna', ADVISORIES, 'View') &&
    can(person, 'sakuna', ADVISORIES, 'Approve advisory')
  ) {
    const at = clock.now().toISOString();
    for (const a of await visibleAdvisories(req, store, { state: 'In_review' })) {
      // Approving is refused outside the advisory's own time, and to whoever wrote it.
      if (!a.review || a.content.issued_at > at || a.content.expires_at <= at) continue;
      if (await wroteIt(store, a, { person, user })) continue;
      items.push({
        kind: 'advisory_approval',
        id: a.id,
        ref: '',
        title: `Advisory to approve: ${a.content.title}`,
        who: null,
        // The queue's card shows this field as the place; an advisory for everyone says so (Fix 2, 25 Dec 2026).
        barangay: a.content.audience === 'municipality_public' ? 'Whole LGU' : null,
        status: 'In review',
        since: a.review.recorded_at,
        action: 'Approve',
        link: `/sakuna/advisories-and-alerts/review/${a.id}`,
      });
    }
  }
  if (canOpenSub(person, 'support', subSlug('Problem reports')) && can(person, 'support', 'Problem reports', 'Reply')) {
    for (const r of await store
      .repo(C.problemReports)
      .find({ where: { status: 'New' }, in: scopeIn<ProblemReportRow>(person, 'support') })) {
      items.push({
        kind: 'problem_report',
        id: r.id,
        ref: r.ref,
        title: r.screen ? `${r.category} · ${r.screen}` : r.category,
        who: r.name,
        barangay: r.barangay,
        status: r.status,
        // A report the resident wrote back on waits from that message (SUP-09).
        since: r.reopened_at ?? r.created_at,
        action: 'Reply',
        link: `/support/problem-reports?open=${r.ref}`,
      });
    }
  }
  if (canOpenSub(person, 'support', subSlug('Privacy requests'))) {
    for (const r of await store
      .repo(C.privacyRequests)
      .find({ where: { completed_at: null }, in: scopeIn<PrivacyRequestRow>(person, 'support') })) {
      const action = r.status === 'Pending Review' ? 'Reply' : 'Close';
      if (!can(person, 'support', 'Privacy requests', action)) continue;
      items.push({
        kind: 'privacy_request',
        id: r.id,
        ref: r.ref,
        title: r.type === 'access' ? 'Copy of my data' : r.type === 'correct' ? 'Correct my data' : 'Delete my account and data',
        who: r.name,
        barangay: r.barangay,
        status: r.status,
        since: r.history.at(-1)?.at ?? r.created_at,
        action,
        link: `/support/privacy-requests?open=${r.ref}`,
      });
    }
  }
  items.sort((a, b) => a.since.localeCompare(b.since) || a.ref.localeCompare(b.ref));
  if (q.sort === 'newest') items.reverse();
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  const page = items.slice(0, q.limit ?? 100).map((i) => ({ ...i, waiting_for: i.waiting_for ?? ('staff' as const) }));
  return { total: items.length, counts, items: page };
}

// ================================================================ search (openable records only)
/** Builds the search index from what this person may open: pages, residents, requests, payments, incidents, services and posts. */
async function entriesFor(deps: Deps, p: Person): Promise<Entry[]> {
  const { store } = deps;
  const out: Entry[] = [];
  for (const t of TABS) {
    if (!canOpenTab(p, t.key)) continue;
    for (const sub of t.subs)
      if (canOpenSub(p, t.key, sub.slug))
        out.push({
          type: 'page',
          // Standards batch 3: the names staff see (display labels); the stored label still finds the page.
          title: SUB_DISPLAY[sub.slug] ?? sub.label,
          subtitle: `${t.cluster} › ${tabLabel(t.key)}`,
          text: tabLabel(t.key) === t.label ? t.label : `${tabLabel(t.key)} ${t.label}`,
          icon: t.icon,
          link: [`/${t.key}/${sub.slug}`],
        });
  }
  if (canOpenSub(p, 'residents', subSlug('Resident registry'))) {
    for (const a of await store
      .repo(C.residentAccounts)
      .project({ in: scopeIn<ResidentAccountRow>(p, 'residents') }, [
        'resident_no',
        'barangay',
        'status',
        'first_name',
        'middle_name',
        'last_name',
        'suffix',
      ])) {
      out.push({
        type: 'record',
        title: fullName(a),
        subtitle: 'Residents › Resident registry',
        text: `${a.resident_no} ${a.barangay} ${a.status}`,
        icon: 'users',
        link: ['/residents/resident-registry'],
        params: { open: a.resident_no },
      });
    }
  }
  for (const kind of kinds) {
    if (!canQueue(p, kind)) continue;
    const sub = kind === 'dokyu' ? 'Request queue' : 'Applications';
    for (const r of await requestsFor(store, p, kind)) {
      out.push({
        type: 'record',
        title: r.type_name,
        subtitle: `${kind === 'dokyu' ? 'Dokyu' : 'Tulong'} › ${sub}`,
        text: `${r.reference_no} ${r.applicant_name} ${r.barangay} ${r.status}`,
        icon: kind === 'dokyu' ? 'doc' : 'heart',
        link: [`/${kind}/${subSlug(sub)}`],
        params: { open: r.reference_no },
      });
    }
  }
  // dash-07 (25 Dec 2026): a payment by its number, its Official Receipt number or its request's number.
  if (canOpenSub(p, 'payments', subSlug('Transactions'))) {
    for (const pay of await store
      .repo(C.payments)
      .project({ in: scopeIn<PaymentRow>(p, 'payments') }, ['ref', 'or_number', 'request_ref', 'barangay', 'item'])) {
      out.push({
        type: 'record',
        title: `Payment ${pay.ref}`,
        subtitle: 'Payments › Transactions',
        text: `${pay.or_number ?? ''} ${pay.request_ref} ${pay.item} ${pay.barangay}`,
        icon: 'card',
        link: ['/payments/transactions'],
        params: { open: pay.ref },
      });
    }
  }
  // dash-07: an incident by its number, title or type. The link is the incident's own page, so there is nothing to `open`.
  const addIncident = (page: string, link: string, i: { ref: string; title: string; type: string; barangay: string }) =>
    out.push({
      type: 'record',
      title: i.title,
      subtitle: `${tabLabel('sakuna')} › ${page} · ${i.ref}`,
      text: `${i.type} ${INCIDENT_TYPES[i.type] ?? ''} ${i.barangay}`,
      icon: 'alert',
      link: [link],
    });
  const cases = await viewableFilters(p, store);
  if (cases)
    for (const c of await store
      .repo(C.commandCases)
      .project({ in: cases as FindQuery<CommandCaseRow>['in'] }, ['id', 'ref', 'assessment', 'barangay']))
      addIncident('Command & response', `/sakuna/command-and-response/incident/${c.id}`, {
        ref: c.ref,
        title: c.assessment.title,
        type: c.assessment.type,
        barangay: c.barangay,
      });
  // Reports from an older app stay under Incident reports until Command & response takes them over.
  if (canOpenSub(p, 'sakuna', subSlug('Incident reports')))
    for (const i of await store
      .repo(C.incidents)
      .project({ in: { ...scopeIn<IncidentRow>(p, 'sakuna'), command_managed: [false, undefined] } }, [
        'id',
        'ref',
        'title',
        'type_key',
        'barangay',
      ]))
      addIncident('Incident reports', `/sakuna/incident-reports/${i.id}`, { ...i, type: i.type_key });
  for (const kind of kinds) {
    const sub = kind === 'dokyu' ? 'Services catalogue' : 'Programs';
    if (!canOpenSub(p, kind, subSlug(sub))) continue;
    const items = visibleItems(p, kind);
    for (const s of (await store.repo(C.services).all({ kind })).filter((x) => items === null || items.includes(x.item))) {
      out.push({
        type: 'service',
        title: s.item,
        subtitle: `${kind === 'dokyu' ? 'Dokyu' : 'Tulong'} › ${SUB_DISPLAY[subSlug(sub)] ?? sub}`,
        text: `${kind} ${s.status}`,
        icon: s.icon ?? 'doc',
        link: [`/${kind}/${subSlug(sub)}`],
        params: { open: s.key },
      });
    }
  }
  if (canOpenSub(p, 'balita', subSlug('Balita posts'))) {
    for (const post of await store.repo(C.posts).all()) {
      out.push({
        type: 'record',
        title: post.title,
        subtitle: 'Balita & Events › Balita posts',
        text: `${post.kind} ${post.status} ${post.barangay ?? ''}`,
        icon: 'news',
        link: ['/balita/balita-posts'],
        params: { open: post.id },
      });
    }
  }
  return out;
}

/**
 * Built search indexes, keyed by what decides their content: the person's access and the revision of every source
 * collection. Any committed write to a source collection changes the key, so a hit is never stale. Adapters without
 * revisions (null) skip the cache. Small LRU: one entry per recently active staff member.
 */
const SEARCH_SOURCES = [
  C.residentAccounts,
  C.requests,
  C.payments,
  C.services,
  C.posts,
  C.incidents,
  C.commandCases,
  C.commandAccess, // the offices and disasters a person's incidents come from
];
const SEARCH_CACHE_SIZE = 32;
const searchCache = new WeakMap<object, Map<string, ReturnType<typeof index>>>();
async function searchIndexFor(deps: Deps, p: Person) {
  const revs = SEARCH_SOURCES.map((c) => deps.store.revision(c.name));
  if (revs.some((r) => r === null)) return index(await entriesFor(deps, p));
  const key = JSON.stringify([p.id, p.superAdmin, p.scope, p.tabs, revs]);
  let cache = searchCache.get(deps.store);
  if (!cache) searchCache.set(deps.store, (cache = new Map()));
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const idx = index(await entriesFor(deps, p));
  cache.set(key, idx);
  while (cache.size > SEARCH_CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return idx;
}
export async function staffSearch(req: FastifyRequest, q: { q: string; limit?: number | undefined }) {
  const { person } = await requireStaff(req);
  const idx = await searchIndexFor(req.server.deps, person);
  const hits = search(idx, q.q);
  return {
    query: q.q,
    total: hits.length,
    did_you_mean: hits.length ? '' : didYouMean(idx, q.q),
    items: hits.slice(0, q.limit ?? 20).map((h) => ({
      type: h.type,
      title: h.title,
      subtitle: h.subtitle,
      icon: h.icon,
      link: h.link.join('/').replace(/\/+/g, '/'),
      open: h.params?.['open'] ?? null,
      score: Math.round(h.score * 100) / 100,
      highlight: highlight(h.title, q.q),
    })),
  };
}

// ================================================================ CSV exports (Reports & exports, Export action)
const SOURCE_TAB: Record<ExportDataset, string[]> = {
  residents: ['residents'],
  requests: ['dokyu', 'tulong'],
  payments: ['payments'],
  incidents: ['sakuna'],
  problem_reports: ['support'],
};
const exportDto = (e: StaffExportRow) => ({
  id: e.id,
  dataset: e.dataset,
  filters: e.filters,
  status: e.status,
  rows: e.rows,
  file_id: e.file_id,
  error: e.error,
  requested_by: e.requested_by,
  created_at: e.created_at,
  updated_at: e.updated_at,
});

export async function createExport(
  req: FastifyRequest,
  body: {
    dataset: ExportDataset;
    status?: string | undefined;
    barangay?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
) {
  const ctx = await requireStaff(req);
  const p = ctx.person;
  assertSub(p, TAB, 'Reports & exports');
  assertCan(p, TAB, 'Reports & exports', 'Export');
  const tabs = SOURCE_TAB[body.dataset].filter((t) => canOpenTab(p, t));
  if (!tabs.length)
    throw new AppError(403, 'NO_ACCESS', `You cannot open the ${body.dataset.replace('_', ' ')} this export reads`, {
      dataset: body.dataset,
    });
  if (body.barangay && !tabs.some((t) => inScope(p, t, body.barangay)))
    throw new AppError(403, 'OUT_OF_SCOPE', 'This barangay is outside your scope', { barangay: body.barangay });
  if (body.from && body.to && body.from > body.to) throw new AppError(400, 'VALIDATION_FAILED', '`from` is after `to`', { field: 'from' });
  const { store, jobs } = req.server.deps;
  return store.run(async (tx) => {
    const items: Record<string, string[] | null> = {};
    for (const t of tabs) items[t] = visibleItems(p, t);
    const row = await tx.repo(C.staffExports).insert({
      dataset: body.dataset,
      filters: { status: body.status ?? null, barangay: body.barangay ?? null, from: body.from ?? null, to: body.to ?? null },
      scope: { barangays: visibleBarangays(p, tabByKey(tabs[0]!)), items },
      status: 'Queued',
      rows: 0,
      file_id: null,
      error: null,
      requested_by: ctx.actor.name,
      requested_by_user_id: ctx.user.id,
    });
    await jobs.enqueue('export.csv', { export_id: row.id }, { key: `export:${row.id}`, tx });
    await appendAudit(tx, req, { action: 'export.create', entity: 'staff_export', entity_id: row.id, before: null, after: exportDto(row) });
    return exportDto(row);
  });
}
export async function myExports(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Reports & exports');
  return {
    items: (await req.server.deps.store.repo(C.staffExports).all({ requested_by_user_id: ctx.user.id }))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map(exportDto),
  };
}
export async function getExport(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, 'Reports & exports');
  const e = await req.server.deps.store.repo(C.staffExports).get(id);
  if (!e || e.requested_by_user_id !== ctx.user.id) throw new AppError(404, 'NOT_FOUND', `No export "${id}"`);
  return exportDto(e);
}

/** RFC 4180 cell, with spreadsheet formula injection neutralised (a leading = + - @ tab or CR gets a quote mark). */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(head: string[], rows: unknown[][]): string {
  return '\uFEFF' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** A time cell: "2026-11-24 15:42" in Manila (standards batch 1); blank when there is none. */
const at = (iso: string | null | undefined) => (iso ? cellDateTime(iso) : '');
async function datasetRows(deps: Deps, e: StaffExportRow): Promise<{ head: string[]; rows: unknown[][] }> {
  const { store } = deps;
  const f = e.filters;
  // The frozen scope and the filters are pushed down as IN / equality / range reads; the date filter stays exact
  // (Manila calendar days) on collections without a sorted index.
  const brgys = f.barangay ? (e.scope.barangays === null || e.scope.barangays.includes(f.barangay) ? [f.barangay] : []) : e.scope.barangays;
  const scoped = <T extends { barangay: string | null }>(): FindQuery<T & Row> => ({
    ...(brgys ? { in: { barangay: brgys } as unknown as FindQuery<T & Row>['in'] } : {}),
    ...(f.status ? { where: { status: f.status } as unknown as Partial<T & Row> } : {}),
  });
  const inDates = (at: string) => {
    const d = manilaDate(new Date(at));
    return (!f.from || d >= f.from) && (!f.to || d <= f.to);
  };
  switch (e.dataset) {
    case 'residents': {
      const rows = (await store.repo(C.residentAccounts).find(scoped<ResidentAccountRow>())).filter((a) => inDates(a.created_at));
      return {
        head: ['resident_no', 'name', 'barangay', 'status', 'sex', 'registered_at'],
        rows: rows.map((a) => [a.resident_no, sortedName(a), a.barangay, a.status, optionLabel(a.sex), at(a.created_at)]),
      };
    }
    case 'requests': {
      const kinds = Object.keys(e.scope.items) as RequestRow['kind'][];
      const q = scoped<RequestRow>();
      const rows = (
        await store
          .repo(C.requests)
          .find({ ...q, in: { ...q.in, kind: kinds }, range: { field: 'submitted_at', ...manilaDays(f.from, f.to) } })
      ).filter((r) => {
        const items = e.scope.items[r.kind];
        return items === null || items === undefined || items.includes(r.item);
      });
      return {
        head: ['reference_no', 'kind', 'service', 'applicant', 'barangay', 'status', 'source', 'submitted_at', 'updated_at'],
        rows: rows.map((r) => [
          r.reference_no,
          r.kind,
          r.type_name,
          r.applicant_name,
          r.barangay,
          residentStatusLabel(r.status),
          r.source,
          at(r.submitted_at),
          at(r.updated_at),
        ]),
      };
    }
    case 'payments': {
      const rows = (await store.repo(C.payments).find(scoped<PaymentRow>())).filter((p) => inDates(p.created_at));
      return {
        head: ['ref', 'request_ref', 'barangay', 'method', 'amount_php', 'status', 'paid_at', 'or_number'],
        rows: rows.map((p) => [
          p.ref,
          p.request_ref,
          p.barangay,
          p.method,
          pesoCell(p.amount_centavos),
          p.status,
          at(p.paid_at),
          p.or_number ?? '',
        ]),
      };
    }
    case 'incidents': {
      const q = scoped<IncidentRow>();
      const rows = (await store.repo(C.incidents).find({ ...q, in: { ...q.in, command_managed: [false, undefined] } })).filter((i) =>
        inDates(i.created_at),
      );
      return {
        head: ['ref', 'type', 'title', 'barangay', 'sitio', 'severity', 'status', 'reported_at'],
        rows: rows.map((i) => [i.ref, i.type, i.title, i.barangay, i.sitio, i.severity, i.status, at(i.created_at)]),
      };
    }
    case 'problem_reports': {
      const rows = (await store.repo(C.problemReports).find(scoped<ProblemReportRow>())).filter((r) => inDates(r.created_at));
      return {
        head: ['ref', 'barangay', 'category', 'screen', 'status', 'text', 'reported_at'],
        rows: rows.map((r) => [r.ref, r.barangay, r.category, r.screen, r.status, r.text, at(r.created_at)]),
      };
    }
  }
}
/** Job: writes the CSV with the scope frozen at request time and links it to the export. */
/** What staff call each dataset in a notice. */
const EXPORT_LABEL: Record<ExportDataset, string> = {
  residents: 'Residents',
  requests: 'Requests',
  payments: 'Payments',
  incidents: 'Incident reports',
  problem_reports: 'Problem reports',
};
export async function runExport(deps: Deps, id: string) {
  const { store, clock, ids } = deps;
  const e = await store.repo(C.staffExports).get(id);
  if (!e || e.status !== 'Queued') return;
  try {
    const { head, rows } = await datasetRows(deps, e);
    const bytes = Buffer.from(toCsv(head, rows), 'utf8');
    const now = clock.now();
    const fileId = ids.uuid();
    const key = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${fileId}.csv`;
    // The CSV is stored before the unit of work that records it (never storage I/O inside one).
    await storeThenRecord(deps, key, bytes, async (tx) => {
      await tx.repo(C.files).insert({
        id: fileId,
        owner_user_id: e.requested_by_user_id,
        subject_user_id: null,
        barangay: null,
        barangay_id: null,
        purpose: 'staff_export',
        key,
        mime: 'text/csv',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        width: null,
        height: null,
        original_name: exportFileName(e.dataset, 'csv', { barangay: e.filters.barangay, date: now }),
        scan_status: 'skipped',
        attached_to: { entity: 'staff_export', entity_id: e.id },
        retention_until: new Date(now.getTime() + 7 * DAY_MS).toISOString(),
        deleted_at: null,
      });
      await tx.repo(C.staffExports).update(e.id, { status: 'Ready', rows: rows.length, file_id: fileId });
      // Staff notices (owner, 27 Nov 2026): a file made in the background tells its requester it is ready.
      await notifyStaff(tx, [e.requested_by_user_id], {
        category: 'exports',
        level: 'success',
        title: `${EXPORT_LABEL[e.dataset]} export is ready`,
        detail: `${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'} · CSV, kept for 7 days`,
        link: '/dashboard/reports-and-exports',
        link_label: 'Open Reports & exports',
        key: `export:${e.id}:ready`,
      });
    });
  } catch (err) {
    // The export shows Failed to its owner; rethrowing lets the job runner log it (a retry then finds it not Queued).
    await store.repo(C.staffExports).update(e.id, { status: 'Failed', error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
