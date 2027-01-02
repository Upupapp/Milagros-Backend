import type { ReleaseIdType } from '../requests/id-check.ts';
import type { FastifyRequest } from 'fastify';
import type { Deps } from '../../container.ts';
import { C, type ProgramWindowRow, type RequestRow, type ServiceRow, type TulongPayoutRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can } from '../access/engine.ts';
import { assertInScope, assertSub, requireStaff, scopeList } from '../access/service.ts';
import { appendAudit, appendSystemAudit } from '../audit/audit.ts';
import { changedOnly, markNoChange } from '../audit/no-change.ts';
import type { ServiceDefinition } from '../catalog/portal/service-def.ts';
import { definitionAt, liveDefinition } from '../catalog/service.ts';
import { manilaDate } from '../../lib/time.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { addAfterTransitionHook, transitionIn, type TransitionInput } from '../requests/staff.ts';
import { formatPeso } from '../../lib/format-money.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { slotsTaken, termsVersion, windowReason, windowRowFor, windowStatus } from './windows.ts';

type Window = ProgramWindowRow['window_override'] & object;
type Eligibility = ProgramWindowRow['eligibility_override'] & object;

async function programDto(tx: RepositoryFactory, svc: ServiceRow, def: ServiceDefinition, now: Date) {
  const row = await windowRowFor(tx, svc.key);
  const taken = await slotsTaken(tx, svc.key);
  const today = manilaDate(now);
  return {
    key: svc.key,
    name: def.name,
    item: svc.item,
    service_status: svc.status,
    window: def.window,
    eligibility: def.eligibility,
    slots_taken: taken,
    slots_remaining: def.window.slots === null ? null : Math.max(0, def.window.slots - taken),
    window_status: windowStatus(def, row, today, taken),
    closed_reason: windowReason(def, row, today, taken) || null,
    overridden: !!(row?.window_override || row?.eligibility_override),
    closed_by_staff: row?.closed ?? false,
    auto_closed_at: row?.auto_closed_at ?? null,
    assistance: def.assistance,
    version: row?.version ?? 0,
  };
}

async function liveProgram(tx: RepositoryFactory, key: string) {
  const svc = await tx.repo(C.services).findOne({ key, kind: 'tulong' });
  const def = svc ? await liveDefinition(tx, svc) : null;
  if (!svc || !def) throw new AppError(404, 'NOT_FOUND', `No live Tulong program "${key}"`);
  return { svc, def };
}

export async function listPrograms(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'tulong', 'Windows & eligibility');
  const { store, clock } = req.server.deps;
  const services = (await store.repo(C.services).all({ kind: 'tulong' })).filter(
    (s) => s.published_version !== null && s.status !== 'Archived' && can(ctx.person, 'tulong', s.item, 'View'),
  );
  const items = [];
  for (const s of services) items.push(await programDto(store, s, (await liveDefinition(store, s))!, clock.now()));
  return { items };
}

export async function getProgramWindow(req: FastifyRequest, key: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'tulong', 'Windows & eligibility');
  const { store, clock } = req.server.deps;
  const { svc, def } = await liveProgram(store, key);
  if (!can(ctx.person, 'tulong', svc.item, 'View'))
    throw new AppError(403, 'MISSING_ACTION', `Needs View on ${svc.item}`, { tab: 'tulong', item: svc.item, action: 'View' });
  return programDto(store, svc, def, clock.now());
}

interface WindowInput {
  window?: Window | undefined;
  eligibility?: Eligibility | undefined;
  open?: boolean | undefined;
  reason?: string | undefined;
  reset?: boolean | undefined;
  version?: number | undefined;
  expected_version?: number | undefined;
}

