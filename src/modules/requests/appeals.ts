import { assertNoFullId, idCheckLabel, parseIdCheck, type IdCheck } from './id-check.ts';
import { randomInt } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { C, type RequestAppealRow, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can, canOpenSub, inScope, type Person } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import { assertInScope, assertSub, requireStaff, scopeList } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { KIND_SUBS, definitionAt } from '../catalog/service.ts';
import { manilaDate } from '../../lib/time.ts';
import { ensureCounterPayment } from '../payments/rows.ts';
import { APPEAL_DAYS, appealDeadline, wasWithdrawn } from './dto.ts';
import { mobileRequest, myRequest } from './service.ts';
import {
  PICKUP_SUBS,
  addStepSource,
  addTransitionHook,
  assertWork,
  requestForStaff,
  staffDetailDto,
  statusPayload,
  wrongLevel,
  type Kind,
  type StepView,
} from './staff.ts';
import { activeStaff, notifyStaff } from '../staff-notices/service.ts';
import { formatDate } from '../../lib/format-date.ts';
import { hasWords } from '../../lib/fold-text.ts';
import { aRecord, recordNoun } from '../../lib/display-words.ts';

/** At least this many characters of grounds or decision (portal fileAppeal / decideAppeal). */
const MIN_TEXT = 10;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Eight characters without look-alikes (0/O, 1/I), shown as XXXX-XXXX. */
export function newClaimCode(): string {
  const c = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}
const normCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const claimExpiry = (at: string, days: number) => new Date(new Date(at).getTime() + days * 24 * 3600_000).toISOString();

/** A new claim code (the old one stops working), valid for CLAIM_CODE_DAYS again. Sent to the resident. */
export async function reissueClaimCode(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await requestForStaff(tx, ctx.person, id);
    assertWork(ctx.person, r, 'Process');
    if (r.status !== 'Mark to Release' || !r.release)
      throw new AppError(409, 'NOT_MARKED', `${aRecord(r.kind)} that is ${r.status} has no claim code to reissue`);
    const at = clock.now().toISOString();
    const release = { ...r.release, claim_code: newClaimCode(), expires_at: claimExpiry(at, req.server.config.CLAIM_CODE_DAYS) };
    const updated = await tx.repo(C.requests).update(
      r.id,
      {
        release,
        status_history: [
          ...r.status_history,
          { status: r.status, at, remarks: 'Claim code reissued.', actor: ctx.actor.name, by_user_id: ctx.user.id, kind: 'note' },
        ],
      },
      r.version,
    );
    await appendAudit(tx, req, {
      action: 'request.claim_code_reissue',
      entity: 'request',
      entity_id: r.id,
      before: { expires_at: r.release.expires_at },
      after: { expires_at: release.expires_at },
    });
    await events.emit(
      tx,
      { type: 'request.status_changed', entity: 'request', entity_id: r.id, payload: statusPayload(updated, 'Claim code reissued.') },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffDetailDto(tx, ctx, updated, clock.now());
  });
}

/** Why a rejected request cannot be appealed now ('' when it can). */
function appealBlock(r: RequestRow, now: Date): string {
  if (r.status !== 'Rejected') return 'Only a rejected request can be appealed.';
  if (r.appeal)
    return r.appeal.state === 'denied' ? 'The appeal was denied, so this decision is final.' : 'This request was already appealed once.';
  const last = appealDeadline(r);
  if (last && manilaDate(now) > last) return `The ${APPEAL_DAYS} days to appeal ended on ${formatDate(last)}. You may file a new request.`;
  return '';
}

function lastRejection(r: RequestRow) {
  const h = [...r.status_history].reverse().find((x) => x.status === 'Rejected');
  return { name: h?.actor ?? '', userId: h?.by_user_id ?? null };
}

function openAppeal(r: RequestRow, grounds: string, filedBy: string, at: string): Partial<RequestRow> {
  const rej = lastRejection(r);
  const appeal: RequestAppealRow = {
    grounds,
    filed_at: at,
    state: 'open',
    decision: null,
    decided_at: null,
    decided_by: null,
    filed_by: filedBy,
    rejected_by: rej.name,
    rejected_by_user_id: rej.userId,
  };
  // While open the request reads Under Review, as in the app; it is no longer closed.
  return { appeal, closed_at: null };
}

