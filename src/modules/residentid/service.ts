import type { FastifyRequest } from 'fastify';
import { C, type IdScanRow, type ResidentAccountRow, type ResidentIdRow, type ScanResult } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Clock } from '../../ports/clock.ts';
import { QrInvalidError } from '../../ports/id-signer.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can } from '../access/engine.ts';
import { assertCan, assertInScope, assertSub, requireStaff, scopeList, type StaffContext } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { manilaDate } from '../../lib/time.ts';
import { accessLevelOf } from '../identity/access-level.ts';
import { fullName } from '../../lib/format-name.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { recordIdClaim } from '../overview/resident-analytics.ts';
import { formatDate } from '../../lib/format-date.ts';

const ITEM = 'Milagros Resident ID';
/** Portal id-issue.ts WHY_ACTIVE, plus renewal of an expired card. */
const REISSUE_REASONS = [
  'A detail on the card was corrected',
  'The resident changed phones',
  'The ID expired',
  'The card was lost or damaged',
];
const QR_DEMO_NOTICE = 'DEMO ONLY - NOT A VALID GOVERNMENT ID';

/** Portal id-template-store FIELDS: locked ones are always shown. */
const TEMPLATE_FIELDS = [
  { key: 'name', label: 'Full name', locked: true, on: true },
  { key: 'photo', label: 'Photo', locked: true, on: true },
  { key: 'number', label: 'Resident number', locked: true, on: true },
  { key: 'barangay', label: 'Barangay', locked: false, on: true },
  { key: 'until', label: 'Valid until', locked: false, on: true },
  { key: 'qr', label: 'QR code', locked: false, on: true },
  { key: 'birthday', label: 'Date of birth', locked: false, on: false },
  { key: 'blood', label: 'Blood type', locked: false, on: false },
] as const;

const addYears = (day: string, years: number) => `${Number(day.slice(0, 4)) + years}${day.slice(4)}`.replace(/-02-29$/, '-02-28');

type CardStatus = 'Active' | 'Suspended' | 'Expired';
export function cardStatus(row: Pick<ResidentIdRow, 'status' | 'valid_until'>, today: string): CardStatus {
  if (row.status === 'Suspended') return 'Suspended';
  return row.valid_until < today ? 'Expired' : 'Active';
}

/**
 * Issues the first Resident ID when a resident is verified (number = resident no). An existing card is left alone,
 * except a suspension the system made on revocation, which a new approval lifts.
 */
export async function issueOnVerification(
  tx: RepositoryFactory,
  account: ResidentAccountRow,
  at: string,
  years: number,
): Promise<ResidentIdRow> {
  const repo = tx.repo(C.residentIds);
  const existing = await repo.findOne({ account_id: account.id });
  if (existing) {
    if (existing.status === 'Suspended' && existing.suspended_by_system) {
      return repo.update(existing.id, {
        status: 'Active',
        suspended_reason: null,
        suspended_at: null,
        suspended_by: null,
        suspended_by_system: false,
        history: [...existing.history, { what: 'Resident ID reinstated: verified again', by: 'System', at }],
      });
    }
    return existing;
  }
  if (!account.user_id)
    throw new AppError(409, 'NO_RESIDENT_ACCOUNT', 'This registry record was imported and has no resident account yet.');
  const today = manilaDate(new Date(at));
  return repo.insert({
    account_id: account.id,
    user_id: account.user_id,
    number: account.resident_no,
    barangay: account.barangay,
    barangay_id: account.barangay_id,
    status: 'Active',
    suspended_reason: null,
    suspended_at: null,
    suspended_by: null,
    suspended_by_system: false,
    issued_at: at,
    valid_until: addYears(today, years),
    generation: 1,
    history: [{ what: `Resident ID issued on verification, valid until ${formatDate(addYears(today, years))}`, by: 'System', at }],
  });
}

/** Revoked verification: the card is suspended by the system (never deleted). */
export async function suspendOnRevocation(tx: RepositoryFactory, accountId: string, at: string): Promise<void> {
  const row = await tx.repo(C.residentIds).findOne({ account_id: accountId });
  if (!row || row.status === 'Suspended') return;
  await tx.repo(C.residentIds).update(row.id, {
    status: 'Suspended',
    suspended_reason: 'Verification revoked',
    suspended_at: at,
    suspended_by: 'System',
    suspended_by_system: true,
    history: [...row.history, { what: 'Resident ID suspended: verification revoked', by: 'System', at }],
  });
}