/** Edits a program's window/eligibility (Approve on the program, as editing the service), or closes/reopens it. */
export async function putProgramWindow(req: FastifyRequest, key: string, body: WindowInput) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'tulong', 'Windows & eligibility');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const { svc } = await liveProgram(tx, key);
    if (!ctx.person.superAdmin && !can(ctx.person, 'tulong', svc.item, 'Approve'))
      throw new AppError(403, 'MISSING_ACTION', `Needs Approve on ${svc.item}`, { tab: 'tulong', item: svc.item, action: 'Approve' });
    const w = body.window;
    if (w?.mode === 'dates' && !(w.from && w.to && w.from <= w.to))
      throw new AppError(400, 'WINDOW_INVALID', 'Set the opening and closing dates (opening on or before closing)', { field: 'window' });
    if (w && w.slots !== null && w.slots < 1)
      throw new AppError(400, 'WINDOW_INVALID', 'Set at least 1 slot. To stop applications, close them instead.', {
        field: 'window.slots',
      });
    const e = body.eligibility;
    if (e && e.minAge !== null && e.maxAge !== null && e.minAge > e.maxAge)
      throw new AppError(400, 'ELIGIBILITY_INVALID', 'The minimum age is above the maximum age', { field: 'eligibility' });
    if (body.open === false && (body.reason?.trim().length ?? 0) < 5)
      throw new AppError(400, 'REASON_REQUIRED', 'Say why applications are closed (at least 5 characters)', { field: 'reason' });
    const repo = tx.repo(C.programWindows);
    const existing = await repo.findOne({ service_key: key });
    // v1.1.2 fix: a program with no window row reads version 0, and 0 is checked like any other version (it used to be
    // skipped, so a stale first edit went through). `expected_version` is accepted as an alias of `version`.
    const expected = body.expected_version ?? body.version;
    const current = existing?.version ?? 0;
    // v1.1.4 fix: 409 VERSION_CONFLICT (was STALE) like every other versioned write; details carry expected/actual (and `version`, as before).
    if (expected !== undefined && expected !== current)
      throw new AppError(409, 'VERSION_CONFLICT', 'Someone else changed this window; reload it', {
        expected,
        actual: current,
        version: current,
      });
    const patch: Partial<ProgramWindowRow> = {};
    if (body.reset) Object.assign(patch, { window_override: null, eligibility_override: null });
    if (w)
      patch.window_override = { mode: w.mode, from: w.mode === 'dates' ? w.from : '', to: w.mode === 'dates' ? w.to : '', slots: w.slots };
    if (e) patch.eligibility_override = e;
    if (body.open === false) Object.assign(patch, { closed: true, closed_reason: body.reason!.trim() });
    // Reopening or a new window clears the auto-close marker (a full or ended window can be extended).
    if (body.open === true) Object.assign(patch, { closed: false, closed_reason: null, auto_closed_at: null });
    else if (w) patch.auto_closed_at = null;
    const blank = {
      window_override: null,
      eligibility_override: null,
      closed: false,
      closed_reason: null,
      auto_closed_at: null,
    } as Partial<ProgramWindowRow>;
    // v1.1.2: nothing differs from what is stored → no-op (no row created, no version bump, no audit row).
    const changes = changedOnly((existing ?? blank) as ProgramWindowRow, patch);
    if (!Object.keys(changes).length) {
      markNoChange(req);
      return programDto(tx, svc, (await liveDefinition(tx, svc))!, clock.now());
    }
    patch.updated_by = ctx.actor.name;
    const row =
      existing ??
      (await repo.insert({
        service_key: key,
        window_override: null,
        eligibility_override: null,
        closed: false,
        closed_reason: null,
        auto_closed_at: null,
        claims: 0,
        terms_version: 0,
        updated_by: null,
      }));
    // New terms are numbered by the version this change gives the row; closing or reopening it changes none of them.
    const newTerms = 'window_override' in changes || 'eligibility_override' in changes;
    patch.terms_version = newTerms ? row.version + 1 : termsVersion(row);
    const saved = await repo.update(row.id, patch, row.version);
    const before = { window_override: row.window_override, eligibility_override: row.eligibility_override, closed: row.closed };
    const after = {
      window_override: saved.window_override,
      eligibility_override: saved.eligibility_override,
      closed: saved.closed,
      closed_reason: saved.closed_reason,
    };
    // Under the service's key, like every other change of it (26 Dec 2026): under its id the program's history missed it.
    await appendAudit(tx, req, { action: 'program.window', entity: 'service', entity_id: svc.key, before, after });
    await events.emit(
      tx,
      { type: 'program.window_changed', entity: 'service', entity_id: svc.id, payload: { key, closed: saved.closed } },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return programDto(tx, svc, (await liveDefinition(tx, svc))!, clock.now());
  });
}