/**
 * Whether this person's own rejection keeps them from deciding its appeal. A Super Admin may decide it all the same (Kim,
 * 27 Dec 2026), but not while viewing as someone who is held to the rule.
 */
export const ownRejection = (p: Pick<Person, 'superAdmin'>, appeal: { rejected_by_user_id: string | null }, userId: string): boolean =>
  !p.superAdmin && appeal.rejected_by_user_id === userId;

/**
 * Tells the person who rejected a request that it was appealed (Kim, 28 Dec 2026): for information, since another officer
 * decides it. Not a Super Admin (they may decide it themselves, so it is in their work queue), not the person recording
 * the appeal, and nobody who can no longer open the request. It names no resident. One appeal per request, one notice.
 */
async function noticeRejecter(tx: RepositoryFactory, r: RequestRow, filedByUserId: string): Promise<void> {
  const rejecter = lastRejection(r).userId;
  if (!rejecter || rejecter === filedByUserId) return;
  const queue = subSlug(KIND_SUBS[r.kind].queue);
  const to = (
    await activeStaff(
      tx,
      (p) => !p.superAdmin && canOpenSub(p, r.kind, queue) && can(p, r.kind, r.item, 'View') && inScope(p, r.kind, r.barangay),
    )
  ).filter((m) => m.user_id === rejecter);
  await notifyStaff(
    tx,
    to.map((m) => m.user_id),
    {
      category: 'requests',
      level: 'info',
      title: wasWithdrawn(r) ? 'Appeal on an approval you withdrew' : `Appeal on ${aRecord(r.kind).toLowerCase()} you rejected`,
      detail: `${r.type_name} · ${r.reference_no}. Another officer will decide it.`,
      link: `/${r.kind}/${queue}?open=${r.reference_no}`,
      link_label: `Open the ${recordNoun(r.kind)}`,
      key: `appeal:${r.id}:filed`,
    },
  );
}

// An open appeal has its own two steps, decided by someone other than the person who rejected it; a rejection
// still in its appeal period offers "Record an appeal" (portal request-page steps).
addStepSource((p, r, ctx) => {
  const level = wrongLevel(p, r);
  if (r.appeal?.state === 'open') {
    const same = ownRejection(p, r.appeal, ctx.actorUserId)
      ? wasWithdrawn(r)
        ? 'The person who withdrew the approval cannot decide its appeal.'
        : 'The person who rejected it cannot decide its appeal.'
      : '';
    const allowed = !level && can(p, r.kind, r.item, 'Approve');
    return [
      { label: 'Grant the appeal', action: 'Approve', to: 'Under Verification', danger: false, allowed, blocked: same },
      { label: 'Deny the appeal', action: 'Approve', to: 'Rejected', danger: true, allowed, blocked: same },
    ];
  }
  if (r.status === 'Rejected' && !r.appeal) {
    return [
      {
        label: 'Record an appeal',
        action: 'Process',
        to: 'Under Review',
        danger: false,
        allowed: !level && can(p, r.kind, r.item, 'Process'),
        blocked: appealBlock(r, ctx.now),
      },
    ] satisfies StepView[];
  }
  return null;
});

