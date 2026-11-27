import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Deps } from '../../container.ts';
import { C, type AlertDeliveryRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { Patch, RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertSub, loadPerson } from '../access/service.ts';
import { assertVersion } from '../audit/no-change.ts';
import { officeAllowed, scoped } from './access.ts';
import { applicable } from './audience.ts';
import { record, remember, replay } from './service.ts';
import { ReceiptInput, type Send } from './schemas.ts';
import { hash } from '../damage/service.ts';
import { smsParts } from '../../ports/alerts.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import { manilaDate } from '../../lib/time.ts';
import { assertWithin } from '../../lib/row-limits.ts';
import { notifyStaff } from '../staff-notices/service.ts';
/** BE-17: SMS parts sent per Manila day, against the provider's `smsPolicy.dailyPartCap` (system setting, one row). */
export const SMS_DAILY_USAGE_SETTING = 'sms_daily_usage';
/** BE-24: the `error` of a resident's SMS row when another resident with the same number was texted instead. */
const SHARED_PHONE = 'SHARED_PHONE';
/** BE-24: the `error` of a recipient's row when a send after publication skipped them because they left every targeted audience. */
const LEFT_AUDIENCE = 'LEFT_AUDIENCE';
const SKIP_WORDS: Record<string, string> = {
  missing_phone: 'no mobile number',
  invalid_phone: 'mobile number is not a PH mobile',
  missing_device: 'no phone registered for push',
  preference_suppressed: 'advisories muted',
  template_paused: 'push template paused',
  already_has_attempt: 'already sent for this revision',
  current_target_unavailable: 'no longer in the audience',
  shared_phone: 'same number as another resident; texted once',
  left_audience: 'no longer in this audience; not texted',
};
/** The history line for a send or retry: what was queued and why the rest were not (BE-17: the delivery log names skips). */
const skipNote = (skipped: Record<string, number>) =>
  Object.entries(skipped)
    .map(([k, n]) => `${SKIP_WORDS[k] ?? k} (${n})`)
    .join(', ');
function sendNote(provider: string, queued: number, skipped: Record<string, number>) {
  const rest = skipNote(skipped);
  return `${queued} attempt${queued === 1 ? '' : 's'} queued through ${provider}${rest ? '; not sent: ' + rest : ''}. Provider delivery remains unproven.`;
}
async function deliveryHistory(tx: RepositoryFactory, row: AlertDeliveryRow, at: string, action: string) {
  await tx.repo(C.alertDeliveryHistory).insert({ delivery_id: row.id, attempt_id: row.attempt_id, recorded_at: at, action, snapshot: row });
}
async function change(tx: RepositoryFactory, row: AlertDeliveryRow, patch: Patch<AlertDeliveryRow>, at: string, action: string) {
  const saved = await tx.repo(C.alertDeliveries).update(row.id, patch, row.version);
  await deliveryHistory(tx, saved, at, action);
  return saved;
}

export async function send(req: FastifyRequest, tx: RepositoryFactory, id: string, body: z.infer<typeof Send>, retryIds?: string[]) {
  const { ctx, advisory: a } = await scoped(req, tx, id, 'Send advisory');
  const prior = await replay<{ advisory_version: number; deliveries: AlertDeliveryRow[]; skipped: Record<string, number> }>(
    req,
    tx,
    ctx,
    body.client_uuid,
    { action: retryIds ? 'retry' : 'send', id, body, retryIds },
    'deliveries',
  );
  if ('result' in prior) return prior.result;
  if (ctx.viewingAs)
    throw new AppError(
      403,
      'ACTUAL_ADVISORY_SENDER_REQUIRED',
      'Sending this advisory needs the signed-in sender, not someone viewed as. Sign in as yourself and send it again.',
    );
  assertVersion('alert_advisory', a, body.expected_version);
  const at = req.server.deps.clock.now().toISOString();
  const scope = await applicable(tx, a, at);
  if (a.state !== 'Published' || !scope.approved || a.content.issued_at > at || a.content.expires_at <= at)
    throw new AppError(409, 'ADVISORY_SEND_NOT_CURRENT', 'Current approved publication/targeting required for send or retry');
  const transport = req.server.deps.alertTransport;
  if (transport.kind === 'unavailable')
    throw new AppError(
      503,
      'ADVISORY_PROVIDER_UNAVAILABLE',
      'No advisory sending provider is configured; publication/inbox/outreach are not provider delivery',
    );
  const provider = transport.kind;
  if (new Set(body.channels).size !== body.channels.length) throw new AppError(400, 'DUPLICATE_CHANNEL', 'Select each channel once');
  const unsupported = body.channels.filter((c) => !transport.channels.includes(c));
  if (unsupported.length)
    throw new AppError(
      400,
      'ADVISORY_CHANNEL_NOT_CONNECTED',
      unsupported.includes('push')
        ? 'Push is not sent from this form: residents get the push when the advisory is published (if advisory push is on). Choose SMS only.'
        : 'SMS is not connected. Choose push only.',
      { channels: unsupported },
    );
  if (body.channels.includes('sms') && transport.smsPolicy) {
    const parts = smsParts(a.content.sms_text),
      max = transport.smsPolicy.maxParts;
    if (parts > max)
      throw new AppError(
        400,
        'ADVISORY_PROVIDER_TEXT_LIMIT',
        `The SMS text needs ${parts} parts; at most ${max} are allowed, and each part costs one credit. Shorten the SMS text.`,
        { sms_parts: parts, max_parts: max },
      );
  }
  if (
    body.channels.some(
      (c) =>
        Buffer.byteLength(c === 'push' ? a.content.push_text : a.content.sms_text, 'utf8') >
        (c === 'push' ? transport.maxPushUtf8Bytes : transport.maxSmsUtf8Bytes),
    )
  )
    throw new AppError(
      400,
      'ADVISORY_PROVIDER_TEXT_LIMIT',
      'Text exceeds configured provider UTF8 policy; character count is not transport readiness',
    );
  const priorDeliveries = await tx.repo(C.alertDeliveries).find({ where: { advisory_id: id }, limit: 1001 });
  assertWithin(priorDeliveries.length, 1000, 'advisory deliveries', { message: 'Local1000-delivery history limit reached' });
  const eligible = new Map(scope.eligible.map((account) => [account.user_id, account]));
  const selected = retryIds ? priorDeliveries.filter((d) => retryIds.includes(d.id)) : [];
  if (
    retryIds &&
    (selected.length !== retryIds.length ||
      new Set(retryIds).size !== retryIds.length ||
      selected.some(
        (d) => d.state !== 'failed' || !d.retry_eligible || d.content_revision !== a.content_revision || !body.channels.includes(d.channel),
      ))
  )
    throw new AppError(
      409,
      'ADVISORY_RETRY_UNSAFE',
      'Retry only explicit failed eligible attempts from the current revision; unknown/sending/accepted/delivered are not blind retries',
    );
  const deliveries: AlertDeliveryRow[] = [];
  const skipped: Record<string, number> = {};
  const skip = (key: string) => {
    skipped[key] = (skipped[key] ?? 0) + 1;
  };
  const targets = retryIds
    ? selected.map((d) => ({ userId: d.user_id, channel: d.channel, old: d }))
    : scope.eligible.flatMap((account) =>
        body.channels.map((channel) => ({ userId: account.user_id, channel, old: undefined as AlertDeliveryRow | undefined })),
      );
  assertWithin(targets.length, 500, 'recipients', { message: 'At most500 registered recipient/channel attempts per local command' });
  // BE-24 (owner, 19 Nov 2026): residents may share a phone (family phones), but one advisory never texts a number twice.
  // `texted` holds each normalised number already given an SMS attempt for this revision, with the resident it is recorded
  // against: earlier sends first (cancelled ones texted nobody), then this one in audience order. A later resident with the same number gets a
  // `shared_phone` row (cancelled, never queued, no credit used) so the delivery log names them.
  const texted = new Map<string, string>();
  const numberOf = (userId: string) => {
    const m = eligible.get(userId)?.mobile;
    return m ? normalizeMobile(m) : null;
  };
  for (const d of priorDeliveries)
    if (d.channel === 'sms' && d.content_revision === a.content_revision && d.state !== 'cancelled') {
      const n = numberOf(d.user_id);
      if (n && !texted.has(n)) texted.set(n, d.user_id);
    }
  for (const t of targets) {
    const account = eligible.get(t.userId);
    if (!account) {
      skip('current_target_unavailable');
      continue;
    }
    if (t.channel === 'sms' && !account.mobile) {
      skip('missing_phone');
      continue;
    }
    if (t.channel === 'sms' && !normalizeMobile(account.mobile ?? '')) {
      skip('invalid_phone');
      continue;
    }
    if (t.channel === 'push' && scope.templatePaused) {
      skip('template_paused');
      continue;
    }
    if (t.channel === 'push' && !scope.deviceUsers.has(t.userId)) {
      skip('missing_device');
      continue;
    }
    if (t.channel === 'push' && a.content.level !== 'danger' && scope.muted.has(t.userId)) {
      skip('preference_suppressed');
      continue;
    }
    // Owner, 19 Nov 2026: a recipient who has since left every targeted audience keeps the advisory in the app but is not
    // texted (or pushed) again: a `left_audience` row (cancelled, never queued) names them. Rejoining reuses that row.
    const earlier = retryIds
      ? undefined
      : priorDeliveries.find((d) => d.user_id === t.userId && d.channel === t.channel && d.content_revision === a.content_revision);
    if (scope.left.has(t.userId)) {
      skip('left_audience');
      if (!earlier && !t.old) {
        const row = await tx.repo(C.alertDeliveries).insert({
          advisory_id: id,
          office_id: a.office_id,
          content_revision: a.content_revision,
          audience_fingerprint: scope.fingerprint,
          user_id: t.userId,
          channel: t.channel,
          state: 'cancelled',
          provider,
          attempt_id: randomUUID(),
          attempt_started_at: at,
          attempt_number: 0,
          idempotency_key: `alert:${id}:${a.content_revision}:left:${t.channel}:${t.userId}`,
          requested_by_user_id: ctx.user.id,
          acting_person_id: ctx.person.id,
          provider_ref: null,
          accepted_at: null,
          delivered_at: null,
          error: LEFT_AUDIENCE,
          retry_eligible: false,
          last_receipt_at: null,
        });
        await deliveryHistory(tx, row, at, 'left_audience');
      }
      continue;
    }
    if (earlier && earlier.error === LEFT_AUDIENCE) t.old = earlier;
    else if (earlier) {
      skip(earlier.error === SHARED_PHONE ? 'shared_phone' : 'already_has_attempt');
      continue;
    }
    const number = t.channel === 'sms' ? normalizeMobile(account.mobile ?? '') : null;
    const holder = number ? texted.get(number) : undefined;
    if (number && holder && holder !== t.userId) {
      skip('shared_phone');
      if (t.old) continue;
      const row = await tx.repo(C.alertDeliveries).insert({
        advisory_id: id,
        office_id: a.office_id,
        content_revision: a.content_revision,
        audience_fingerprint: scope.fingerprint,
        user_id: t.userId,
        channel: 'sms',
        state: 'cancelled',
        provider,
        attempt_id: randomUUID(),
        attempt_started_at: at,
        attempt_number: 1,
        idempotency_key: `alert:${id}:${a.content_revision}:shared:${t.userId}`,
        requested_by_user_id: ctx.user.id,
        acting_person_id: ctx.person.id,
        provider_ref: null,
        accepted_at: null,
        delivered_at: null,
        error: SHARED_PHONE,
        retry_eligible: false,
        last_receipt_at: null,
      });
      await deliveryHistory(tx, row, at, 'shared_phone');
      continue;
    }
    if (number) texted.set(number, t.userId);
    const attempt = randomUUID();
    const data = {
      advisory_id: id,
      office_id: a.office_id,
      content_revision: a.content_revision,
      audience_fingerprint: scope.fingerprint,
      user_id: t.userId,
      channel: t.channel,
      state: 'queued' as const,
      provider,
      attempt_id: attempt,
      attempt_started_at: at,
      attempt_number: (t.old?.attempt_number ?? 0) + 1,
      idempotency_key: `alert:${id}:${a.content_revision}:${attempt}`,
      requested_by_user_id: ctx.user.id,
      acting_person_id: ctx.person.id,
      provider_ref: null,
      accepted_at: null,
      delivered_at: null,
      error: null,
      retry_eligible: false,
      last_receipt_at: null,
    };
    const row = t.old
      ? await tx.repo(C.alertDeliveries).update(t.old.id, data, t.old.version)
      : await tx.repo(C.alertDeliveries).insert(data);
    await deliveryHistory(tx, row, at, retryIds ? 'retry_queued' : 'queued');
    deliveries.push(row);
    await req.server.deps.jobs.enqueue(
      'alert.dispatch',
      { delivery_id: row.id, attempt_id: attempt },
      { key: 'alert:' + attempt, tx, maxAttempts: 1 },
    );
  }
  if (!deliveries.length)
    throw new AppError(
      409,
      'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS',
      `Nothing new to send${Object.keys(skipped).length ? ': ' + skipNote(skipped) : ''}. Check the audience, the channel and earlier attempts.`,
      skipped,
    );
  const updated = await tx.repo(C.alertAdvisories).update(id, {}, a.version);
  await record(req, tx, updated, retryIds ? 'retry' : 'send', sendNote(provider, deliveries.length, skipped), ctx);
  const result = { advisory_version: updated.version, deliveries, skipped };
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'deliveries', result);
  return result;
}
async function currentAuthorization(deps: Deps, tx: RepositoryFactory, d: AlertDeliveryRow) {
  const user = await tx.repo(C.users).get(d.requested_by_user_id);
  const profile = await tx.repo(C.staffProfiles).findOne({ user_id: d.requested_by_user_id });
  if (!user || user.disabled_at || !profile || profile.person_id !== d.acting_person_id)
    throw new AppError(
      403,
      'ADVISORY_SENDER_REVOKED',
      'Your permission to send advisories was removed. Ask an administrator to restore it.',
    );
  const person = await loadPerson(tx, profile);
  assertSub(person, 'sakuna', 'Advisories & alerts');
  assertCan(person, 'sakuna', 'Advisories & alerts', 'View');
  assertCan(person, 'sakuna', 'Advisories & alerts', 'Send advisory');
  const acl = await tx.repo(C.alertAccess).findOne({ person_id: person.id });
  officeAllowed(person.superAdmin ? null : (acl?.office_ids ?? []), d.office_id);
  const advisory = await tx.repo(C.alertAdvisories).require(d.advisory_id);
  const at = deps.clock.now().toISOString();
  const scope = await applicable(tx, advisory, at);
  if (
    advisory.state !== 'Published' ||
    !scope.approved ||
    advisory.content_revision !== d.content_revision ||
    scope.fingerprint !== d.audience_fingerprint ||
    advisory.content.issued_at > at ||
    advisory.content.expires_at <= at ||
    !scope.eligible.some((a) => a.user_id === d.user_id)
  )
    throw new AppError(409, 'ADVISORY_SEND_DEPENDENCY_CHANGED', 'Current publication/targeting changed before provider call');
  const areas = await tx.repo(C.alertAreas).find({ where: { advisory_id: advisory.id } });
  const bs = await tx.repo(C.barangays).find({ in: { id: areas.map((a) => a.barangay_id) } });
  if (person.scope !== 'lgu' && bs.some((b) => !person.scope.includes(b.name)))
    throw new AppError(403, 'OUT_OF_SCOPE', 'Sender no longer covers full advisory scope');
  if (scope.left.has(d.user_id))
    throw new AppError(409, LEFT_AUDIENCE, 'The resident left every audience this advisory targets before it was sent');
  const account = scope.eligible.find((a) => a.user_id === d.user_id)!;
  const to = d.channel === 'sms' ? normalizeMobile(account.mobile ?? '') : null;
  if (d.channel === 'sms' && !to)
    throw new AppError(409, 'SMS_NO_VALID_NUMBER', 'The resident has no valid PH mobile number on their profile now');
  if (
    d.channel === 'push' &&
    (scope.templatePaused || !scope.deviceUsers.has(d.user_id) || (advisory.content.level !== 'danger' && scope.muted.has(d.user_id)))
  )
    throw new AppError(409, 'ADVISORY_CHANNEL_SUPPRESSED', 'Current channel/contact/preference/template does not permit send');
  return { advisory, to };
}
/**
 * Credit protection (BE-17): counts this text's SMS parts against today's (Manila) total and records them, inside the
 * claim's unit of work, so a part is counted once per claimed attempt. False, and nothing recorded, past the cap. A
 * transport without an SMS policy (the sandbox) has no cap.
 */