/** Marks windows that ran out (closing date passed) as auto-closed (job `programs.autoclose`). Returns the keys closed. */
export async function autoCloseWindows(deps: Deps): Promise<string[]> {
  const today = manilaDate(deps.clock.now());
  const at = deps.clock.now().toISOString();
  return deps.store.run(async (tx) => {
    const closed: string[] = [];
    for (const svc of await tx.repo(C.services).all({ kind: 'tulong' })) {
      const def = await liveDefinition(tx, svc);
      if (!def || def.window.mode !== 'dates' || !def.window.to || today <= def.window.to) continue;
      const repo = tx.repo(C.programWindows);
      const row = await repo.findOne({ service_key: svc.key });
      if (row?.auto_closed_at) continue;
      if (row) await repo.update(row.id, { auto_closed_at: at, terms_version: termsVersion(row) });
      else
        await repo.insert({
          service_key: svc.key,
          window_override: null,
          eligibility_override: null,
          closed: false,
          closed_reason: null,
          auto_closed_at: at,
          claims: 0,
          terms_version: 0,
          updated_by: null,
        });
      await deps.events.emit(
        tx,
        {
          type: 'program.window_closed',
          entity: 'service',
          entity_id: svc.id,
          payload: { key: svc.key, reason: 'ended', to: def.window.to },
        },
        { actor_user_id: null, request_id: null },
      );
      await appendSystemAudit(tx, { action: 'service.window_close', entity: 'service', entity_id: svc.key, after: { to: def.window.to } });
      closed.push(svc.key);
    }
    return closed;
  });
}

// ---- Payouts

function payoutDto(p: TulongPayoutRow) {
  return {
    id: p.id,
    request_id: p.request_id,
    request_reference: p.request_ref,
    service_key: p.service_key,
    item: p.item,
    barangay: p.barangay,
    form: p.form,
    amount_centavos: p.amount_centavos,
    amount: p.amount_centavos === null ? null : formatPeso(p.amount_centavos),
    description: p.description,
    released_to: p.released_to,
    method: p.method,
    by: p.by,
    paid_at: p.paid_at,
  };
}

const PAYOUT_STATUSES = ['Approved', 'Mark to Release', 'Released'];

/** Every Tulong release leaves a payout record (from POST /staff/payouts, or defaults when released through the transition route). */
addAfterTransitionHook(async (tx, _before, after, body, ctx) => {
  if (after.kind !== 'tulong' || after.status !== 'Released') return null;
  const def = await definitionAt(tx, after.service_key, after.service_version);
  const form = body.payout?.form ?? def.assistance.form;
  const amount = body.payout?.amount_centavos ?? null;
  if (amount !== null && (!Number.isInteger(amount) || amount <= 0))
    throw new AppError(400, 'AMOUNT_INVALID', 'The amount is a positive whole number of centavos', { field: 'amount_centavos' });
  const p = await tx.repo(C.tulongPayouts).insert({
    request_id: after.id,
    request_ref: after.reference_no,
    service_key: after.service_key,
    item: after.item,
    barangay: after.barangay,
    barangay_id: after.barangay_id,
    account_id: after.applicant_account_id,
    user_id: after.applicant_user_id,
    form,
    amount_centavos: amount,
    description: body.payout?.description?.trim() || null,
    released_to: after.release?.released_to ?? '',
    method: after.release?.method ?? null,
    by: ctx.actor.name,
    by_user_id: ctx.user.id,
    paid_at: after.release?.released_at ?? after.updated_at,
  });
  return { payout: { id: p.id, form, amount_centavos: amount } };
});