addTransitionHook(async (tx, r, body, at, ctx, req) => {
  const actor = ctx.actor.name;
  // Staff record an appeal the resident brought to the counter.
  if (r.status === 'Rejected' && body.to === 'Under Review') {
    const grounds = (body.grounds ?? body.reason ?? '').trim();
    if (grounds.length < MIN_TEXT)
      throw new AppError(400, 'GROUNDS_REQUIRED', `Write the resident's grounds (at least ${MIN_TEXT} characters)`, { field: 'grounds' });
    await noticeRejecter(tx, r, ctx.user.id);
    return { patch: openAppeal(r, grounds, actor, at), remarks: `Appeal filed: ${grounds}` };
  }
  if (r.appeal?.state === 'open' && (body.to === 'Under Verification' || body.to === 'Rejected')) {
    const decision = (body.reason ?? body.remarks ?? '').trim();
    if (decision.length < MIN_TEXT)
      throw new AppError(400, 'REASON_REQUIRED', `Give the reason for the decision (at least ${MIN_TEXT} characters)`, { field: 'reason' });
    const grant = body.to === 'Under Verification';
    const appeal: RequestAppealRow = { ...r.appeal, state: grant ? 'granted' : 'denied', decision, decided_at: at, decided_by: actor };
    return grant
      ? {
          // A paper flagged before the rejection can be ticked, or flagged again, by whoever takes it from here.
          patch: {
            appeal,
            admin_remarks: null,
            rejection_guidance: null,
            flagged_requirements: r.flagged_requirements.map((f) => (f.resolved_at ? f : { ...f, resolved_at: at })),
          },
          remarks: `Appeal granted: ${decision}`,
        }
      : {
          patch: {
            appeal,
            admin_remarks: `Appeal denied: ${decision}`,
            rejection_guidance: `This decision is final. You may submit a new ${r.type_name} ${r.kind === 'dokyu' ? 'request' : 'application'}.`,
            closed_at: at,
            rejected_at: r.rejected_at ?? at,
          },
          remarks: `Appeal denied: ${decision}`,
        };
  }
  if (body.to === 'Mark to Release') {
    const def = await definitionAt(tx, r.service_key, r.service_version);
    const pickup = r.handled_by === 'barangay' ? `Barangay ${r.barangay} Hall` : def.office;
    return {
      patch: {
        release: {
          claim_code: newClaimCode(),
          marked_at: at,
          released_at: null,
          released_by: null,
          released_to: null,
          pickup,
          method: null,
          expires_at: claimExpiry(at, req.server.config.CLAIM_CODE_DAYS),
        },
      },
    };
  }
  if (body.to === 'Released') {
    const to = (body.released_to ?? '').trim();
    if (to.length < 3)
      throw new AppError(400, 'RELEASED_TO_REQUIRED', 'Name the person who received it (at least 3 characters)', { field: 'released_to' });
    const release = r.release;
    if (!release) throw new AppError(409, 'NOT_MARKED', 'Mark it for release first');
    // Pickup verification (S15): the claim code, or an ID check. v1.1.3: the ID check is structured (id_type + last4) and
    // no full ID number is stored anywhere (released_to, remarks, last4 → 400 FULL_ID_NOT_ALLOWED).
    assertNoFullId('released_to', to);
    const remarks = (body.remarks ?? '').trim();
    let method: 'claim_code' | 'id_checked';
    let idCheck: IdCheck | null = null;
    if (body.claim_code) {
      if (normCode(body.claim_code) !== normCode(release.claim_code))
        throw new AppError(422, 'CLAIM_CODE_MISMATCH', `That claim code does not match this ${recordNoun(r.kind)}`);
      if (release.expires_at && at > release.expires_at)
        throw new AppError(422, 'CLAIM_CODE_EXPIRED', 'That claim code has expired: reissue it, or release with an ID check', {
          expired_at: release.expires_at,
        });
      method = 'claim_code';
    } else if (body.id_type !== undefined || body.last4 !== undefined) {
      idCheck = parseIdCheck(body.id_type, body.last4);
      assertNoFullId('remarks', remarks);
      method = 'id_checked';
    } else if (body.id_checked && remarks.length >= MIN_TEXT) {
      // Deprecated (v1.1.3): the free-text check is still accepted for older portals, without any full ID number.
      assertNoFullId('remarks', remarks);
      method = 'id_checked';
    } else {
      throw new AppError(
        400,
        'CLAIM_CODE_REQUIRED',
        "Enter the resident's claim code, or record the ID you checked: its type and its last 4 digits.",
        { field: 'claim_code' },
      );
    }
    const how = idCheck ? `no claim code; ${idCheckLabel(idCheck)}${remarks ? `; ${remarks}` : ''}` : `no claim code; ${remarks}`;
    return {
      patch: { release: { ...release, released_at: at, released_by: actor, released_to: to, method, id_check: idCheck }, closed_at: at },
      remarks: `Released to ${to}${method === 'id_checked' ? ` (${how})` : ''}.`,
    };
  }
  return null;
});

