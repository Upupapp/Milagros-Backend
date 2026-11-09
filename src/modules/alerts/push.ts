/**
 * The resident notice written when an S04 advisory is published (P1-MDR-03, IG-41).
 *
 * - The inbox row is always the same: kind `alert.published`, contract `S04-1`, the generic title and body, and one
 *   row per eligible account and content revision (dedupe key `alert:<id>:<revision>`). The app opens it through
 *   `/citizen/alert-notifications/:id`, which accepts only that kind and contract (IG-12).
 * - Push is a deployment switch, OFF by default, because Q-06 ("Should S04 advisories also push?") is open. It lives
 *   in the `advisory_push` system setting (no env var); `scripts/advisory-push.ts` shows and flips it.
 *   - Off: the row is written directly, exactly as before P1-MDR-03. Nothing is queued and nothing is pushed.
 *   - On: the row is written through the Notifier, which queues one push per device and applies the resident's
 *     preferences: the general advisories channel (off = inbox only, logged `muted`) and quiet hours (silent push).
 * - Danger-level advisories stay inbox-only even with the switch on; see `dangerAdvisoryRoute` (Q-06).
 * - A paused `advisory.published` template stops the push for non-danger advisories, as the S04 audience preview
 *   (`paused_push`) already tells staff before they publish; the delivery log records it as `paused`.
 * - Every real change of the switch writes one audit row (`settings.advisory_push.update`).
 * - Idempotent: a replayed publish returns before reaching here, the dedupe key makes a second notice a no-op (the
 *   Notifier returns the existing row and queues nothing), and the push job is keyed per row and skips devices
 *   already sent, so a retry never pushes twice.
 */
import { isDeepStrictEqual } from 'node:util';
import { C, type AlertRow, type NotificationLevel } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import type { NewNotification, Notifier } from '../notifications/notifier.ts';

export const ADVISORY_PUSH_SETTING = 'advisory_push';

/** True only when the `advisory_push` setting says `{ enabled: true }`; a missing or malformed row means off. */
export async function advisoryPushEnabled(tx: RepositoryFactory): Promise<boolean> {
  const value = (await tx.repo(C.systemSettings).findOne({ key: ADVISORY_PUSH_SETTING }))?.value as { enabled?: unknown } | null | undefined;
  return value?.enabled === true;
}

/**
 * Sets the switch and writes one audit row per real change (`settings.advisory_push.update`, entity `system_setting`,
 * the same shape as branding and retention changes). There is no request here, so the row is written directly with
 * the given actor name. Setting the value it already has writes nothing; so does `off` when no row exists (the
 * default is already off).
 */
export async function setAdvisoryPush(tx: RepositoryFactory, enabled: boolean, actorName = 'system'): Promise<{ enabled: boolean; changed: boolean }> {
  const repo = tx.repo(C.systemSettings);
  const cur = await repo.findOne({ key: ADVISORY_PUSH_SETTING });
  const before = (cur?.value as unknown) ?? null;
  const after = { enabled };
  if (cur ? isDeepStrictEqual(before, after) : !enabled) return { enabled, changed: false };
  if (cur) await repo.update(cur.id, { value: after });
  else await repo.insert({ key: ADVISORY_PUSH_SETTING, value: after });
  await tx.repo(C.auditLog).insert({
    actor_user_id: null, actor_person_id: null, actor_name: actorName, viewing_as_person_id: null, viewing_as_name: null,
    action: `settings.${ADVISORY_PUSH_SETTING}.update`, entity: 'system_setting', entity_id: ADVISORY_PUSH_SETTING,
    before: structuredClone(before), after, request_id: null, ip: null,
  });
  return { enabled, changed: true };
}

export type AdvisoryNotice = Required<Pick<NewNotification, 'user_id' | 'category' | 'kind' | 'level' | 'title' | 'body' | 'deep_link' | 'data' | 'event_id' | 'dedupe_key'>>;

