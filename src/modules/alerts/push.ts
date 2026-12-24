/**
 * The resident notice written when an S04 advisory is published (P1-MDR-03, IG-41).
 *
 * - The inbox row: kind `alert.published`, contract `S04-1`, the advisory's own title and body (owner ruling, 12 Nov
 *   2026, BE-04), and one row per eligible account and content revision (dedupe key `alert:<id>:<revision>`), so a
 *   re-published revision brings its new words. The row is a copy made at publication; the app opens the current
 *   advisory through `/citizen/alert-notifications/:id`, which accepts only that kind and contract (IG-12).
 * - Push is a deployment switch, OFF by default. It lives in the `advisory_push` system setting (no env var);
 *   `scripts/advisory-push.ts` shows and flips it. The push carries the same title and body (the body shortened to fit
 *   an FCM payload; see `pushBody` in notifications/notifier.ts).
 *   - Off: the row is written directly, exactly as before P1-MDR-03. Nothing is queued and nothing is pushed.
 *   - On: the rows are written through the Notifier, which queues one push job for each FANOUT_CHUNK residents, to every
 *     phone they have, and applies each resident's preferences: the general advisories channel (off = inbox only, logged `muted`) and quiet hours (silent push).
 * - Danger-level advisories push too when the switch is on (Q-06 advisory part, owner ruling 12 Nov 2026), as Emergency:
 *   see `dangerAdvisoryRoute`.
 * - A paused `advisory.published` template stops the push for non-danger advisories, as the S04 audience preview
 *   (`paused_push`) already tells staff before they publish; the delivery log records it as `paused`.
 * - Every real change of the switch writes one audit row (`settings.advisory_push.update`).
 * - Idempotent: a replayed publish returns before reaching here, the dedupe key makes a second notice a no-op (the
 *   Notifier returns the existing row and queues nothing), and the push job is keyed by its first row and skips devices
 *   already sent, so a retry never pushes twice.
 */
import { isDeepStrictEqual } from 'node:util';
import { C, type AlertRow, type NotificationLevel } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { Deps } from '../../container.ts';
import type { NewNotification } from '../notifications/notifier.ts';
import { FANOUT_CHUNK } from '../notifications/service.ts';
import { channels } from './audience.ts';

export const ADVISORY_PUSH_SETTING = 'advisory_push';

/** True only when the `advisory_push` setting says `{ enabled: true }`; a missing or malformed row means off. */
export async function advisoryPushEnabled(tx: RepositoryFactory): Promise<boolean> {
  const value = (await tx.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }))?.value as
    { enabled?: unknown } | null | undefined;
  return value?.enabled === true;
}

/**
 * Sets the switch and writes one audit row per real change (`settings.advisory_push.update`, entity `system_setting`,
 * the same shape as branding and retention changes). There is no request here, so the row is written directly with
 * the given actor name. Setting the value it already has writes nothing; so does `off` when no row exists (the
 * default is already off).
 */
export async function setAdvisoryPush(
  tx: RepositoryFactory,
  enabled: boolean,
  actorName = 'system',
): Promise<{ enabled: boolean; changed: boolean }> {
  const repo = tx.repo(C.systemSettings);
  const cur = await repo.findOne({ key: ADVISORY_PUSH_SETTING });
  const before = (cur?.value as unknown) ?? null;
  const after = { enabled };
  if (cur ? isDeepStrictEqual(before, after) : !enabled) return { enabled, changed: false };
  if (cur) await repo.update(cur.id, { value: after });
  else await repo.insert({ key: ADVISORY_PUSH_SETTING, value: after });
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: actorName,
    viewing_as_person_id: null,
    viewing_as_name: null,
    action: `settings.${ADVISORY_PUSH_SETTING}.update`,
    entity: 'system_setting',
    entity_id: ADVISORY_PUSH_SETTING,
    before: structuredClone(before),
    after,
    request_id: null,
    ip: null,
  });
  return { enabled, changed: true };
}

type AdvisoryNotice = Required<
  Pick<NewNotification, 'user_id' | 'category' | 'kind' | 'level' | 'title' | 'body' | 'deep_link' | 'data' | 'event_id' | 'dedupe_key'>
>;

/** The inbox notice for one resident: the advisory's own title and body (BE-04). It proves no delivery. */
function advisoryNotice(a: AlertRow, userId: string): AdvisoryNotice {
  const level: NotificationLevel = a.content.level === 'danger' ? 'urgent' : a.content.level;
  return {
    user_id: userId,
    category: 'advisories',
    kind: 'alert.published',
    level,
    title: a.content.title,
    body: a.content.body,
    deep_link: `milagros://advisories/${a.id}`,
    data: { advisory_id: a.id, content_revision: String(a.content_revision), contract: 'S04-1' },
    event_id: null,
    dedupe_key: `alert:${a.id}:${a.content_revision}`,
  };
}

/** `inbox_only`: the row alone, as before P1-MDR-03. `notifier`: the row plus a preference-aware push. */
type AdvisoryRoute = 'inbox_only' | 'notifier';
type AdvisoryRouteReason = 'push_switch_off' | 'template_paused' | 'push';

