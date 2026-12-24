import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { Deps } from '../../container.ts';
import { C, type AlertDeliveryRow, type AlertRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory, RowData } from '../../ports/repository.ts';
import { assertCan, assertSub, loadPerson } from '../access/service.ts';
import { assertVersion } from '../audit/no-change.ts';
import { officeAllowed, scoped } from './access.ts';
import { change, cancelWaiting, historyOf, WITHDRAWN } from './attempts.ts';
import { sendTargets, standing } from './audience.ts';
import { record, remember, replay } from './service.ts';
import { ReceiptInput, type Send } from './schemas.ts';
import { hash } from '../damage/service.ts';
import { smsParts } from '../../ports/alerts.ts';
import { normalizeMobile } from '../../ports/auth.ts';
import { manilaDate } from '../../lib/time.ts';
import { notifyStaff } from '../staff-notices/service.ts';
/** BE-17: SMS parts sent per Manila day, against the provider's `smsPolicy.dailyPartCap` (system setting, one row). */
export const SMS_DAILY_USAGE_SETTING = 'sms_daily_usage';
/** Messages given to the provider in its current window, against the transport's `smsPace` (system setting, one row). */
const SMS_PACE_SETTING = 'sms_pace';
/** Messages of one send claimed, sent and settled together. */
const SEND_TOGETHER = 10;
/** Such batches in one job, before it queues the next one: other jobs (inbox notices, pushes) get their turn in between. */
const BATCHES_PER_JOB = 10;
/** Attempts of one send written together, and the most its reply names: each lot is a unit of its own, so other saves go in between. */
const WRITE_TOGETHER = 200;
/** The job that writes the attempts of a send after its first WRITE_TOGETHER. */
export const WRITE_ATTEMPTS_JOB = 'alert.attempts.write';
const DISPATCH_JOB = 'alert.dispatch';
/** The `error` of a text the day's limit stopped: nothing was sent, and a later send takes it up again. */
const DAILY_CAP = 'SMS_DAILY_CAP_REACHED';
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
function sendNote(provider: string, queued: number, skipped: Record<string, number>, over: number) {
  const rest = skipNote(skipped);
  const limit = over ? `; over the day's SMS limit: ${over}` : '';
  return `${queued} attempt${queued === 1 ? '' : 's'} queued through ${provider}${rest ? '; not sent: ' + rest : ''}${limit}. Provider delivery remains unproven.`;
}
/** What a send reads of the attempts already made: enough to skip, retry or reuse one, without their whole records. */
const EARLIER_FIELDS = [
  'id',
  'version',
  'user_id',
  'channel',
  'state',
  'error',
  'retry_eligible',
  'attempt_number',
  'shared_with',
] as const;
type Earlier = Pick<AlertDeliveryRow, (typeof EARLIER_FIELDS)[number]>;
type Channel = AlertDeliveryRow['channel'];
/**
 * Nothing of this attempt was ever sent: it was cancelled before the provider was called (its sender lost access partway,
 * the resident had no number then or had left the audience, another with the same number was texted), or the day's SMS limit
 * stopped it.
 */
const neverSent = (d: Earlier) => d.state === 'cancelled' || (d.state === 'failed' && d.error === DAILY_CAP);
/**
 * Whether a new send takes this earlier attempt up again: one that was never sent, unless its advisory was withdrawn or
 * replaced. One left out for a shared number goes by the attempt of the resident chosen instead: that one may have left the
 * audience before it was sent, and the phone was then never texted. Any other failure is retried by name (`/retry`).
 */
function takenUp(d: Earlier, textOf: (userId: string) => Earlier | undefined) {
  const seen = new Set<string>();
  let at: Earlier | undefined = d;
  while (at?.error === SHARED_PHONE && !seen.has(at.id)) {
    seen.add(at.id);
    at = at.shared_with ? textOf(at.shared_with) : undefined;
  }
  return !!at && at.error !== SHARED_PHONE && at.error !== WITHDRAWN && neverSent(at);
}

/** What the attempts of one send have in common. */
interface Sending extends Pick<
  AlertDeliveryRow,
  | 'advisory_id'
  | 'office_id'
  | 'content_revision'
  | 'audience_fingerprint'
  | 'provider'
  | 'attempt_started_at'
  | 'requested_by_user_id'
  | 'acting_person_id'