/** The inbox notice for one resident: generic on purpose, it carries no advisory text and proves no delivery. */
export function advisoryNotice(a: AlertRow, userId: string): AdvisoryNotice {
  const level: NotificationLevel = a.content.level === 'danger' ? 'urgent' : a.content.level;
  return {
    user_id: userId, category: 'advisories', kind: 'alert.published', level, title: 'Advisory update available',
    body: 'Open to check the current authorized advisory. This notice does not prove delivery or completed outreach.',
    deep_link: `milagros://advisories/${a.id}`, data: { advisory_id: a.id, content_revision: String(a.content_revision), contract: 'S04-1' },
    event_id: null, dedupe_key: `alert:${a.id}:${a.content_revision}`,
  };
}

/** `inbox_only`: the row alone, as before P1-MDR-03. `notifier`: the row plus a preference-aware push. */
export type AdvisoryRoute = 'inbox_only' | 'notifier';
export type AdvisoryRouteReason = 'push_switch_off' | 'danger_pending_q06' | 'template_paused' | 'push';

/**
 * EXTENSION POINT: danger-level override (Q-06, "should danger-level advisories bypass quiet hours and mutes?").
 *
 * A danger advisory's notice has level `urgent`. The Notifier treats `urgent` as Emergency: the locked
 * `emergency_advisories` channel (always on), no mute, and it rings through quiet hours. Sending a danger advisory
 * through the Notifier would therefore BE the override, and Q-06 has not decided it. Until it does, danger
 * advisories keep today's behaviour (inbox row, no push) even with the switch on.
 *
 * When Q-06 is answered:
 * - "bypass quiet hours and mutes": return 'notifier' here. Nothing else changes.
 * - "push, but respect quiet hours and mutes like other advisories": the Notifier has no input for that today, so
 *   lane C (owner of `notifications/notifier.ts`) must add one, e.g. a preference-channel override, and this
 *   function then returns 'notifier' with it.
 */
export function dangerAdvisoryRoute(): AdvisoryRoute {
  return 'inbox_only';
}

export function advisoryRoute(a: AlertRow, pushEnabled: boolean, templatePaused: boolean): { route: AdvisoryRoute; reason: AdvisoryRouteReason } {
  if (!pushEnabled) return { route: 'inbox_only', reason: 'push_switch_off' };
  if (a.content.level === 'danger') {
    const route = dangerAdvisoryRoute();
    return { route, reason: route === 'notifier' ? 'push' : 'danger_pending_q06' };
  }
  if (templatePaused) return { route: 'inbox_only', reason: 'template_paused' };
  return { route: 'notifier', reason: 'push' };
}

export interface PublishedAudience {
  eligible: readonly { user_id: string; barangay?: string | null }[];
  templatePaused: boolean;
  /** Residents with the general advisories channel off (from the audience scope). */
  muted: ReadonlySet<string>;
}

/**
 * Writes the published notice for every eligible account, in the publish transaction.
 *
 * With the switch on and the `advisory.published` template paused, each new notice gets one delivery-log row, the
 * row the Notifier writes for a paused template on the legacy advisory path: status `paused` (or `muted` when the
 * resident turned general advisories off, which the Notifier checks first), no device, no token, no payload. The
 * Notifier cannot write it here because it looks templates up by kind, and this kind is `alert.published`. With the
 * switch off there is no push to hold, so nothing is logged, as before P1-MDR-03.
 */
export async function noticePublished(tx: RepositoryFactory, deps: { notifier: Pick<Notifier, 'notify'>; channel: { kind: string } }, a: AlertRow, scope: PublishedAudience) {
  const decision = advisoryRoute(a, await advisoryPushEnabled(tx), scope.templatePaused);
  for (const account of scope.eligible) {
    const notice = advisoryNotice(a, account.user_id);
    if (decision.route === 'notifier') {
      await deps.notifier.notify(tx, notice);
      continue;
    }
    if (await tx.repo(C.notifications).findOne({ user_id: notice.user_id, dedupe_key: notice.dedupe_key })) continue;
    const row = await tx.repo(C.notifications).insert({ ...notice, read_at: null });
    if (decision.reason === 'template_paused') {
      await tx.repo(C.deliveryLog).insert({
        notification_id: row.id, user_id: row.user_id, transport: 'push', provider: deps.channel.kind, broadcast_id: null, barangay: account.barangay ?? null,
        device_id: null, to: null, status: scope.muted.has(row.user_id) ? 'muted' : 'paused', error: null, payload: null,
      });
    }
  }
  return decision;
}