async function withinDailyCap(tx: RepositoryFactory, transport: Deps['alertTransport'], text: string, now: Date) {
  if (!transport.smsPolicy) return true;
  const day = manilaDate(now),
    parts = smsParts(text);
  const repo = tx.repo(C.systemSettings);
  const row = await repo.findOne({ key: SMS_DAILY_USAGE_SETTING });
  const value = row?.value as { day?: unknown; parts?: unknown } | undefined;
  const used = value?.day === day && typeof value.parts === 'number' ? value.parts : 0;
  if (used + parts > transport.smsPolicy.dailyPartCap) return false;
  if (row) await repo.update(row.id, { value: { day, parts: used + parts } }, row.version);
  else await repo.insert({ key: SMS_DAILY_USAGE_SETTING, value: { day, parts } });
  return true;
}
/**
 * Staff notices (owner, 27 Nov 2026): once every attempt of one send (or retry) has an outcome, the staff member who
 * sent it hears how many could not be delivered (failed, or stopped before the provider call). Rows that were never
 * meant to go (a resident who left the audience, a shared number texted once) do not count; an unknown outcome is not a
 * failure. Nothing when all went through. Once per send: the key is the advisory and the send's start time.
 */
async function noticeUndelivered(tx: RepositoryFactory, d: AlertDeliveryRow) {
  const batch = (await tx.repo(C.alertDeliveries).find({ where: { advisory_id: d.advisory_id } })).filter(
    (x) => x.attempt_started_at === d.attempt_started_at && x.requested_by_user_id === d.requested_by_user_id,
  );
  if (batch.some((x) => x.state === 'queued' || x.state === 'sending')) return;
  const failed = batch.filter(
    (x) => x.state === 'failed' || (x.state === 'cancelled' && x.error !== LEFT_AUDIENCE && x.error !== SHARED_PHONE),
  ).length;
  if (!failed) return;
  const advisory = await tx.repo(C.alertAdvisories).get(d.advisory_id);
  await notifyStaff(tx, [d.requested_by_user_id], {
    category: 'advisories',
    level: 'warning',
    title: `${failed} ${failed === 1 ? 'message' : 'messages'} could not be delivered`,
    detail: `${advisory ? `“${advisory.content.title}” · ` : ''}${batch.length - failed} of ${batch.length} went through. Check the attempts and retry the safe ones.`,
    link: `/sakuna/advisories-and-alerts/review/${d.advisory_id}`,
    link_label: 'Open the advisory',
    key: `advisory:${d.advisory_id}:undelivered:${d.attempt_started_at}`,
  });
}
const inFlight = new WeakMap<Deps, Set<string>>();
export async function processDelivery(deps: Deps, id: string, attempt: string) {
  const key = id + ':' + attempt;
  let active = inFlight.get(deps);
  if (!active) {
    active = new Set();
    inFlight.set(deps, active);
  }
  if (active.has(key)) return;
  active.add(key);
  try {
    await issueDelivery(deps, id, attempt);
  } finally {
    active.delete(key);
  }
}
async function issueDelivery(deps: Deps, id: string, attempt: string) {
  const claim = await deps.store.run(async (tx) => {
    const d = await tx.repo(C.alertDeliveries).get(id);
    if (!d || d.attempt_id !== attempt || !['queued', 'sending'].includes(d.state)) return null;
    if (d.state === 'sending') {
      const interrupted = await change(
        tx,
        d,
        { state: 'unknown', retry_eligible: false, error: 'Interrupted attempt; reconcile provider receipt, never blindly resend' },
        deps.clock.now().toISOString(),
        'interrupted',
      );
      await noticeUndelivered(tx, interrupted);
      return null;
    }
    try {
      const { advisory: a, to } = await currentAuthorization(deps, tx, d);
      if (deps.alertTransport.kind === 'unavailable' || deps.alertTransport.kind !== d.provider)
        throw new AppError(503, 'ADVISORY_PROVIDER_UNAVAILABLE', 'Transport unavailable before claim');
      const text = d.channel === 'push' ? a.content.push_text : a.content.sms_text;
      if (d.channel === 'sms' && !(await withinDailyCap(tx, deps.alertTransport, text, deps.clock.now()))) {
        const capped = await change(
          tx,
          d,
          { state: 'failed', retry_eligible: true, error: 'SMS_DAILY_CAP_REACHED' },
          deps.clock.now().toISOString(),
          'daily_cap',
        );
        await noticeUndelivered(tx, capped);
        return null;
      }
      await change(tx, d, { state: 'sending' }, deps.clock.now().toISOString(), 'claim');
      return { delivery: d, text, to };
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const cancelled = await change(
        tx,
        d,
        { state: 'cancelled', retry_eligible: false, error: error.code },
        deps.clock.now().toISOString(),
        'cancel_before_send',
      );
      await noticeUndelivered(tx, cancelled);
      return null;
    }
  });
  if (!claim) return;
  let result: { state: 'provider_accepted' | 'failed' | 'unknown'; provider_ref: string | null; error: string | null; retry_safe: boolean };
  try {
    result = await boundedSend(deps, claim.delivery, claim.text, claim.to);
    if (result.state === 'provider_accepted' && !result.provider_ref)
      result = { state: 'unknown', provider_ref: null, error: 'Provider acceptance reference missing', retry_safe: false };
  } catch {
    result = {
      state: 'unknown',
      provider_ref: null,
      error: 'Provider outcome uncertain; await authenticated receipt/reconciliation',
      retry_safe: false,
    };
  }
  await deps.store.run(async (tx) => {
    const d = await tx.repo(C.alertDeliveries).require(id);
    if (d.attempt_id !== attempt || d.state !== 'sending') return;
    const settled = await change(
      tx,
      d,
      {
        state: result.state,
        provider_ref: result.provider_ref,
        error: result.error,
        retry_eligible: result.state === 'failed' && result.retry_safe,
        accepted_at: result.state === 'provider_accepted' ? deps.clock.now().toISOString() : null,
      },
      deps.clock.now().toISOString(),
      'provider_result',
    );
    await noticeUndelivered(tx, settled);
  });
}
async function boundedSend(deps: Deps, d: AlertDeliveryRow, text: string, to: string | null) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.alertTransport.send({
        channel: d.channel,
        user_id: d.user_id,
        idempotency_key: d.idempotency_key,
        text,
        advisory_id: d.advisory_id,
        content_revision: d.content_revision,
        to,
      }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Provider transport timeout')), 15000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/**
 * Marks attempts stuck in `sending` for 5 minutes as unknown. Round 2 item 8: in batches until none is left (it used to
 * look at the first 1,001 `sending` rows only, so a larger backlog stayed stuck); each batch is its own short unit.
 */
export async function recoverSending(deps: Deps, batch = 500) {
  const cutoff = deps.clock.now().getTime() - 5 * 60000,
    before = new Date(cutoff + 1).toISOString();
  for (;;) {
    const n = await deps.store.run(async (tx) => {
      const rows = await tx
        .repo(C.alertDeliveries)
        .find({ where: { state: 'sending' }, range: { field: 'updated_at', lt: before }, limit: batch });
      // One staff notice check per send these rows belong to (not one per row).
      const sends = new Map<string, AlertDeliveryRow>();
      for (const d of rows) {
        const saved = await change(
          tx,
          d,
          { state: 'unknown', retry_eligible: false, error: 'Interrupted attempt requires provider reconciliation' },
          deps.clock.now().toISOString(),
          'recovery',
        );
        sends.set(`${saved.advisory_id}|${saved.attempt_started_at}|${saved.requested_by_user_id}`, saved);
      }
      for (const saved of sends.values()) await noticeUndelivered(tx, saved);
      return rows.length;
    });
    if (n < batch) return;
  }
}
export async function receipt(deps: Deps, raw: string, headers: Record<string, unknown>) {
  if (deps.alertTransport.kind !== 'sandbox')
    throw new AppError(503, 'ADVISORY_PROVIDER_UNAVAILABLE', 'No configured authenticated sandbox receipt source');
  const signature = typeof headers['x-alert-signature'] === 'string' ? headers['x-alert-signature'] : '';
  const timestamp = typeof headers['x-alert-timestamp'] === 'string' ? headers['x-alert-timestamp'] : '';
  if (!deps.alertTransport.verifyReceipt({ payload: Buffer.from(raw), signature, timestamp, now: deps.clock.now() }))
    throw new AppError(401, 'INVALID_ADVISORY_RECEIPT_SIGNATURE', 'Invalid or stale raw-byte receipt signature');
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new AppError(400, 'INVALID_ADVISORY_RECEIPT', 'Receipt must be valid JSON');
  }
  const parsed = ReceiptInput.safeParse(decoded);
  if (!parsed.success) throw new AppError(400, 'INVALID_ADVISORY_RECEIPT', 'Receipt fields invalid');
  const body = { ...parsed.data, occurred_at: new Date(parsed.data.occurred_at).toISOString() };
  if (body.state !== 'failed' && body.retry_safe)
    throw new AppError(400, 'INVALID_ADVISORY_RECEIPT', 'Only explicit no-delivery failures may attest safe retry');
  const digest = hash(raw);
  return deps.store.run(async (tx) => {
    const prior = await tx.repo(C.alertReceipts).findOne({ provider: 'sandbox', event_id: body.event_id });
    if (prior) {
      if (prior.payload_hash !== digest)
        throw new AppError(
          409,
          'ADVISORY_RECEIPT_REPLAY_CONFLICT',
          'This delivery receipt was already recorded with different details. It was not changed.',
        );
      return { received: true, duplicate: true, applied: prior.applied };
    }
    const d = await tx.repo(C.alertDeliveries).require(body.delivery_id);
    const at = deps.clock.now().toISOString();
    if (body.occurred_at > at || body.occurred_at < (body.attempt_id === d.attempt_id ? d.attempt_started_at : d.created_at))
      throw new AppError(400, 'INVALID_ADVISORY_RECEIPT_TIME', 'Receipt cannot predate attempt or be future dated');
    let applied = true;
    let reason = 'current_attempt';
    if (body.attempt_id !== d.attempt_id) {
      applied = false;
      reason = 'historical_attempt';
    } else if (d.provider_ref && d.provider_ref !== body.provider_ref) {
      applied = false;
      reason = 'provider_reference_mismatch';
    } else if (['queued', 'cancelled'].includes(d.state)) {
      applied = false;
      reason = 'attempt_not_issued_or_cancelled';
    } else if (d.state === 'provider_delivered' || (d.last_receipt_at && body.occurred_at < d.last_receipt_at)) {
      applied = false;
      reason = 'nonregressing_or_older_receipt';
    } else if (body.state === 'provider_accepted' && d.state === 'failed') {
      applied = false;
      reason = 'acceptance_does_not_erase_failure';
    }
    if (applied)
      await change(
        tx,
        d,
        {
          state: body.state,
          provider_ref: body.provider_ref,
          last_receipt_at: body.occurred_at,
          error: body.error,
          retry_eligible: body.state === 'failed' && body.retry_safe,
          accepted_at: d.accepted_at ?? body.occurred_at,
          delivered_at: body.state === 'provider_delivered' ? body.occurred_at : d.delivered_at,
        },
        at,
        'signed_receipt',
      );
    await tx.repo(C.alertReceipts).insert({
      provider: 'sandbox',
      event_id: body.event_id,
      payload_hash: digest,
      delivery_id: body.delivery_id,
      attempt_id: body.attempt_id,
      provider_ref: body.provider_ref,
      state: body.state,
      occurred_at: body.occurred_at,
      recorded_at: at,
      error: body.error,
      retry_safe: body.retry_safe,
      applied,
      reason,
    });
    return { received: true, duplicate: false, applied };
  });
}