/** Demo data and pre-S19 records: every verified resident without a card gets one (idempotent). */
export async function backfillResidentIds(tx: RepositoryFactory, clock: Clock, years: number): Promise<number> {
  let n = 0;
  for (const a of await tx.repo(C.residentAccounts).all()) {
    if (accessLevelOf(a.status) !== 'Verified' || (await tx.repo(C.residentIds).findOne({ account_id: a.id }))) continue;
    await issueOnVerification(tx, a, clock.now().toISOString(), years);
    n += 1;
  }
  return n;
}

async function template(tx: RepositoryFactory) {
  const saved = (await tx.repo(C.idTemplates).findOne({ key: 'resident-id' }))?.fields ?? {};
  return TEMPLATE_FIELDS.map((f) => ({ ...f, on: f.locked ? true : (saved[f.key] ?? f.on) }));
}

// ---- Citizen

export async function myResidentId(req: FastifyRequest) {
  const { account: signedIn } = await requireCitizen(req);
  const { store, clock, idSigner } = req.server.deps;
  const cfg = req.server.config;
  return store.run(async (tx) => {
    const account = await tx.repo(C.residentAccounts).require(signedIn.id);
    let row = await tx.repo(C.residentIds).findOne({ account_id: account.id });
    if (!row && accessLevelOf(account.status) === 'Verified')
      row = await issueOnVerification(tx, account, clock.now().toISOString(), cfg.RESIDENT_ID_YEARS);
    if (!row) throw new AppError(409, 'NOT_ISSUED', 'Your Resident ID is issued once your identity is verified');
    const today = manilaDate(clock.now());
    const status = cardStatus(row, today);
    // Q-53: the first fetch of the resident's own Active ID is recorded once; a suspended or expired card is not a claim (QA1-19).
    if (status === 'Active') await recordIdClaim(tx, row, clock.now().toISOString());
    const fields = await template(tx);
    const qrOn = fields.find((f) => f.key === 'qr')!.on;
    return {
      number: row.number,
      holder_name: fullName(account),
      barangay: row.barangay,
      status,
      issued_at: row.issued_at,
      valid_until: row.valid_until,
      suspended_reason: status === 'Suspended' ? row.suspended_reason : null,
      qr:
        status === 'Active' && qrOn
          ? idSigner.sign({ v: 1, n: row.number, g: row.generation, exp: row.valid_until, iat: Math.floor(clock.now().getTime() / 1000) })
          : null,
      qr_notice: cfg.ID_QR_APPROVED ? null : QR_DEMO_NOTICE,
      shown_fields: fields.filter((f) => f.on).map((f) => f.key),
    };
  });
}

// ---- Staff

function staffIdDto(r: ResidentIdRow, holder: string, today: string) {
  return {
    id: r.id,
    number: r.number,
    holder_name: holder,
    account_id: r.account_id,
    barangay: r.barangay,
    status: cardStatus(r, today),
    stored_status: r.status,
    issued_at: r.issued_at,
    valid_until: r.valid_until,
    generation: r.generation,
    suspended_reason: r.suspended_reason,
    suspended_at: r.suspended_at,
    suspended_by: r.suspended_by,
    history: r.history,
    version: r.version,
  };
}

async function holderOf(tx: RepositoryFactory, r: ResidentIdRow) {
  const a = await tx.repo(C.residentAccounts).get(r.account_id);
  return a ? fullName(a) : '';
}