/**
 * Danger-level advisories (Q-06, advisory part: decided by the owner on 12 Nov 2026, "danger advisories send a push too").
 *
 * A danger advisory's notice has level `urgent`, which the Notifier treats as Emergency: the locked
 * `emergency_advisories` channel (always on), no mute, and it rings through quiet hours. That matches what the staff
 * audience preview already tells staff for danger (no paused template, no muted residents; alerts/audience.ts) and the
 * older advisory path, where danger is Emergency too. So danger goes through the Notifier like warning and info.
 */
export function dangerAdvisoryRoute(): AdvisoryRoute {
  return 'notifier';
}

export function advisoryRoute(
  a: AlertRow,
  pushEnabled: boolean,
  templatePaused: boolean,
): { route: AdvisoryRoute; reason: AdvisoryRouteReason } {
  if (!pushEnabled) return { route: 'inbox_only', reason: 'push_switch_off' };
  if (a.content.level === 'danger') {
    return { route: dangerAdvisoryRoute(), reason: 'push' };
  }
  if (templatePaused) return { route: 'inbox_only', reason: 'template_paused' };
  return { route: 'notifier', reason: 'push' };
}

interface PublishedAudience {
  eligible: readonly { user_id: string; barangay?: string | null }[];
  templatePaused: boolean;
  /** Residents with the general advisories channel off; read here when not given. */
  muted?: ReadonlySet<string>;
}
type NoticeDeps = Pick<Deps, 'notifier' | 'channel' | 'jobs'>;

/**
 * Writes the published notice for every eligible account. The first FANOUT_CHUNK are written in the publish transaction;
 * the rest are queued in it, one PUBLISH_NOTICES_JOB per FANOUT_CHUNK residents, so a town of thousands does not hold the
 * write lock for minutes and everyone is still reached. Each job names its own residents: one that is retried writes only
 * what is missing (the dedupe key), and one that keeps failing does not stop the others.
 */
export async function noticePublished(tx: RepositoryFactory, deps: NoticeDeps, a: AlertRow, scope: PublishedAudience) {
  for (let from = FANOUT_CHUNK, page = 1; from < scope.eligible.length; from += FANOUT_CHUNK, page++) {
    const next: NoticePage = {
      advisory_id: a.id,
      revision: a.content_revision,
      user_ids: scope.eligible.slice(from, from + FANOUT_CHUNK).map((x) => x.user_id),
      template_paused: scope.templatePaused,
    };
    // The advisory's version makes the key of each publication its own: publishing again after a new review writes again.
    await deps.jobs.enqueue(PUBLISH_NOTICES_JOB, { ...next }, { key: `alert-publish:${a.id}:${a.version}:${page}`, tx, maxAttempts: 12 });
  }
  return noticeSome(tx, deps, a, { ...scope, eligible: scope.eligible.slice(0, FANOUT_CHUNK) });
}
export const PUBLISH_NOTICES_JOB = 'alert.notices.publish';
export interface NoticePage {
  advisory_id: string;
  revision: number;
  user_ids: string[];
  template_paused: boolean;
}
export async function publishNoticesPage(deps: NoticeDeps & Pick<Deps, 'store'>, p: NoticePage) {
  await deps.store.run(async (tx) => {
    const a = await tx.repo(C.alertAdvisories).get(p.advisory_id);
    // Withdrawn, replaced or under review again since: nobody else is told about words that no longer stand. (Publishing
    // it again queues everyone again.)
    if (!a || a.state !== 'Published' || a.content_revision !== p.revision) return;
    const eligible = await tx.repo(C.residentAccounts).project({ in: { user_id: p.user_ids } }, ['user_id', 'barangay']);
    await noticeSome(tx, deps, a, {
      eligible: eligible.flatMap((x) => (x.user_id ? [{ user_id: x.user_id, barangay: x.barangay }] : [])),
      templatePaused: p.template_paused,
    });
  });
}

/**
 * The notices of one chunk of residents, one per resident and content revision (a second is never written).
 *
 * With the switch on and the `advisory.published` template paused, each new notice gets one delivery-log row, the
 * row the Notifier writes for a paused template on the legacy advisory path: status `paused` (or `muted` when the
 * resident turned general advisories off, which the Notifier checks first), no device, no token, no payload. The
 * Notifier cannot write it here because it looks templates up by kind, and this kind is `alert.published`. With the
 * switch off there is no push to hold, so nothing is logged, as before P1-MDR-03.
 */