> {
  action: 'queued' | 'retry_queued';
}
/** One attempt a send makes: a message to queue, or the record of one that is not sent and why. */
interface Planned {
  user_id: string;
  channel: Channel;
  as: 'queued' | 'shared_phone' | 'left_audience';
  /** For `shared_phone`: the resident whose text is for this number too. */
  shared_with?: string;
  /** The attempt it takes up again, as it was when this send was planned. */
  old: Pick<Earlier, 'id' | 'version' | 'attempt_number'> | null;
}
/** What the job that writes the rest of a send's attempts is given. */
export interface AttemptsPage {
  send: Sending;
  planned: Planned[];
}
/**
 * Who a send of this advisory (or a retry of `retryIds`) goes to, whom it only records and why, and how many it leaves
 * out: everyone the advisory reached gets an attempt, however many they are. It writes nothing.
 */
async function planSend(tx: RepositoryFactory, a: AlertRow, at: string, chosen: readonly Channel[], retryIds?: readonly string[]) {
  const scope = await sendTargets(tx, a, at);
  const prior = await tx
    .repo(C.alertDeliveries)
    .project({ where: { advisory_id: a.id, content_revision: a.content_revision } }, EARLIER_FIELDS);
  const eligible = new Map(scope.eligible.map((account) => [account.user_id, account]));
  const selected = retryIds ? prior.filter((d) => retryIds.includes(d.id)) : [];
  if (
    retryIds &&
    (selected.length !== retryIds.length ||
      new Set(retryIds).size !== retryIds.length ||
      selected.some((d) => d.state !== 'failed' || !d.retry_eligible || !chosen.includes(d.channel)))
  )
    throw new AppError(
      409,
      'ADVISORY_RETRY_UNSAFE',
      'Retry only explicit failed eligible attempts from the current revision; unknown/sending/accepted/delivered are not blind retries',
    );
  /** The first attempt of this revision for each resident and channel. */
  const attempted = new Map<string, Earlier>();
  for (const d of prior) {
    const key = `${d.channel}:${d.user_id}`;
    if (!attempted.has(key)) attempted.set(key, d);
  }
  const skipped: Record<string, number> = {};
  const skip = (key: string) => {
    skipped[key] = (skipped[key] ?? 0) + 1;
  };
  const targets: Array<{ user_id: string; channel: Channel; old: Earlier | null }> = retryIds
    ? selected.map((d) => ({ user_id: d.user_id, channel: d.channel, old: d }))
    : scope.eligible.flatMap(({ user_id }) => chosen.map((channel) => ({ user_id, channel, old: null })));
  const planned: Planned[] = [];
  const plan = (t: (typeof targets)[number], as: Planned['as'], shared_with?: string) =>
    planned.push({
      user_id: t.user_id,
      channel: t.channel,
      as,
      ...(shared_with ? { shared_with } : {}),
      // A resident left out for a shared number was not tried yet: theirs is the first attempt.
      old: t.old && { id: t.old.id, version: t.old.version, attempt_number: t.old.error === SHARED_PHONE ? 0 : t.old.attempt_number },
    });
  // BE-24 (owner, 19 Nov 2026): residents may share a phone (family phones), but one advisory never texts a number twice.
  // `texted` holds each normalised number already given an SMS attempt for this revision, with the resident it is recorded
  // against: earlier sends first (those never sent texted nobody), then this one in audience order. A later resident with
  // the same number gets a `shared_phone` row (cancelled, never queued, no credit used) so the delivery log names them.
  const texted = new Map<string, string>();
  const went = prior.filter((d) => d.channel === 'sms' && !neverSent(d));
  // Someone texted before may have no working account now; their phone was texted all the same.
  const gone = went.filter((d) => !eligible.has(d.user_id)).map((d) => d.user_id);
  const accountsGone = gone.length ? await tx.repo(C.residentAccounts).project({ in: { user_id: gone } }, ['user_id', 'mobile']) : [];
  const goneMobile = new Map(accountsGone.map((x) => [x.user_id, x.mobile]));
  for (const d of went) {
    const n = normalizeMobile(eligible.get(d.user_id)?.mobile ?? goneMobile.get(d.user_id) ?? '');
    if (n && !texted.has(n)) texted.set(n, d.user_id);
  }
  for (const t of targets) {
    const account = eligible.get(t.user_id);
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
    if (t.channel === 'push' && !scope.deviceUsers.has(t.user_id)) {
      skip('missing_device');
      continue;
    }
    if (t.channel === 'push' && a.content.level !== 'danger' && scope.muted.has(t.user_id)) {
      skip('preference_suppressed');
      continue;
    }
    // Owner, 19 Nov 2026: a recipient who has since left every targeted audience keeps the advisory in the app but is not
    // texted (or pushed) again: a `left_audience` row (cancelled, never queued) names them. Rejoining reuses that row.
    const earlier = retryIds ? undefined : attempted.get(`${t.channel}:${t.user_id}`);
    if (scope.left.has(t.user_id)) {
      skip('left_audience');
      if (!earlier && !t.old) plan(t, 'left_audience');
      continue;
    }
    if (earlier && takenUp(earlier, (user) => attempted.get(`sms:${user}`))) t.old = earlier;
    else if (earlier) {
      skip(earlier.error === SHARED_PHONE ? 'shared_phone' : 'already_has_attempt');
      continue;
    }
    const number = t.channel === 'sms' ? normalizeMobile(account.mobile ?? '') : null;
    const holder = number ? texted.get(number) : undefined;
    if (number && holder && holder !== t.user_id) {
      skip('shared_phone');
      // Recorded once for each resident chosen; a retry leaves its own record as it is.
      if (!retryIds && !(earlier?.error === SHARED_PHONE && earlier.shared_with === holder)) plan(t, 'shared_phone', holder);
      continue;
    }
    if (number) texted.set(number, t.user_id);
    plan(t, 'queued');
  }
  return { planned, skipped, queued: planned.filter((p) => p.as === 'queued') };
}
/** Writes these attempts of a send, each with its first history entry, and answers them in the same order. */
async function writeAttempts(tx: RepositoryFactory, { action, ...send }: Sending, planned: readonly Planned[]) {
  const repo = tx.repo(C.alertDeliveries);
  const key = `alert:${send.advisory_id}:${send.content_revision}`;
  const rows = planned.map((p): RowData<AlertDeliveryRow> => {
    const attempt = randomUUID();
    return {
      ...send,
      user_id: p.user_id,
      channel: p.channel,
      attempt_id: attempt,
      provider_ref: null,
      accepted_at: null,
      delivered_at: null,
      retry_eligible: false,
      last_receipt_at: null,
      shared_with: p.shared_with ?? null,
      ...(p.as === 'queued'
        ? {
            state: 'queued' as const,
            error: null,
            attempt_number: (p.old?.attempt_number ?? 0) + 1,
            idempotency_key: `${key}:${attempt}`,
          }
        : p.as === 'shared_phone'
          ? { state: 'cancelled' as const, error: SHARED_PHONE, attempt_number: 1, idempotency_key: `${key}:shared:${p.user_id}` }
          : {
              state: 'cancelled' as const,
              error: LEFT_AUDIENCE,
              attempt_number: 0,
              idempotency_key: `${key}:left:${p.channel}:${p.user_id}`,
            }),
    };
  });
  const added = await repo.insertMany(rows.filter((_, i) => !planned[i]!.old));
  const saved: AlertDeliveryRow[] = [];
  let next = 0;
  for (const [i, data] of rows.entries()) {
    const { old } = planned[i]!;
    saved.push(old ? await repo.update(old.id, data, old.version) : added[next++]!);
  }
  await tx
    .repo(C.alertDeliveryHistory)
    .insertMany(saved.map((row, i) => historyOf(row, send.attempt_started_at, planned[i]!.as === 'queued' ? action : planned[i]!.as)));
  return saved;
}
/**
 * Job WRITE_ATTEMPTS_JOB: the next WRITE_TOGETHER attempts of a send. Run again, it writes nothing twice: a resident whose
 * attempt is not as the send found it is left alone. Nothing is written for an advisory that was withdrawn, replaced or
 * changed meanwhile.
 */