async function idForStaff(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const repo = tx.repo(C.residentIds);
  const r = (await repo.get(id)) ?? (await repo.findOne({ number: id }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No Resident ID "${id}"`);
  assertInScope(ctx.person, 'digital-id', r.barangay);
  if (!can(ctx.person, 'digital-id', ITEM, 'View'))
    throw new AppError(403, 'MISSING_ACTION', `Needs View on ${ITEM}`, { tab: 'digital-id', item: ITEM, action: 'View' });
  return r;
}

export async function listIds(
  req: FastifyRequest,
  q: {
    status?: CardStatus | undefined;
    barangay?: string | undefined;
    q?: string | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Resident IDs');
  const { store, clock } = req.server.deps;
  const today = manilaDate(clock.now());
  let rows = scopeList(
    ctx.person,
    'digital-id',
    await store.repo(C.residentIds).all(),
    (r) => r.barangay,
    () => ITEM,
  );
  if (q.barangay) rows = rows.filter((r) => r.barangay === q.barangay);
  const found = [];
  for (const r of rows) {
    const holder = await holderOf(store, r);
    if (q.q && !hasWords(`${holder} ${r.number}`, q.q)) continue;
    found.push(staffIdDto(r, holder, today));
  }
  found.sort((a, b) => a.number.localeCompare(b.number));
  // 27 Dec 2026: counted before the chosen status, as posts and problem reports are. Counted after it, every other
  // choice read 0 ("Active · 0" beside three active IDs) as soon as one was chosen.
  const counts = { Active: 0, Suspended: 0, Expired: 0 };
  for (const i of found) counts[i.status] += 1;
  const items = q.status ? found.filter((i) => i.status === q.status) : found;
  // v1.1.3: opt-in paging; counts stay over the whole filtered list.
  const page = optionalPageAfterId(items, q.cursor, q.limit);
  return { items: page.items, counts, next_cursor: page.next_cursor };
}

export async function getId(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Resident IDs');
  const { store, clock } = req.server.deps;
  const r = await idForStaff(store, ctx, id);
  return staffIdDto(r, await holderOf(store, r), manilaDate(clock.now()));
}

/** Issues the card again (1/3/5 years; the old QR stops working). Never lifts a suspension: reinstate first. */
export async function reissueId(
  req: FastifyRequest,
  id: string,
  body: { years: 1 | 3 | 5; reason: string; expected_version?: number | undefined },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Resident IDs');
  assertCan(ctx.person, 'digital-id', ITEM, 'Issue');
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const r = await idForStaff(tx, ctx, id);
    assertVersion('resident_id', r, body.expected_version);
    if (r.status === 'Suspended')
      throw new AppError(409, 'ID_SUSPENDED', 'This Resident ID is suspended. Reinstate it before issuing it again.', {
        reason: r.suspended_reason,
      });
    const account = await tx.repo(C.residentAccounts).require(r.account_id);
    if (accessLevelOf(account.status) !== 'Verified')
      throw new AppError(409, 'NOT_VERIFIED', 'Only a verified resident gets a Resident ID');
    const now = clock.now();
    const today = manilaDate(now);
    const status = cardStatus(r, today);
    const allowed = status === 'Expired' ? REISSUE_REASONS : REISSUE_REASONS.filter((w) => w !== 'The ID expired');
    if (!allowed.includes(body.reason))
      throw new AppError(400, 'REASON_INVALID', `Choose a reason: ${allowed.join('; ')}`, { reasons: allowed });
    const until = addYears(today, body.years);
    const at = now.toISOString();
    const updated = await tx.repo(C.residentIds).update(
      r.id,
      {
        issued_at: at,
        valid_until: until,
        generation: r.generation + 1,
        barangay: account.barangay,
        barangay_id: account.barangay_id,
        history: [
          ...r.history,
          { what: `Resident ID issued again, valid until ${formatDate(until)}: ${body.reason}`, by: ctx.actor.name, at },
        ],
      },
      r.version,
    );
    await appendAudit(tx, req, {
      action: 'resident_id.reissue',
      entity: 'resident_id',
      entity_id: r.id,
      before: { valid_until: r.valid_until, generation: r.generation },
      after: { valid_until: until, generation: updated.generation, reason: body.reason },
    });
    await req.server.deps.events.emit(
      tx,
      { type: 'resident_id.reissued', entity: 'resident_id', entity_id: r.id, payload: { user_id: r.user_id, valid_until: until } },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffIdDto(updated, fullName(account), today);
  });
}

export async function setSuspended(req: FastifyRequest, id: string, suspend: boolean, reason?: string, expectedVersion?: number) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Resident IDs');
  assertCan(ctx.person, 'digital-id', ITEM, 'Suspend');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await idForStaff(tx, ctx, id);
    assertVersion('resident_id', r, expectedVersion);
    const at = clock.now().toISOString();
    let patch: Partial<ResidentIdRow>;
    if (suspend) {
      if (r.status === 'Suspended') throw new AppError(409, 'ALREADY_SUSPENDED', 'This Resident ID is already suspended');
      const why = (reason ?? '').trim();
      if (why.length < 10)
        throw new AppError(400, 'REASON_REQUIRED', 'Say why it is suspended (at least 10 characters)', { field: 'reason' });
      patch = {
        status: 'Suspended',
        suspended_reason: why,
        suspended_at: at,
        suspended_by: ctx.actor.name,
        suspended_by_system: false,
        history: [...r.history, { what: `Resident ID suspended: ${why}`, by: ctx.actor.name, at }],
      };
    } else {
      if (r.status !== 'Suspended') throw new AppError(409, 'NOT_SUSPENDED', 'This Resident ID is not suspended');
      const account = await tx.repo(C.residentAccounts).require(r.account_id);
      if (accessLevelOf(account.status) !== 'Verified')
        throw new AppError(409, 'NOT_VERIFIED', 'The resident is no longer verified; the ID stays suspended until they are verified again');
      patch = {
        status: 'Active',
        suspended_reason: null,
        suspended_at: null,
        suspended_by: null,
        suspended_by_system: false,
        history: [...r.history, { what: 'Resident ID reinstated', by: ctx.actor.name, at }],
      };
    }
    const updated = await tx.repo(C.residentIds).update(r.id, patch, r.version);
    await appendAudit(tx, req, {
      action: suspend ? 'resident_id.suspend' : 'resident_id.reinstate',
      entity: 'resident_id',
      entity_id: r.id,
      before: { status: r.status },
      after: { status: updated.status, reason: updated.suspended_reason },
    });
    await events.emit(
      tx,
      {
        type: suspend ? 'resident_id.suspended' : 'resident_id.reinstated',
        entity: 'resident_id',
        entity_id: r.id,
        payload: { user_id: r.user_id, reason: updated.suspended_reason },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffIdDto(updated, await holderOf(tx, updated), manilaDate(clock.now()));
  });
}

/** Checks a scanned QR and logs the check. Any staff member may check an ID (offices verify who presents it). */
export async function verifyScan(req: FastifyRequest, body: { qr: string; location: string }) {
  const ctx = await requireStaff(req);
  const { store, clock, idSigner } = req.server.deps;
  return store.run(async (tx) => {
    const today = manilaDate(clock.now());
    let result: ScanResult;
    let reason: string | null = null;
    let row: ResidentIdRow | null = null;
    try {
      const p = idSigner.verify(body.qr);
      row = await tx.repo(C.residentIds).findOne({ number: p.n });
      if (!row) {
        result = 'Invalid';
        reason = 'No Resident ID with that number';
      } else if (p.g !== row.generation) {
        result = 'Replaced';
        reason = 'This card was replaced by a newer one';
      } else {
        const s = cardStatus(row, today);
        result = s === 'Active' ? 'Valid' : s;
        if (s === 'Suspended') reason = row.suspended_reason;
        if (s === 'Expired') reason = `Expired on ${formatDate(row.valid_until)}`;
      }
    } catch (e) {
      if (!(e instanceof QrInvalidError)) throw e;
      result = 'Invalid';
      reason = e.message;
    }
    const account = row ? await tx.repo(C.residentAccounts).get(row.account_id) : null;
    const scan = await tx.repo(C.idScans).insert({
      resident_id: row?.id ?? null,
      number: row?.number ?? null,
      name: account ? fullName(account) : null,
      barangay: row?.barangay ?? null,
      result,
      reason,
      location: body.location.trim(),
      by_user_id: ctx.user.id,
      by: ctx.actor.name,
      at: clock.now().toISOString(),
    });
    await appendAudit(tx, req, {
      action: 'resident_id.scan',
      entity: 'id_scan',
      entity_id: scan.id,
      before: null,
      after: { result, number: scan.number, location: scan.location },
    });
    // Only what the checker needs: a valid card shows who it belongs to; anything else shows why not.
    return {
      result,
      reason,
      scan_id: scan.id,
      holder:
        row && account && result !== 'Invalid'
          ? { number: row.number, name: fullName(account), barangay: row.barangay, valid_until: row.valid_until }
          : null,
    };
  });
}

const scanDto = (s: IdScanRow) => ({
  id: s.id,
  number: s.number,
  name: s.name,
  barangay: s.barangay,
  result: s.result,
  reason: s.reason,
  location: s.location,
  by: s.by,
  at: s.at,
});

export async function listScans(req: FastifyRequest, q: { result?: ScanResult | undefined; number?: string | undefined }) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'QR scan log');
  // Invalid scans have no barangay: only LGU-wide staff see them.
  let rows = scopeList(ctx.person, 'digital-id', await req.server.deps.store.repo(C.idScans).all(), (s) => s.barangay ?? '');
  if (q.result) rows = rows.filter((s) => s.result === q.result);
  if (q.number) rows = rows.filter((s) => s.number === q.number);
  rows.sort((a, b) => b.at.localeCompare(a.at));
  return { items: rows.map(scanDto) };
}

export async function getTemplate(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'ID card templates');
  return { key: 'resident-id', fields: await template(req.server.deps.store) };
}

export async function putTemplate(req: FastifyRequest, fields: Record<string, boolean>) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'ID card templates');
  assertCan(ctx.person, 'digital-id', ITEM, 'Issue');
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const known = new Set<string>(TEMPLATE_FIELDS.map((f) => f.key));
    const unknown = Object.keys(fields).filter((k) => !known.has(k));
    if (unknown.length) throw new AppError(400, 'UNKNOWN_FIELD', `Unknown card fields: ${unknown.join(', ')}`, { unknown });
    const locked = TEMPLATE_FIELDS.filter((f) => f.locked && fields[f.key] === false).map((f) => f.key);
    if (locked.length) throw new AppError(400, 'FIELD_LOCKED', `Always shown: ${locked.join(', ')}`, { locked });
    const repo = tx.repo(C.idTemplates);
    const current = await template(tx);
    // v1.1.2: every field already set like this → no-op (no audit row).
    if (Object.entries(fields).every(([k, v]) => current.find((f) => f.key === k)?.on === v)) {
      markNoChange(req);
      return { key: 'resident-id', fields: current };
    }
    const row = await repo.findOne({ key: 'resident-id' });
    const before = row?.fields ?? {};
    const next = { ...before, ...fields };
    if (row) await repo.update(row.id, { fields: next, updated_by: ctx.actor.name });
    else await repo.insert({ key: 'resident-id', fields: next, updated_by: ctx.actor.name });
    await appendAudit(tx, req, { action: 'id_template.update', entity: 'id_template', entity_id: 'resident-id', before, after: next });
    return { key: 'resident-id', fields: await template(tx) };
  });
}

/** Issues a card by hand for a verified resident who has none (verification normally issues it). */
export async function issueManually(req: FastifyRequest, residentId: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Resident IDs');
  assertCan(ctx.person, 'digital-id', ITEM, 'Issue');
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const { findResident } = await import('../residents/service.ts');
    const account = await findResident(tx, residentId);
    assertInScope(ctx.person, 'digital-id', account.barangay);
    if (accessLevelOf(account.status) !== 'Verified')
      throw new AppError(409, 'NOT_VERIFIED', 'Only a verified resident gets a Resident ID');
    if (await tx.repo(C.residentIds).findOne({ account_id: account.id }))
      throw new AppError(409, 'ALREADY_ISSUED', 'This resident already has a Resident ID; reissue it instead');
    const row = await issueOnVerification(tx, account, clock.now().toISOString(), req.server.config.RESIDENT_ID_YEARS);
    await appendAudit(tx, req, {
      action: 'resident_id.issue',
      entity: 'resident_id',
      entity_id: row.id,
      before: null,
      after: { number: row.number, valid_until: row.valid_until },
    });
    return staffIdDto(row, fullName(account), manilaDate(clock.now()));
  });
}