export async function listPayouts(
  req: FastifyRequest,
  q: {
    status?: string | undefined;
    item?: string | undefined;
    barangay?: string | undefined;
    q?: string | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'tulong', 'Payouts');
  // v1.1.2: one barangay (resolved by the route); outside your scope → 403 OUT_OF_SCOPE.
  if (q.barangay) assertInScope(ctx.person, 'tulong', q.barangay);
  const { store } = req.server.deps;
  let rows = (await store.repo(C.requests).all({ kind: 'tulong' })).filter((r) => PAYOUT_STATUSES.includes(r.status));
  rows = scopeList(
    ctx.person,
    'tulong',
    rows,
    (r) => r.barangay,
    (r) => r.item,
  );
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  if (q.item) rows = rows.filter((r) => r.item === q.item);
  if (q.barangay) rows = rows.filter((r) => r.barangay === q.barangay);
  if (q.q) {
    const typed = q.q;
    rows = rows.filter((r) => [r.reference_no, r.applicant_name, r.type_name].some((v) => hasWords(v, typed)));
  }
  rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id));
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  const payouts = new Map(
    (await store.repo(C.tulongPayouts).find({ in: { request_id: page.items.map((r) => r.id) } })).map((p) => [p.request_id, p]),
  );
  return {
    items: page.items.map((r: RequestRow) => ({
      request_id: r.id,
      reference_no: r.reference_no,
      applicant_name: r.applicant_name,
      item: r.item,
      barangay: r.barangay,
      status: r.status,
      payout: payouts.has(r.id) ? payoutDto(payouts.get(r.id)!) : null,
    })),
    total: rows.length,
    next_cursor: page.next_cursor,
  };
}

interface PayoutInput {
  request_id: string;
  released_to: string;
  claim_code?: string | undefined;
  id_checked?: boolean | undefined;
  id_type?: ReleaseIdType | undefined;
  last4?: string | undefined;
  remarks?: string | undefined;
  form?: 'Cash' | 'Goods' | 'Service' | undefined;
  amount_centavos?: number | undefined;
  description?: string | undefined;
}

/** Records a payout: releases the approved application (claim code or ID check, as S15) and writes the payout, one audit row. */
export async function recordPayout(req: FastifyRequest, body: PayoutInput) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'tulong', 'Payouts');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const r = (await tx.repo(C.requests).get(body.request_id)) ?? (await tx.repo(C.requests).findOne({ reference_no: body.request_id }));
    if (!r) throw new AppError(404, 'NOT_FOUND', `No application "${body.request_id}"`);
    if (r.kind !== 'tulong')
      throw new AppError(409, 'NOT_TULONG', 'Payouts are for Tulong applications; release Dokyu requests on Release & pickup');
    assertInScope(ctx.person, 'tulong', r.barangay);
    if (r.status !== 'Mark to Release')
      throw new AppError(409, 'NOT_MARKED', `An application that is ${r.status} cannot be paid out; mark it for release first`, {
        status: r.status,
      });
    const def = await definitionAt(tx, r.service_key, r.service_version);
    const form = body.form ?? def.assistance.form;
    if (form === 'Cash' && body.amount_centavos === undefined)
      throw new AppError(400, 'AMOUNT_REQUIRED', 'Enter the cash amount released (centavos)', { field: 'amount_centavos' });
    const input: TransitionInput = {
      to: 'Released',
      released_to: body.released_to,
      claim_code: body.claim_code,
      id_checked: body.id_checked,
      id_type: body.id_type,
      last4: body.last4,
      remarks: body.remarks,
      payout: { form, amount_centavos: body.amount_centavos ?? null, description: body.description },
    };
    const { row, dto } = await transitionIn(tx, req, ctx, r.id, input);
    const payout = await tx.repo(C.tulongPayouts).findOne({ request_id: row.id });
    return { payout: payoutDto(payout!), request: dto };
  });
}