export async function writeAttemptsPage(deps: Deps, { send, planned }: AttemptsPage, jobId: string) {
  await deps.store.run(async (tx) => {
    const a = await tx.repo(C.alertAdvisories).get(send.advisory_id);
    if (!a || a.state !== 'Published' || a.content_revision !== send.content_revision) return;
    const there = await tx
      .repo(C.alertDeliveries)
      .project(
        { where: { advisory_id: a.id, content_revision: a.content_revision }, in: { user_id: planned.map((p) => p.user_id) } },
        EARLIER_FIELDS,
      );
    const version = new Map(there.map((d) => [`${d.channel}:${d.user_id}`, d.version]));
    const written = await writeAttempts(
      tx,
      send,
      planned.filter((p) => version.get(`${p.channel}:${p.user_id}`) === p.old?.version),
    );
    // None of these may be a message to send, with the others all dealt with already.
    if (written[0]) await noticeUndelivered(deps, tx, written[0], jobId);
  });
  await resumeSending(deps);
}
interface SendResult {
  advisory_version: number;
  queued_count: number;
  over_daily_limit_count: number;
  deliveries: AlertDeliveryRow[];
  skipped: Record<string, number>;
}
/**
 * Sends a published advisory, or tries `retryIds` again. The first WRITE_TOGETHER attempts are written with the command,
 * the rest by jobs, and it answers how many there are: a town's worth was built, saved and returned whole while every
 * other save waited (second reader, 25 Dec 2026).
 */