async function noticeSome(tx: RepositoryFactory, deps: NoticeDeps, a: AlertRow, scope: PublishedAudience) {
  const decision = advisoryRoute(a, await advisoryPushEnabled(tx), scope.templatePaused);
  if (decision.route === 'notifier') {
    await deps.notifier.notifyMany(
      tx,
      scope.eligible.map((x) => advisoryNotice(a, x.user_id)),
    );
    return decision;
  }
  const userIds = scope.eligible.map((x) => x.user_id);
  const { dedupe_key } = advisoryNotice(a, '');
  const told = new Set(
    (await tx.repo(C.notifications).project({ where: { dedupe_key }, in: { user_id: userIds } }, ['user_id'])).map((n) => n.user_id),
  );
  const rows = await tx
    .repo(C.notifications)
    .insertMany(userIds.filter((id) => !told.has(id)).map((id) => ({ ...advisoryNotice(a, id), read_at: null })));
  if (decision.reason === 'template_paused') {
    const muted = scope.muted ?? (await channels(tx, userIds)).muted;
    const barangay = new Map(scope.eligible.map((x) => [x.user_id, x.barangay ?? null]));
    await tx.repo(C.deliveryLog).insertMany(
      rows.map((row) => ({
        notification_id: row.id,
        user_id: row.user_id,
        transport: 'push' as const,
        provider: deps.channel.kind,
        broadcast_id: null,
        barangay: barangay.get(row.user_id) ?? null,
        device_id: null,
        to: null,
        status: muted.has(row.user_id) ? ('muted' as const) : ('paused' as const),
        error: null,
        payload: null,
      })),
    );
  }
  return decision;
}

/**
 * BE-05 (owner, 12 Nov 2026): when staff withdraw an advisory, or a new advisory supersedes it, every resident inbox row
 * made from it (kind `alert.published`, any published revision) is rewritten to say so, so the old words do not stay in
 * the inbox. Only `title` and `body` change: the deep link, kind, data (contract, advisory id, revision) and read state
 * stay, and no push is sent. A phone notification already delivered cannot be recalled; this changes the inbox only.
 *
 * Runs as the `alert.notices.retire` job, one page of FANOUT_CHUNK rows per unit of work, found through the
 * `dedupe_key` index (`alert:<id>:<revision>`), each page queueing the next. Rewriting is idempotent, so a retried
 * page changes nothing twice. Each page writes one system audit row (`alert.notices_retired`).
 */
export const RETIRE_NOTICES_JOB = 'alert.notices.retire';
export type RetireOutcome = 'withdrawn' | 'superseded';
const GENERIC_TITLE = 'Advisory update available';
export function retiredNotice(outcome: RetireOutcome, originalTitle: string): { title: string; body: string } {
  return outcome === 'withdrawn'
    ? { title: `Withdrawn: ${originalTitle}`, body: 'This advisory was withdrawn. Open it to see the current status.' }
    : { title: `Updated: ${originalTitle}`, body: 'A newer version replaced this advisory. Open it to read the current one.' };
}
export interface RetirePage {
  advisory_id: string;
  outcome: RetireOutcome;
  revision: number;
  cursor: string | null;
  page: number;
}
const retireKey = (p: RetirePage) => `alert-retire:${p.advisory_id}:${p.revision}:${p.page}`;
export async function queueRetireNotices(jobs: Deps['jobs'], tx: RepositoryFactory, advisoryId: string, outcome: RetireOutcome) {
  const first: RetirePage = { advisory_id: advisoryId, outcome, revision: 1, cursor: null, page: 0 };
  await jobs.enqueue(RETIRE_NOTICES_JOB, { ...first }, { key: retireKey(first), tx });
}
export async function retireNoticesPage(deps: Pick<Deps, 'store' | 'jobs'>, p: RetirePage) {
  await deps.store.run(async (tx) => {
    const a = await tx.repo(C.alertAdvisories).get(p.advisory_id);
    if (!a || p.revision > a.content_revision) return;
    const page = await tx
      .repo(C.notifications)
      .list({ where: { dedupe_key: `alert:${a.id}:${p.revision}` }, limit: FANOUT_CHUNK, cursor: p.cursor });
    const prefix = p.outcome === 'withdrawn' ? 'Withdrawn: ' : 'Updated: ';
    let rewritten = 0;
    for (const n of page.items) {
      if (
        n.kind !== 'alert.published' ||
        n.data['advisory_id'] !== a.id ||
        n.title.startsWith('Withdrawn: ') ||
        n.title.startsWith('Updated: ')
      )
        continue;
      const original = n.title === GENERIC_TITLE ? a.content.title : n.title;
      await tx.repo(C.notifications).update(n.id, retiredNotice(p.outcome, original));
      rewritten++;
    }
    await tx.repo(C.auditLog).insert({
      actor_user_id: null,
      actor_person_id: null,
      actor_name: 'system (advisory notice rewrite)',
      viewing_as_person_id: null,
      viewing_as_name: null,
      action: 'alert.notices_retired',
      entity: 'alert_advisory',
      entity_id: a.id,
      before: null,
      after: { outcome: p.outcome, revision: p.revision, page: p.page, rows: rewritten, title_prefix: prefix.trim() },
      request_id: null,
      ip: null,
    });
    const next: RetirePage | null = page.next_cursor
      ? { ...p, cursor: page.next_cursor, page: p.page + 1 }
      : p.revision < a.content_revision
        ? { ...p, revision: p.revision + 1, cursor: null, page: 0 }
        : null;
    if (next) await deps.jobs.enqueue(RETIRE_NOTICES_JOB, { ...next }, { key: retireKey(next), tx });
  });
}
