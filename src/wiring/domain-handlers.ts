import type { Config } from '../config/env.ts';
import type { Deps } from '../container.ts';
import { cleanupOrphans } from '../modules/files/service.ts';
import { C } from '../data/collections.ts';
import { accessLevelOf } from '../modules/identity/access-level.ts';
import { matchAccount, scanAll } from '../modules/duplicates/matcher.ts';
import { linkImportedRequests } from '../modules/imports/link.ts';
import { rememberRequestFiles } from '../modules/masterfile/service.ts';
import { refundDue } from '../modules/payments/rows.ts';
import { expireStale } from '../modules/payments/service.ts';
import { autoCloseWindows } from '../modules/tulong/service.ts';
import {
  fanOut,
  notifyInterested,
  remindEvents,
  runFanOutChunk,
  sendBroadcast,
  sendBroadcastChunk,
  recordFailedBroadcastChunk,
} from '../modules/notifications/service.ts';
import type { NewNotification } from '../modules/notifications/notifier.ts';
import type { RepositoryFactory } from '../ports/repository.ts';
import { balitaNotice, noticeNewComment, publishDuePosts } from '../modules/content/service.ts';
import { CASE_EVENTS, caseNotice, enabledCaseNotices } from '../modules/notifications/case-notices.ts';
import { eraseResident } from '../modules/support/erasure.ts';
import { buildExport } from '../modules/support/service.ts';
import { CHAT_EVENT } from '../modules/request-chat/service.ts';
import { INCIDENT_CHAT_EVENT } from '../modules/request-chat/incident.ts';
import { runExport } from '../modules/reports/service.ts';
import { RULE_NOTICE_JOB, sendRuleNotice } from '../modules/retention/notices.ts';
import { retentionSweep, SWEEP_JOB, SWEEP_STRETCH_MS, type SweepPart } from '../modules/retention/sweep.ts';
import { sweepSessions } from '../modules/identity/sessions.ts';
import {
  dispatchDeliveries,
  processDelivery,
  recoverSending,
  resumeSending,
  WRITE_ATTEMPTS_JOB,
  writeAttemptsPage,
  type AttemptsPage,
} from '../modules/alerts/delivery.ts';
import {
  PUBLISH_NOTICES_JOB,
  publishNoticesPage,
  RETIRE_NOTICES_JOB,
  retireNoticesPage,
  type NoticePage,
  type RetirePage,
} from '../modules/alerts/push.ts';
import { fullName } from '../lib/format-name.ts';
import { STATUS, residentStatusLabel } from '../lib/status-labels.ts';
import { MANILA_OFFSET_MS } from '../lib/time.ts';

/**
 * Composition root for background work: domain event handlers and job registrations, wired to module services.
 * Lives outside the modules so no module depends on all the others (it used to sit in notifications/).
 */