export async function send(
  req: FastifyRequest,
  tx: RepositoryFactory,
  id: string,
  body: z.infer<typeof Send>,
  retryIds?: string[],
): Promise<SendResult> {
  const { ctx, advisory: a } = await scoped(req, tx, id, 'Send advisory');
  const prior = await replay<Omit<SendResult, 'queued_count' | 'over_daily_limit_count'> & Partial<SendResult>>(
    req,
    tx,
    ctx,
    body.client_uuid,
    { action: retryIds ? 'retry' : 'send', id, body, retryIds },
    'deliveries',
  );
  // A reply saved before these counts names every attempt it queued.
  if ('result' in prior) return { queued_count: prior.result.deliveries.length, over_daily_limit_count: 0, ...prior.result };
  if (ctx.viewingAs)
    throw new AppError(
      403,
      'ACTUAL_ADVISORY_SENDER_REQUIRED',
      'Sending this advisory needs the signed-in sender, not someone viewed as. Sign in as yourself and send it again.',
    );
  assertVersion('alert_advisory', a, body.expected_version);
  const now = req.server.deps.clock.now(),
    at = now.toISOString();
  const { fingerprint, approved } = await standing(tx, a, at);
  if (a.state !== 'Published' || !approved || !fingerprint || a.content.issued_at > at || a.content.expires_at <= at)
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
  const { planned, skipped, queued } = await planSend(tx, a, at, body.channels, retryIds);
  if (!queued.length)
    throw new AppError(
      409,
      'ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS',
      `Nothing new to send${Object.keys(skipped).length ? ': ' + skipNote(skipped) : ''}. Check the audience, the channel and earlier attempts.`,
      skipped,
    );
  const texts = queued.filter((p) => p.channel === 'sms').length;
  const left = texts ? (await smsAllowance(tx, transport, a, now)).texts_left_today : null;
  const over = left === null ? 0 : Math.max(0, texts - left);
  const sending: Sending = {
    action: retryIds ? 'retry_queued' : 'queued',
    advisory_id: id,
    office_id: a.office_id,
    content_revision: a.content_revision,
    audience_fingerprint: fingerprint,
    provider,
    attempt_started_at: at,
    requested_by_user_id: ctx.user.id,
    acting_person_id: ctx.person.id,
  };
  const first = await writeAttempts(tx, sending, planned.slice(0, WRITE_TOGETHER));
  const { jobs } = req.server.deps;
  for (let from = WRITE_TOGETHER, page = 1; from < planned.length; from += WRITE_TOGETHER, page++) {
    const rest: AttemptsPage = { send: sending, planned: planned.slice(from, from + WRITE_TOGETHER) };
    await jobs.enqueue(WRITE_ATTEMPTS_JOB, { ...rest }, { key: `alert-attempts:${id}:${a.version}:${page}`, tx, maxAttempts: 12 });
  }
  await queueDispatch(req.server.deps, { key: `alert-send:${id}:${a.version}`, tx });
  const updated = await tx.repo(C.alertAdvisories).update(id, {}, a.version);
  await record(req, tx, updated, retryIds ? 'retry' : 'send', sendNote(provider, queued.length, skipped, over), ctx);
  const result: SendResult = {
    advisory_version: updated.version,
    queued_count: queued.length,
    over_daily_limit_count: over,
    deliveries: first.filter((row) => row.state === 'queued'),
    skipped,
  };
  await remember(req, tx, ctx, body.client_uuid, prior.digest, 'deliveries', result);
  return result;
}
/**
 * What sending this advisory by SMS would take now, for the send form: the texts it needs (one a phone number, only those
 * not sent yet) against the texts of this length the day's limit still allows.
 */
export async function smsNeeds(deps: Pick<Deps, 'alertTransport' | 'clock'>, tx: RepositoryFactory, a: AlertRow) {
  const now = deps.clock.now();
  const { queued } = await planSend(tx, a, now.toISOString(), ['sms']);
  return { texts_needed: queued.length, ...(await smsAllowance(tx, deps.alertTransport, a, now)) };
}
/**
 * Rechecks, right before the provider is called, everything a send was allowed on: the sender, the advisory and its
 * approval. `d` stands for the messages of one send, all for `userIds`; `recipient` then checks one of them and answers
 * the number to text. Whatever no longer holds is thrown as an AppError.
 */