/** The resident appeals a rejection from the app: once, within 30 days, with grounds of at least 10 characters. */
export async function fileMyAppeal(req: FastifyRequest, id: string, grounds: string) {
  const { user } = await requireCitizen(req);
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await myRequest(tx, user.id, id);
    const now = clock.now();
    const block = appealBlock(r, now);
    if (block)
      throw new AppError(409, r.status !== 'Rejected' ? 'NOT_REJECTED' : r.appeal ? 'APPEAL_USED' : 'APPEAL_CLOSED', block, {
        appeal_until: appealDeadline(r),
      });
    const text = grounds.trim();
    if (text.length < MIN_TEXT)
      throw new AppError(400, 'GROUNDS_REQUIRED', 'Please say why the decision should be looked at again.', { field: 'grounds' });
    const at = now.toISOString();
    const reopened = await tx.repo(C.requests).update(
      r.id,
      {
        ...openAppeal(r, text, 'Citizen', at),
        status: 'Under Review',
        status_history: [
          ...r.status_history,
          {
            status: 'Under Review',
            at,
            remarks: 'Appeal filed. A different officer will review the rejection.',
            actor: 'Citizen',
            by_user_id: user.id,
            kind: 'step',
          },
        ],
      },
      r.version,
    );
    const updated = await ensureCounterPayment(tx, req.server.deps.refs, reopened, at);
    await noticeRejecter(tx, r, user.id);
    await events.emit(
      tx,
      { type: 'request.status_changed', entity: 'request', entity_id: r.id, payload: statusPayload(updated, 'Appeal filed.') },
      { actor_user_id: user.id, request_id: req.id },
    );
    return mobileRequest(tx, updated);
  });
}

interface PickupQuery {
  kind: Kind;
  status?: 'waiting' | 'released' | 'all' | undefined;
  q?: string | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

/** Release & pickup (Dokyu: marked for release) and Payouts (Tulong: approved or marked); newest marked first. */
export async function pickupList(req: FastifyRequest, q: PickupQuery, brgy: string | undefined) {
  const { person } = await requireStaff(req);
  assertSub(person, q.kind, PICKUP_SUBS[q.kind]);
  // v1.1.4: a barangay outside your scope → 403 OUT_OF_SCOPE (was an empty list), like payments and payouts.
  if (brgy) assertInScope(person, q.kind, brgy);
  const waiting = q.kind === 'dokyu' ? ['Mark to Release'] : ['Approved', 'Mark to Release'];
  const want = q.status ?? 'waiting';
  const statuses = want === 'waiting' ? waiting : want === 'released' ? ['Released'] : [...waiting, 'Released'];
  let rows = scopeList(
    person,
    q.kind,
    await req.server.deps.store.repo(C.requests).all({ kind: q.kind }),
    (r) => r.barangay,
    (r) => r.item,
  ).filter((r) => statuses.includes(r.status));
  if (brgy) rows = rows.filter((r) => r.barangay === brgy);
  if (q.q) {
    const typed = q.q;
    rows = rows.filter((r) => [r.reference_no, r.applicant_name, r.type_name].some((v) => hasWords(v, typed)));
  }
  const since = (r: RequestRow) => r.release?.released_at ?? r.release?.marked_at ?? r.status_history.at(-1)?.at ?? r.submitted_at;
  rows.sort((a, b) => since(b).localeCompare(since(a)) || b.id.localeCompare(a.id));
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  return {
    next_cursor: page.next_cursor,
    items: page.items.map((r) => ({
      id: r.id,
      reference_no: r.reference_no,
      kind: r.kind,
      item: r.item,
      type_name: r.type_name,
      applicant_name: r.applicant_name,
      barangay: r.barangay,
      barangay_id: r.barangay_id,
      status: r.status,
      pickup: r.release?.pickup ?? null,
      since: since(r),
      released_to: r.release?.released_to ?? null,
      released_by: r.release?.released_by ?? null,
      can_release: r.status === 'Mark to Release' && !wrongLevel(person, r) && can(person, r.kind, r.item, 'Release'),
    })),
    total: rows.length,
  };
}