export function registerDomainHandlers(deps: Deps, config: Config): void {
  const { events, notifier, store, jobs } = deps;
  // A job queued before sends went in batches names its one delivery.
  jobs.register('alert.dispatch', (p) =>
    p['delivery_id'] ? processDelivery(deps, String(p['delivery_id']), String(p['attempt_id'])) : dispatchDeliveries(deps),
  );
  jobs.register(WRITE_ATTEMPTS_JOB, (p, job) => writeAttemptsPage(deps, p as unknown as AttemptsPage, job.id));
  jobs.register('alert.recover', async () => {
    await resumeSending(deps);
    await recoverSending(deps);
  });
  jobs.register(PUBLISH_NOTICES_JOB, (p) => publishNoticesPage(deps, p as unknown as NoticePage));
  jobs.register(RETIRE_NOTICES_JOB, (p) => retireNoticesPage(deps, p as unknown as RetirePage));
  jobs.every('alert.recover', 60000);

  events.on('account.registered', 'notify-welcome', async (e) => {
    const userId = String(e.payload['user_id']);
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'account',
        kind: 'account.welcome',
        level: 'info',
        event_id: e.id,
        title: 'Welcome to Milagros',
        body: `Your account is ready. Your resident number is ${String(e.payload['resident_no'])}. Verify your identity to make Dokyu requests and Tulong applications.`,
        deep_link: 'milagros://verification',
        data: { resident_no: String(e.payload['resident_no']) },
      }),
    );
  });

  events.on('resident.transferred', 'notify-transfer', async (e) => {
    const userId = e.payload['user_id'];
    if (typeof userId !== 'string') return;
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'account',
        kind: 'resident.transferred',
        level: 'info',
        event_id: e.id,
        title: 'Your barangay was updated',
        body: `The LGU moved your record from Barangay ${String(e.payload['from'])} to Barangay ${String(e.payload['to'])}.`,
        deep_link: 'milagros://profile',
      }),
    );
  });

  // Two households were put together (2 Jan 2027, residents/combine.ts): both heads are told, when they have the app.
  const IF_WRONG = 'If this is wrong, tell your barangay hall.';
  events.on('household.combined', 'notify-household-former-head', async (e) => {
    await store.run(async (tx) => {
      const head = await tx.repo(C.residentAccounts).get(String(e.payload['head_account_id']));
      const former = await tx.repo(C.residentAccounts).get(String(e.payload['former_head_account_id']));
      // An account that was closed at its owner's own request gets nothing any more.
      if (!head || !former?.user_id || former.blocked) return;
      const name = fullName(head);
      const relief = head.user_id
        ? 'The head asks for relief and keeps the family list in the app.'
        : `${name} does not use the app, so ask your barangay hall when the family needs relief.`;
      await notifier.notify(tx, {
        user_id: former.user_id,
        category: 'account',
        kind: 'household.combined',
        level: 'info',
        event_id: e.id,
        title: 'Your household was combined',
        body: `Barangay ${String(e.payload['barangay'])} put your household together with the household of ${name}, who is now the head. ${relief} Your account, Resident ID, requests and relief history stay yours. ${IF_WRONG}`,
        deep_link: 'milagros://profile',
      });
    });
  });
  events.on('household.combined', 'notify-household-head', async (e) => {
    const others = Number(e.payload['others']);
    const joins = e.payload['head_joins'] === true;
    if (!joins && !others) return; // Everybody was listed there already: nothing changed in this head's list.
    await store.run(async (tx) => {
      const head = await tx.repo(C.residentAccounts).get(String(e.payload['head_account_id']));
      const former = await tx.repo(C.residentAccounts).get(String(e.payload['former_head_account_id']));
      if (!head?.user_id || !former) return;
      const name = fullName(former);
      const people = `${others} ${joins ? 'more ' : ''}${others === 1 ? 'person' : 'people'}`;
      const added = !joins ? `${people} from the household of ${name}` : others ? `${name} and ${people}` : name;
      await notifier.notify(tx, {
        user_id: head.user_id,
        category: 'account',
        kind: 'household.people_added',
        level: 'info',
        event_id: e.id,
        title: others + (joins ? 1 : 0) === 1 ? 'Somebody was added to your household' : 'People were added to your household',
        body: `Barangay ${String(e.payload['barangay'])} added ${added} to your household. You can see them under Family information. ${IF_WRONG}`,
        deep_link: 'milagros://profile',
      });
    });
  });

  // ---- Registration verification (Sprint 9)
  const verifyNote = (
    type: string,
    handler: string,
    build: (p: Record<string, unknown>) => {
      kind: string;
      level: 'info' | 'success' | 'actionRequired' | 'warning';
      title: string;
      body: string;
      deep_link: string;
    },
  ) =>
    events.on(type, handler, async (e) => {
      const userId = e.payload['user_id'];
      if (typeof userId !== 'string') return;
      const n = build(e.payload);
      await store.run((tx) => notifier.notify(tx, { user_id: userId, category: 'account', event_id: e.id, ...n }));
    });
  verifyNote('verification.submitted', 'notify-verification-submitted', (p) => ({
    kind: 'verification.submitted',
    level: 'info',
    deep_link: 'milagros://verification',
    title: p['status'] === 'Resubmitted' ? 'Verification resubmitted' : 'Verification received',
    body: 'Your barangay will review your valid ID and selfie. We will let you know once it is done.',
  }));
  verifyNote('verification.approved', 'notify-verification-approved', (p) => ({
    kind: 'verification.approved',
    level: 'success',
    deep_link: 'milagros://home',
    title: 'You are verified',
    body: `Your Resident ID is active (resident number ${String(p['resident_no'])}). Dokyu requests and Tulong applications are now open to you.`,
  }));
  verifyNote('verification.rejected', 'notify-verification-rejected', (p) => ({
    kind: 'verification.rejected',
    level: 'actionRequired',
    deep_link: 'milagros://verification',
    title: 'Verification needs a fix',
    body: `${String(p['reason'])} ${String(p['fixes'])}`,
  }));
  verifyNote('verification.info_requested', 'notify-verification-info-requested', (p) => ({
    kind: 'verification.info_requested',
    level: 'actionRequired',
    deep_link: 'milagros://verification',
    title: 'Your barangay needs more information',
    body: `${String(p['reason'])} ${String(p['message'])}`,
  }));
  verifyNote('verification.revoked', 'notify-verification-revoked', (p) => ({
    kind: 'verification.revoked',
    level: 'warning',
    deep_link: 'milagros://verification',
    title: 'Your verification was revoked',
    body: `${String(p['reason'])} ${String(p['fixes'])}`,
  }));

  // ---- Requests (Sprints 13–15)
  /**
   * BE-15: which service a request notice is about (`data.service`, `dokyu` or `tulong`), read from the request itself, so
   * the app labels the notice Tulong or Dokyu without needing the request cached or a reference prefix (DOK-/TUL-, and
   * DR-/AR- before 24 Nov 2026). Empty when the request is gone.
   */
  const serviceOf = async (tx: RepositoryFactory, by: { id?: string | null; reference?: string }) => {
    const row = by.id
      ? await tx.repo(C.requests).get(by.id)
      : by.reference
        ? await tx.repo(C.requests).findOne({ reference_no: by.reference })
        : null;
    return row?.kind ?? '';
  };
  const requestNote = (
    type: string,
    handler: string,
    build: (
      p: Record<string, unknown>,
    ) => { kind: string; level: 'info' | 'success' | 'actionRequired' | 'warning'; title: string; body: string } | null,
  ) =>
    events.on(type, handler, async (e) => {
      const userId = e.payload['user_id'];
      if (typeof userId !== 'string') return;
      const n = build(e.payload);
      if (!n) return;
      await store.run(async (tx) =>
        notifier.notify(tx, {
          user_id: userId,
          category: 'requests',
          event_id: e.id,
          deep_link: `milagros://requests/${e.entity_id}`,
          data: {
            request_id: e.entity_id ?? '',
            reference: String(e.payload['reference'] ?? ''),
            service: await serviceOf(tx, { id: e.entity_id }),
          },
          ...n,
        }),
      );
    });
  requestNote('request.submitted', 'notify-request-submitted', (p) => ({
    kind: 'request.submitted',
    level: 'info',
    title: p['kind'] === 'tulong' ? 'Application received' : 'Request received',
    body: `${String(p['type_name'])} · ${String(p['reference'])}. We will let you know as it moves along.`,
  }));
  requestNote('request.cancelled', 'notify-request-cancelled', (p) => ({
    kind: 'request.cancelled',
    level: 'info',
    title: p['kind'] === 'tulong' ? 'Application cancelled' : 'Request cancelled',
    body: `${String(p['reference'])} was cancelled.`,
  }));

  /** Staff text as one sentence: a reason typed with or without its own full stop ends in exactly one. */
  const sentence = (text: string) => {
    const t = text.trim();
    return /[.!?]$/.test(t) ? t : `${t}.`;
  };
  requestNote('request.status_changed', 'notify-request-status', (p) => {
    const ref = `${String(p['type_name'])} · ${String(p['reference'])}`;
    const remarks = String(p['remarks'] ?? '');
    if (remarks.startsWith('Claim code reissued'))
      return {
        kind: 'request.claim_code',
        level: 'info',
        title: 'New claim code',
        body: `${ref}: your new claim code is ${String(p['claim_code'] ?? '')}. The old one no longer works.`,
      };
    if (remarks.startsWith('Appeal filed'))
      return {
        kind: 'request.appeal_filed',
        level: 'info',
        title: 'Appeal received',
        body: `${ref}: a different officer will review the rejection.`,
      };
    if (remarks.startsWith('Appeal granted'))
      return {
        kind: 'request.appeal_granted',
        level: 'success',
        title: 'Appeal granted',
        body: `${ref} goes back to verification. ${remarks.slice('Appeal granted: '.length)}`,
      };
    if (remarks.startsWith('Appeal denied'))
      return {
        kind: 'request.appeal_denied',
        level: 'warning',
        title: 'Appeal denied',
        body: `${ref}: ${remarks.slice('Appeal denied: '.length)} This decision is final.`,
      };
    switch (p['status']) {
      case STATUS.underVerification:
        return {
          kind: 'request.under_verification',
          level: 'info',
          title: 'Being verified',
          body: `${ref} is now being checked by the office.`,
        };
      case STATUS.underReview:
        return {
          kind: 'request.flagged',
          level: 'actionRequired',
          title: 'A requirement needs attention',
          body: `${ref}: ${sentence(String(p['flag'] ?? p['remarks'] ?? ''))} Replace it, then resubmit.`,
        };
      case STATUS.approved:
        return {
          kind: 'request.approved',
          level: 'success',
          title: p['kind'] === 'tulong' ? 'Application approved' : 'Request approved',
          body: `${ref} was approved.`,
        };
      // MO-15 (Kim, 3 Dec 2026): residents read "Ready for pickup"; "Mark to Release" stays the stored status and staff term.
      case STATUS.readyForRelease:
        return {
          kind: 'request.ready',
          level: 'success',
          title: residentStatusLabel(STATUS.readyForRelease),
          body: `${ref} is ready for pickup.${p['claim_code'] ? ` Show claim code ${String(p['claim_code'])} when you claim it.` : ''}`,
        };
      case STATUS.released:
        return { kind: 'request.released', level: 'success', title: STATUS.released, body: `${ref} was released.` };
      case STATUS.rejected:
        return {
          kind: 'request.rejected',
          level: 'warning',
          title: p['withdrawn'] ? 'Approval withdrawn' : p['kind'] === 'tulong' ? 'Application not approved' : 'Request not approved',
          body: `${ref}: ${String(p['remarks'] ?? '')}${p['guidance'] ? ` ${String(p['guidance'])}` : ''}`,
        };
      default:
        return null;
    }
  });

  // ---- Request chat (BE-10): a staff or automatic message tells the resident (request-chat/service.ts decides which
  // messages get a notice: staff messages within two minutes of a notified one share it).
  events.on(CHAT_EVENT, 'notify-request-chat', async (e) => {
    const p = e.payload;
    const userId = p['user_id'];
    const requestId = e.entity_id;
    if (typeof userId !== 'string' || !requestId) return;
    const auto = p['from'] === 'auto';
    const office = String(p['office_name']);
    await store.run(async (tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'requests',
        kind: CHAT_EVENT,
        level: 'info',
        event_id: e.id,
        title: auto ? `Automatic reply from ${office}` : `Message from ${office}`,
        body: String(p['preview'] ?? '') || (p['has_photo'] ? 'Sent a photo' : ''),
        deep_link: `milagros://requests/${requestId}/chat`,
        data: { request_id: requestId, reference: String(p['reference'] ?? ''), service: await serviceOf(tx, { id: requestId }) },
      }),
    );
  });

  // ---- Incident report chat (owner, 23 Nov 2026): as the request chat, for a Sakuna incident report; the target opens the
  // report's chat. Same category as the command case notices (`requests`).
  events.on(INCIDENT_CHAT_EVENT, 'notify-incident-chat', async (e) => {
    const p = e.payload;
    const userId = p['user_id'];
    const caseId = e.entity_id;
    if (typeof userId !== 'string' || !caseId) return;
    const office = String(p['office_name']);
    await store.run(async (tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'requests',
        kind: INCIDENT_CHAT_EVENT,
        level: 'info',
        event_id: e.id,
        title: p['from'] === 'auto' ? `Automatic reply from ${office}` : `Message from ${office}`,
        body: String(p['preview'] ?? '') || (p['has_photo'] ? 'Sent a photo' : ''),
        deep_link: `milagros://command-reports/${caseId}/chat`,
        data: { case_id: caseId, ref: String(p['ref'] ?? '') },
      }),
    );
  });

  // ---- Duplicate accounts (Sprint 11): match on register and nightly; tell the verified owner; tell a blocked second account.
  events.on('account.registered', 'duplicates-match', async (e) => {
    await store.run(async (tx) => {
      const account = e.entity_id ? await tx.repo(C.residentAccounts).get(e.entity_id) : null;
      if (!account) return;
      for (const d of await matchAccount(tx, deps.clock, account, 'register')) {
        await events.emit(
          tx,
          {
            type: 'duplicate.flagged',
            entity: 'duplicate_candidate',
            entity_id: d.id,
            payload: { a_account_id: d.a_account_id, ref: d.ref },
          },
          { actor_user_id: null },
        );
      }
    });
  });
  // Historical imports (Kim, 20 Nov 2026): imported past Tulong records waiting for this resident are linked to the new account.
  events.on('account.registered', 'imports-link-past-records', async (e) => {
    await store.run(async (tx) => {
      const account = e.entity_id ? await tx.repo(C.residentAccounts).get(e.entity_id) : null;
      if (account) await linkImportedRequests(tx, account, deps.clock.now().toISOString());
    });
  });
  events.on('duplicate.flagged', 'notify-duplicate-owner', async (e) => {
    await store.run(async (tx) => {
      const a = await tx.repo(C.residentAccounts).get(String(e.payload['a_account_id']));
      if (!a?.user_id || accessLevelOf(a.status) !== 'Verified') return;
      await notifier.notify(tx, {
        user_id: a.user_id,
        category: 'account',
        kind: 'duplicate.detected',
        level: 'actionRequired',
        event_id: e.id,
        title: 'Duplicate account detected',
        body: 'Another account has been detected using information that appears to match your resident profile. Please confirm whether you created this account.',
        deep_link: `milagros://duplicates/${e.entity_id ?? ''}`,
        data: { duplicate_id: e.entity_id ?? '', ref: String(e.payload['ref']) },
      });
    });
  });
  const blockedNote = async (e: { id: string; payload: Record<string, unknown> }) => {
    const userId = e.payload['b_user_id'];
    const same = e.payload['decision'] === 'same' || e.payload['response'] === 'confirmed';
    if (typeof userId !== 'string' || !same) return;
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'account',
        kind: 'duplicate.blocked',
        level: 'warning',
        event_id: e.id,
        title: 'This account cannot be verified',
        body: 'Milagros, Masbate follows a one-person, one-verified-account policy. Sign in with your verified account for Dokyu, Tulong and other verified services.',
        deep_link: 'milagros://verification',
      }),
    );
  };
  events.on('duplicate.settled', 'notify-duplicate-blocked', blockedNote);
  events.on('duplicate.answered', 'notify-duplicate-blocked-answer', blockedNote);
  // ---- Master file (Sprint 16): a filed request's own uploads become the resident's reusable copies.
  events.on('request.submitted', 'master-file-remember', async (e) => {
    await store.run(async (tx) => {
      const r = e.entity_id ? await tx.repo(C.requests).get(e.entity_id) : null;
      if (r) await rememberRequestFiles(tx, r);
    });
  });
  jobs.register('duplicates.scan', async () => {
    await scanAll(store, deps.clock);
  });
  jobs.every('duplicates.scan', 24 * 3600_000);

  jobs.register('files.cleanup', async () => {
    await cleanupOrphans(deps, config.FILES_ORPHAN_HOURS);
  });
  jobs.every('files.cleanup', 3600_000);

  // ---- Payments (Sprint 17)
  events.on('payment.paid', 'notify-payment-paid', async (e) => {
    const userId = e.payload['user_id'];
    if (typeof userId !== 'string') return;
    await store.run(async (tx) => {
      const p = await tx.repo(C.payments).findOne({ ref: String(e.payload['ref']) });
      const owed = !!p && refundDue(p, await tx.repo(C.requests).get(p.request_id));
      await notifier.notify(tx, {
        user_id: userId,
        category: 'requests',
        kind: 'payment.paid',
        level: 'success',
        event_id: e.id,
        title: 'Payment received',
        body: `We received ${String(e.payload['amount'])} (${String(e.payload['method'])}) for ${String(e.payload['request_ref'])}. ${
          // Money that does not pay the request (an old fee, a second payment) is not announced as its receipt.
          owed
            ? `This payment is not needed, so the office will refund it. Payment ${String(e.payload['ref'])}.`
            : `Receipt ${String(e.payload['ref'])}.`
        }`,
        deep_link: `milagros://requests/${String(e.payload['request_ref'])}`,
        data: { payment_ref: String(e.payload['ref']), service: await serviceOf(tx, { reference: String(e.payload['request_ref']) }) },
      });
    });
  });
  events.on('payment.refunded', 'notify-payment-refunded', async (e) => {
    const userId = e.payload['user_id'];
    if (typeof userId !== 'string') return;
    await store.run(async (tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'requests',
        kind: 'payment.refunded',
        level: 'info',
        event_id: e.id,
        title: 'Payment refunded',
        body: `${String(e.payload['amount'])} of payment ${String(e.payload['ref'])} for ${String(e.payload['request_ref'])} was refunded.`,
        deep_link: `milagros://requests/${String(e.payload['request_ref'])}`,
        data: { payment_ref: String(e.payload['ref']), service: await serviceOf(tx, { reference: String(e.payload['request_ref']) }) },
      }),
    );
  });
  jobs.register('payments.expire', async () => {
    await expireStale(deps);
  });
  jobs.every('payments.expire', 5 * 60_000);

  // ---- Tulong windows (Sprint 18)
  jobs.register('programs.autoclose', async () => {
    await autoCloseWindows(deps);
  });
  jobs.every('programs.autoclose', 3600_000);

  // ---- Sakuna (Sprint 21)
  events.on('incident.status_changed', 'notify-incident-status', async (e) => {
    const userId = e.payload['user_id'];
    if (typeof userId !== 'string') return;
    const ref = String(e.payload['ref']);
    const closed = e.payload['status'] === 'Closed';
    await store.run((tx) =>
      notifier.notify(tx, {
        user_id: userId,
        category: 'advisories',
        kind: 'incident.status_changed',
        level: closed ? 'success' : 'info',
        event_id: e.id,
        title: closed ? 'Incident report closed' : 'MDRRMO acknowledged your report',
        body: closed
          ? `${ref} was closed: ${String(e.payload['remarks'] ?? '')}`.trim()
          : `The Municipal Disaster Risk Reduction Management Office has seen ${ref} and is responding.`,
        deep_link: `milagros://incidents/${ref}`,
        data: { ref, status: String(e.payload['status_label']) },
      }),
    );
  });
  // ---- Resident case updates (P1-PRE-04, IG-39): command stages, relief stages, family evacuation, fee assessed.
  // One handler per source event. A notice is sent only while its key is enabled in the `resident_case_notices`
  // setting: the command ones by owner ruling of 18 Nov 2026 (case-notice-rulings.ts), the rest stay off (Q-06). The Notifier dedupes per event,
  // so a retried job or a replayed event never writes a second row, and preferences decide the push.
  for (const type of Object.values(CASE_EVENTS)) {
    events.on(type, `notify-case-${type}`, async (e) => {
      const n = caseNotice(e);
      if (!n) return;
      await store.run(async (tx) => {
        if (!(await enabledCaseNotices(tx)).has(n.key)) return;
        await notifier.notify(tx, n.notice);
      });
    });
  }
  // QA-04 H6 (BE-14): the older advisory route (POST /staff/advisories/{id}/publish) no longer notifies residents. Its
  // notice linked to milagros://advisories/<id>, which the app opens only for S04 advisories (/citizen/alert-advisories),
  // so residents got a notice they could not open. S04 advisories notify through alerts/push.ts.

  // ---- Notifications (Sprint 25): broadcasts, opt-in Balita/Events, event reminders
  jobs.register('broadcast.send', async (p) => {
    await sendBroadcast(deps, String(p['broadcast_id']));
  });
  jobs.register('broadcast.chunk', async (p, job) => {
    try {
      await sendBroadcastChunk(deps, String(p['broadcast_id']), p['user_ids'] as string[]);
    } catch (err) {
      // v1.1.5: the last attempt counts its residents as failed so the broadcast progress still completes.
      if (job.attempts + 1 >= job.max_attempts)
        await recordFailedBroadcastChunk(deps, String(p['broadcast_id']), p['user_ids'] as string[]);
      throw err;
    }
  });
  jobs.register('notify.fanout', async (p) => {
    await runFanOutChunk(deps, p['user_ids'] as string[], p['notice'] as Omit<NewNotification, 'user_id'>);
  });
  events.on('post.published', 'notify-balita-optin', async (e) => {
    // BL-34 (Q-74, still draft wording under Q-06): "{kind}: {title}", the first 90 characters of the text as the body.
    const notice = balitaNotice(e.payload);
    await fanOut(deps, {
      category: 'balita',
      kind: 'post.published',
      title: notice.title,
      body: notice.body,
      deep_link: `milagros://balita/${e.entity_id}`,
      barangay: typeof e.payload['barangay'] === 'string' ? e.payload['barangay'] : null,
      event_id: e.id,
      data: { post_id: String(e.entity_id) },
    });
  });
  events.on('event.published', 'notify-events-optin', async (e) => {
    await fanOut(deps, {
      category: 'events',
      kind: 'event.published',
      title: 'New event',
      body: [e.payload['title'], e.payload['when']].filter(Boolean).join(', '),
      deep_link: `milagros://events/${e.entity_id}`,
      barangay: typeof e.payload['barangay'] === 'string' ? e.payload['barangay'] : null,
      event_id: e.id,
      data: { event_id: String(e.entity_id) },
    });
  });
  for (const type of ['event.changed', 'event.removed'] as const)
    events.on(type, `notify-${type}`, async (e) => {
      await notifyInterested(deps, String(e.entity_id), {
        kind: type,
        title: String(e.payload['title']),
        body: String(e.payload['body']),
        event_id: e.id,
      });
    });
  events.on('post.commented', 'staff-notice-comments', async (e) => {
    await noticeNewComment(store, String(e.entity_id), String(e.payload['comment_id']));
  });
  // BL-25: scheduled Balita drafts publish on time (each one fans out then).
  jobs.register('posts.publish_due', async () => {
    await publishDuePosts(deps);
  });
  jobs.every('posts.publish_due', 60_000);
  jobs.register('events.remind', async () => {
    await remindEvents(deps);
  });
  jobs.every('events.remind', 3600_000);

  // ---- Privacy requests (Sprint 26)
  jobs.register('privacy.export', async (p) => {
    await buildExport(deps, String(p['privacy_request_id']));
  });
  jobs.register('privacy.erase', async (p) => {
    await eraseResident(deps, String(p['privacy_request_id']));
  });

  // ---- CSV exports (Sprint 27)
  jobs.register('export.csv', async (p) => {
    await runExport(deps, String(p['export_id']));
  });

  // ---- Retention (Sprint 28): the clean-up under the Settings > Data retention rules, once per Manila day: at midnight, or
  // right after a start when that day's run is missing (26 Dec 2026: a server that restarted every day never ran it). A long
  // one lets other work go first and comes back as a job of its own (`from`).
  jobs.register(SWEEP_JOB, async (p) => {
    await retentionSweep(deps, { stretch_ms: SWEEP_STRETCH_MS, from: (p['from'] as SweepPart | undefined) ?? null });
  });
  jobs.every(SWEEP_JOB, 24 * 3600_000, {}, { atStart: true, offsetMs: MANILA_OFFSET_MS });
  jobs.register(RULE_NOTICE_JOB, (p) => sendRuleNotice(deps, p));

  // ---- Sessions (v1.1.1): prune revocations and refresh tokens that can no longer matter
  jobs.register('auth.sessions.sweep', async () => {
    await sweepSessions(deps, config.AUTH_TOKEN_TTL_S);
  });
  jobs.every('auth.sessions.sweep', 24 * 3600_000);
}