async function currentAuthorization(deps: Deps, tx: RepositoryFactory, d: AlertDeliveryRow, userIds: readonly string[]) {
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
  const { fingerprint, approved } = await standing(tx, advisory, at);
  const changed = () => new AppError(409, 'ADVISORY_SEND_DEPENDENCY_CHANGED', 'Current publication/targeting changed before provider call');
  if (
    advisory.state !== 'Published' ||
    !approved ||
    advisory.content_revision !== d.content_revision ||
    fingerprint !== d.audience_fingerprint ||
    advisory.content.issued_at > at ||
    advisory.content.expires_at <= at
  )
    throw changed();
  const areas = await tx.repo(C.alertAreas).find({ where: { advisory_id: advisory.id } });
  const bs = await tx.repo(C.barangays).find({ in: { id: areas.map((a) => a.barangay_id) } });
  if (person.scope !== 'lgu' && bs.some((b) => !person.scope.includes(b.name)))
    throw new AppError(403, 'OUT_OF_SCOPE', 'Sender no longer covers full advisory scope');
  if (deps.alertTransport.kind === 'unavailable' || deps.alertTransport.kind !== d.provider)
    throw new AppError(503, 'ADVISORY_PROVIDER_UNAVAILABLE', 'Transport unavailable before claim');
  const scope = await sendTargets(tx, advisory, at, userIds);
  const accounts = new Map(scope.eligible.map((a) => [a.user_id, a]));
  const recipient = ({ user_id, channel }: AlertDeliveryRow) => {
    const account = accounts.get(user_id);
    if (!account) throw changed();
    if (scope.left.has(user_id))
      throw new AppError(409, LEFT_AUDIENCE, 'The resident left every audience this advisory targets before it was sent');
    const to = channel === 'sms' ? normalizeMobile(account.mobile ?? '') : null;
    if (channel === 'sms' && !to)
      throw new AppError(409, 'SMS_NO_VALID_NUMBER', 'The resident has no valid PH mobile number on their profile now');
    if (
      channel === 'push' &&
      (scope.templatePaused || !scope.deviceUsers.has(user_id) || (advisory.content.level !== 'danger' && scope.muted.has(user_id)))
    )
      throw new AppError(409, 'ADVISORY_CHANNEL_SUPPRESSED', 'Current channel/contact/preference/template does not permit send');
    return to;
  };
  return { advisory, recipient };
}
/** SMS parts already counted against this Manila day's limit. */
const partsUsed = (value: unknown, day: string) => {
  const v = value as { day?: unknown; parts?: unknown } | undefined;
  return v?.day === day && typeof v.parts === 'number' ? v.parts : 0;
};
/**
 * Credit protection (BE-17): counts this text's SMS parts against today's (Manila) total and records them, inside the
 * claim's unit of work, so a part is counted once per claimed attempt. False, and nothing recorded, past the cap. A
 * transport without an SMS policy (the sandbox) has no cap.
 */
async function withinDailyCap(tx: RepositoryFactory, transport: Deps['alertTransport'], text: string, now: Date) {
  if (!transport.smsPolicy) return true;
  const day = manilaDate(now);
  const repo = tx.repo(C.systemSettings);
  const row = await repo.findOne({ key: SMS_DAILY_USAGE_SETTING });
  const parts = partsUsed(row?.value, day) + smsParts(text);
  if (parts > transport.smsPolicy.dailyPartCap) return false;
  if (row) await repo.update(row.id, { value: { day, parts } }, row.version);
  else await repo.insert({ key: SMS_DAILY_USAGE_SETTING, value: { day, parts } });
  return true;
}
const isOver = (a: AlertRow) => ['Withdrawn', 'Superseded'].includes(a.state);
const isDanger = (a: AlertRow) => a.content.level === 'danger';
/** The advisories with messages of this kind waiting, and how many each has: counted, no message is read. */
async function waitingFor(tx: RepositoryFactory, kind: { channel?: Channel } = {}) {
  const counts = await tx.repo(C.alertDeliveries).countBy('advisory_id', { where: { state: 'queued', ...kind } });
  const rows = await tx.repo(C.alertAdvisories).find({ in: { id: Object.keys(counts) } });
  return rows.map((advisory) => ({ advisory, waiting: counts[advisory.id] ?? 0 }));
}
/**
 * How many texts as long as this advisory's the day's limit allows, and how many are left of it once the texts that go
 * before it have gone (danger-level advisories first). Null: the provider has no daily limit.
 */
async function smsAllowance(tx: RepositoryFactory, transport: Deps['alertTransport'], a: AlertRow, now: Date) {
  const parts_per_text = smsParts(a.content.sms_text),
    cap = transport.smsPolicy?.dailyPartCap;
  if (cap === undefined) return { parts_per_text, daily_limit: null, texts_left_today: null };
  const usage = await tx.repo(C.systemSettings).findOne({ key: SMS_DAILY_USAGE_SETTING });
  const before = (await waitingFor(tx, { channel: 'sms' }))
    .filter((x) => !isOver(x.advisory) && (isDanger(x.advisory) || !isDanger(a)))
    .reduce((n, x) => n + x.waiting * smsParts(x.advisory.content.sms_text), 0);
  const left = cap - partsUsed(usage?.value, manilaDate(now)) - before;
  return {
    parts_per_text,
    daily_limit: Math.floor(cap / parts_per_text),
    texts_left_today: Math.max(0, Math.floor(left / parts_per_text)),
  };
}
/**
 * The provider's rate limit (`smsPace`): how many messages may still go in the current window and when the next one opens;
 * `take` records what was given to the provider. All advisories share the one window, in the claim's unit of work.
 */
async function sendingRoom(tx: RepositoryFactory, transport: Deps['alertTransport'], now: Date) {
  const pace = transport.smsPace;
  if (!pace) return { calls: Infinity, opensAt: now, take: async () => {} };
  const repo = tx.repo(C.systemSettings);
  const row = await repo.findOne({ key: SMS_PACE_SETTING });
  const value = row?.value as { from?: unknown; calls?: unknown } | undefined;
  const from = typeof value?.from === 'string' ? Date.parse(value.from) : NaN;
  const current = from <= now.getTime() && now.getTime() < from + pace.seconds * 1000;
  const start = current ? from : now.getTime();
  const used = current && typeof value?.calls === 'number' ? value.calls : 0;
  return {
    calls: Math.max(0, pace.calls - used),
    opensAt: new Date(start + pace.seconds * 1000),
    take: async (calls: number) => {
      const next = { from: new Date(start).toISOString(), calls: used + calls };
      if (row) await repo.update(row.id, { value: next }, row.version);
      else await repo.insert({ key: SMS_PACE_SETTING, value: next });
    },
  };
}
/**
 * Staff notices (owner, 27 Nov 2026): once every attempt of one send (or retry) has an outcome, the staff member who
 * sent it hears how many could not be delivered (failed, or stopped before the provider call). Rows that were never
 * meant to go (a resident who left the audience, a shared number texted once) do not count; an unknown outcome is not a
 * failure. Nothing when all went through. Once per send: the key is the advisory and the send's start time. Not while a job
 * (other than `writing`, the one that calls this) still has attempts of the send to write.
 */
async function noticeUndelivered(deps: Pick<Deps, 'jobs'>, tx: RepositoryFactory, d: AlertDeliveryRow, writing?: string) {
  const repo = tx.repo(C.alertDeliveries);
  // The attempts of this one send, counted in the store: a send can be as long as the town.
  const send = {
    advisory_id: d.advisory_id,
    attempt_started_at: d.attempt_started_at,
    requested_by_user_id: d.requested_by_user_id,
  };
  for (const state of ['queued', 'sending'] as const) if (await repo.findOne({ ...send, state })) return;
  for (const job of await deps.jobs.unfinished(WRITE_ATTEMPTS_JOB)) {
    const x = (job.payload as unknown as AttemptsPage).send;
    if (job.id !== writing && x.advisory_id === d.advisory_id && x.attempt_started_at === d.attempt_started_at) return;
  }
  const by = await repo.countBy('state', { where: send });
  const neverMeant =
    (await repo.count({ ...send, state: 'cancelled', error: LEFT_AUDIENCE })) +
    (await repo.count({ ...send, state: 'cancelled', error: SHARED_PHONE }));
  const total = Object.values(by).reduce((n, x) => n + x, 0);
  const failed = (by['failed'] ?? 0) + (by['cancelled'] ?? 0) - neverMeant;
  if (!failed) return;
  const capped = await repo.count({ ...send, state: 'failed', error: DAILY_CAP });
  const next = [
    ...(capped
      ? [`${capped} stopped at the day's SMS limit: send the advisory again tomorrow and only the ones that did not go are texted.`]
      : []),
    ...(failed > capped ? ['Check the attempts and retry the safe ones.'] : []),
  ];
  const advisory = await tx.repo(C.alertAdvisories).get(d.advisory_id);
  await notifyStaff(tx, [d.requested_by_user_id], {
    category: 'advisories',
    level: 'warning',
    title: `${failed} ${failed === 1 ? 'message' : 'messages'} could not be delivered`,
    detail: `${advisory ? `“${advisory.content.title}” · ` : ''}${total - failed} of ${total} went through. ${next.join(' ')}`,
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
/** Which messages went out together: one send (or retry) of one revision, by one person. */
const sendKey = (d: AlertDeliveryRow) =>
  [d.requested_by_user_id, d.acting_person_id, d.attempt_started_at, d.content_revision, d.audience_fingerprint].join('|');
/**
 * Queues the job that sends the waiting messages. Jobs are retried: a message is claimed once, whoever claims it. One that
 * keeps failing gives up soon, and `resumeSending` starts another every minute.
 */
const queueDispatch = (deps: Pick<Deps, 'jobs'>, opts: { key?: string; tx?: RepositoryFactory; runAt?: Date } = {}) =>
  deps.jobs.enqueue(DISPATCH_JOB, {}, { ...opts, maxAttempts: 3 });
/**
 * Starts sending again when messages wait and no job is at it (every minute): they waited for ever once the job had failed
 * for good (second reader, 25 Dec 2026).
 */
export async function resumeSending(deps: Deps) {
  if (!(await deps.store.repo(C.alertDeliveries).findOne({ state: 'queued' }))) return;
  if (!(await deps.jobs.unfinished(DISPATCH_JOB)).length) await queueDispatch(deps);
}
/**
 * The order in which waiting messages go, whoever sent them and when: danger-level advisories first ("evacuate now" waited
 * behind a general warning to the whole town), then the oldest advisory. What a withdrawn or replaced one left waiting is
 * only cancelled, which holds nobody up for long.
 */
async function nextAdvisory(deps: Deps, stuck: ReadonlyMap<string, unknown>) {
  const rank = (a: AlertRow) => (isOver(a) ? 1 : isDanger(a) ? 0 : 2);
  const rows = (await waitingFor(deps.store)).map((x) => x.advisory).filter((a) => !stuck.has(a.id));
  const place = (a: AlertRow) => `${rank(a)}|${a.published_at ?? ''}|${a.id}`;
  return rows.sort((a, b) => (place(a) < place(b) ? -1 : 1))[0];
}
/**
 * Sends the waiting messages of every advisory, SEND_TOGETHER at a time, until none is left or the provider's rate limit is
 * reached. It takes only messages still `queued`, and each is marked `sending` before the provider is called, so a job that
 * runs again, or two at once, never sends one twice; one interrupted in between becomes `unknown` (recoverSending), never
 * sent again blindly. An advisory whose messages can't be dealt with does not hold up the others.
 */
export async function dispatchDeliveries(deps: Deps) {
  const stuck = new Map<string, unknown>();
  let current: AlertRow | undefined;
  for (let i = 0; i < BATCHES_PER_JOB; i++) {
    current ??= await nextAdvisory(deps, stuck);
    if (!current) {
      if (stuck.size) throw [...stuck.values()][0];
      return;
    }
    const { id } = current;
    try {
      const { taken, resumeAt } = await sendSome(deps, id);
      if (resumeAt) {
        // Whichever job reaches the limit asks for the same next one.
        await queueDispatch(deps, { runAt: resumeAt, key: `${DISPATCH_JOB}@${resumeAt.toISOString()}` });
        return;
      }
      if (!taken) current = undefined;
    } catch (error) {
      stuck.set(id, error);
      current = undefined;
    }
  }
  await queueDispatch(deps);
}
/** The next batch of one advisory's messages: sent, or cancelled when it has been withdrawn or replaced. */
async function sendSome(deps: Deps, advisoryId: string) {
  if (isOver(await deps.store.repo(C.alertAdvisories).require(advisoryId)))
    return {
      taken: await deps.store.run((tx) => cancelWaiting(tx, advisoryId, deps.clock.now().toISOString())),
      resumeAt: null,
    };
  return issueDeliveries(deps, (tx) =>
    tx.repo(C.alertDeliveries).find({ where: { advisory_id: advisoryId, state: 'queued' }, limit: SEND_TOGETHER }),
  );
}
async function issueDelivery(deps: Deps, id: string, attempt: string) {
  const { resumeAt } = await issueDeliveries(deps, async (tx) => {
    const d = await tx.repo(C.alertDeliveries).get(id);
    return d && d.attempt_id === attempt && ['queued', 'sending'].includes(d.state) ? [d] : [];
  });
  if (resumeAt) await queueDispatch(deps, { runAt: resumeAt });
}
/**
 * One batch: claims the picked messages (those of the first one's send), calls the provider for each, records the
 * outcomes. `taken` is how many it dealt with; `resumeAt` is when to go on, when the provider's rate limit is reached.
 */
async function issueDeliveries(deps: Deps, pick: (tx: RepositoryFactory) => Promise<AlertDeliveryRow[]>) {
  const claim = await deps.store.run(async (tx) => {
    const picked = await pick(tx);
    const first = picked[0];
    const none = { going: [] as Array<{ delivery: AlertDeliveryRow; text: string; to: string | null }>, taken: 0, resumeAt: null };
    if (!first) return none;
    const rows = picked.filter((d) => sendKey(d) === sendKey(first));
    const now = deps.clock.now(),
      at = now.toISOString();
    /** The last message that ended here, before any call: the sender hears of it when it was the last of the send. */
    let ended: AlertDeliveryRow | null = null;
    for (const d of rows)
      if (d.state === 'sending')
        ended = await change(
          tx,
          d,
          { state: 'unknown', retry_eligible: false, error: 'Interrupted attempt; reconcile provider receipt, never blindly resend' },
          at,
          'interrupted',
        );
    const queued = rows.filter((d) => d.state === 'queued');
    const stop = (d: AlertDeliveryRow, error: AppError) =>
      change(tx, d, { state: 'cancelled', retry_eligible: false, error: error.code }, at, 'cancel_before_send');
    let allowed: Awaited<ReturnType<typeof currentAuthorization>> | null = null;
    if (queued.length)
      try {
        allowed = await currentAuthorization(
          deps,
          tx,
          first,
          queued.map((d) => d.user_id),
        );
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        for (const d of queued) ended = await stop(d, error);
      }
    const { going } = none;
    let left = 0;
    if (allowed) {
      const { content } = allowed.advisory;
      const room = await sendingRoom(tx, deps.alertTransport, now);
      let calls = 0;
      for (const d of queued) {
        if (d.channel === 'sms' && calls >= room.calls) {
          left++;
          continue;
        }
        let to: string | null;
        try {
          to = allowed.recipient(d);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          ended = await stop(d, error);
          continue;
        }
        const text = d.channel === 'push' ? content.push_text : content.sms_text;
        if (d.channel === 'sms' && !(await withinDailyCap(tx, deps.alertTransport, text, now))) {
          ended = await change(tx, d, { state: 'failed', retry_eligible: true, error: DAILY_CAP }, at, 'daily_cap');
          continue;
        }
        if (d.channel === 'sms') calls++;
        await change(tx, d, { state: 'sending' }, at, 'claim');
        going.push({ delivery: d, text, to });
      }
      if (calls) await room.take(calls);
      if (left === rows.length) return { going, taken: 0, resumeAt: room.opensAt };
    }
    if (ended) await noticeUndelivered(deps, tx, ended);
    return { going, taken: rows.length - left, resumeAt: null };
  });
  if (claim.going.length) {
    const results = await Promise.all(claim.going.map(async (g) => ({ delivery: g.delivery, result: await outcome(deps, g) })));
    await deps.store.run(async (tx) => {
      const at = deps.clock.now().toISOString();
      let settled: AlertDeliveryRow | null = null;
      for (const { delivery, result } of results) {
        const d = await tx.repo(C.alertDeliveries).require(delivery.id);
        if (d.attempt_id !== delivery.attempt_id || d.state !== 'sending') continue;
        settled = await change(
          tx,
          d,
          {
            state: result.state,
            provider_ref: result.provider_ref,
            error: result.error,
            retry_eligible: result.state === 'failed' && result.retry_safe,
            accepted_at: result.state === 'provider_accepted' ? at : null,
          },
          at,
          'provider_result',
        );
      }
      if (settled) await noticeUndelivered(deps, tx, settled);
    });
  }
  return { taken: claim.taken, resumeAt: claim.resumeAt };
}
/** What the provider answered for one message; an answer lost on the way is `unknown`, which is never sent again blindly. */
async function outcome(
  deps: Deps,
  g: { delivery: AlertDeliveryRow; text: string; to: string | null },
): Promise<{ state: 'provider_accepted' | 'failed' | 'unknown'; provider_ref: string | null; error: string | null; retry_safe: boolean }> {
  try {
    const result = await boundedSend(deps, g.delivery, g.text, g.to);
    return result.state === 'provider_accepted' && !result.provider_ref
      ? { state: 'unknown', provider_ref: null, error: 'Provider acceptance reference missing', retry_safe: false }
      : result;
  } catch {
    return {
      state: 'unknown',
      provider_ref: null,
      error: 'Provider outcome uncertain; await authenticated receipt/reconciliation',
      retry_safe: false,
    };
  }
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
      for (const saved of sends.values()) await noticeUndelivered(deps, tx, saved);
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
