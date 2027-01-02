import { CitizenOnboarding } from './wiring/citizen-onboarding.ts';
import { MemoryEngine } from './adapters/data/memory/engine.ts';
import { validateRecoveryConfig } from './recovery/existing-store.ts';
import { createAuthProvider } from './adapters/auth/index.ts';
import { withVulnerabilityInvalidation } from './wiring/vulnerability-store.ts';
import { createDataStore } from './adapters/data/index.ts';
import { createStorage } from './adapters/storage/index.ts';
import { localSecret } from './lib/local-secret.ts';
import { withUnitObjects } from './lib/unit-objects.ts';
import type { StorageProvider } from './ports/storage.ts';
import type { Config } from './config/env.ts';
import { ReferenceSequences } from './modules/reference/sequences.ts';
import type { AuthProvider } from './ports/auth.ts';
import { OffsetClock, type Clock } from './ports/clock.ts';
import { InProcessJobQueue } from './adapters/jobs/in-process.ts';
import { createChannel } from './adapters/notify/index.ts';
import { Background } from './modules/events/background.ts';
import { pdfLibRenderer, type OutputRenderer } from './modules/requests/output.ts';
import { EventBus } from './modules/events/bus.ts';
import { Notifier } from './modules/notifications/notifier.ts';
import type { JobQueue } from './ports/jobs.ts';
import type { NotificationChannel } from './ports/notify.ts';
import { randomIdGen, type IdGen } from './ports/idgen.ts';
import type { DataStore } from './ports/repository.ts';
import type { PaymentProvider } from './ports/payments.ts';
import { MockPaymentProvider } from './adapters/payments/mock.ts';
import type { IdSigner } from './ports/id-signer.ts';
import { createIdSigner } from './adapters/idsign/ed25519.ts';
import type { FieldCipher } from './ports/field-cipher.ts';
import { AesGcmCipher } from './adapters/crypto/aes-gcm.ts';
import { LocalFfmpegInspector } from './adapters/media/local-ffmpeg.ts';
import type { MediaInspector } from './ports/media.ts';
import { MetaDefenderScanner } from './adapters/scan/metadefender.ts';
import { NoFileScanner, type FileScanner } from './ports/file-scan.ts';
import type { AlertTransport } from './ports/alerts.ts';
import { UnavailableAlertTransport } from './adapters/alerts/unavailable.ts';
import { SemaphoreSmsTransport } from './adapters/alerts/semaphore.ts';
import { createFirebaseTwilioTransport } from './adapters/alerts/firebase-twilio.ts';
import type { MailSender } from './ports/mail.ts';
import { SmtpMail, createFirebaseTriggerEmail, LogMail, UnavailableMail } from './adapters/mail/index.ts';
import { type EvacuationAuthority } from './ports/evacuation-authority.ts';
import { NormalRecordedScope } from './modules/normal-arrival/authority.ts';
import { UnavailableReliefAuthority, type ReliefAuthority } from './ports/relief.ts';

/** Everything routes depend on, as ports. Real adapters (Postgres, Firebase, …) are swapped in here later. */
export interface Deps {
  onboarding?: CitizenOnboarding;
  reliefAuthority: ReliefAuthority;
  evacuationAuthority: EvacuationAuthority;
  alertTransport: AlertTransport;
  /** Sign-up email codes (MAIL_PROVIDER). */
  mail: MailSender;
  media: MediaInspector;
  /** Malware scan of uploads (FILE_SCAN). */
  scanner: FileScanner;
  clock: Clock;
  ids: IdGen;
  store: DataStore;
  refs: ReferenceSequences;
  auth: AuthProvider;
  storage: StorageProvider;
  /** Signing keys held by the server (never sent to clients). */
  secrets: { filesUrl: string };
  jobs: JobQueue;
  events: EventBus;
  channel: NotificationChannel;
  notifier: Notifier;
  background: Background;
  /** Output documents (local pdf-lib now; the LGU's real templates later). */
  outputs: OutputRenderer;
  /** Payment gateway (simulated GCash/Maya now; a real gateway adapter later). */
  payments: PaymentProvider;
  /** Resident ID QR signer (local Ed25519 dev key now; the LGU's managed key later). */
  idSigner: IdSigner;
  /** Field encryption for wallet ID numbers (local AES-GCM key now). */
  cipher: FieldCipher;
}

export type DepOverrides = Partial<
  Pick<
    Deps,
    | 'clock'
    | 'ids'
    | 'store'
    | 'auth'
    | 'storage'
    | 'channel'
    | 'outputs'
    | 'payments'
    | 'idSigner'
    | 'media'
    | 'scanner'
    | 'alertTransport'
    | 'mail'
    | 'evacuationAuthority'
    | 'reliefAuthority'
  >
>;

interface DepHooks {
  onOtp?: (phone: string, code: string) => void;
  log?: { error: (o: object, m: string) => void };
}

export function createDeps(
  config: Config,
  overrides: DepOverrides = {},
  hooks: DepHooks = {},
): { deps: Deps; owned: { store: boolean; storage: boolean } } {
  if (config.RECOVERY_EXISTING_STORE) {
    if (Object.keys(overrides).length) throw new Error('Recovery dependency overrides forbidden');
    validateRecoveryConfig(config);
  }
  if (config.EVAC_PLANNING_SYNTHETIC && (config.NODE_ENV === 'production' || config.AUTH_PROVIDER !== 'mock'))
    throw new Error('Synthetic planning requires non-production mock authentication');
  if (config.CENTRE_REVIEW_SYNTHETIC && (config.NODE_ENV === 'production' || config.AUTH_PROVIDER !== 'mock'))
    throw new Error('Synthetic review requires non-production mock authentication');
  if (overrides.evacuationAuthority && config.NODE_ENV !== 'test')
    throw new Error('Synthetic evacuation authority is test-only; no operational S05 adapter is approved');
  if (config.SYNTHETIC_CHECKOUT && !config.SYNTHETIC_ARRIVAL)
    throw new Error('Synthetic checkout requires isolated synthetic arrival baseline');
  if (config.SYNTHETIC_ARRIVAL && (config.NODE_ENV === 'production' || config.AUTH_PROVIDER !== 'mock' || overrides.evacuationAuthority))
    throw new Error('Synthetic arrival requires nonproduction mock auth and unavailable general authority');
  if (config.SYNTHETIC_ARRIVAL && config.NODE_ENV !== 'test' && (config.DATA_ADAPTER !== 'file' || overrides.store || overrides.clock))
    throw new Error('Synthetic arrival requires owned integrity-guarded file persistence and normal server clock outside tests');
  if (overrides.reliefAuthority && config.NODE_ENV !== 'test')
    throw new Error('Synthetic relief policy is test-only; no operational LGU policy adapter is approved');
  // Real time plus an offset, so POST /dev/clock can time-travel (tests pass a ManualClock).
  const clock = overrides.clock ?? new OffsetClock();
  const ids = overrides.ids ?? randomIdGen;
  const rawStore = overrides.store ?? createDataStore(config, clock, ids);
  if (
    config.FIREBASE_CITIZEN_ONBOARDING &&
    (config.AUTH_PROVIDER !== 'firebase' || config.NODE_ENV === 'production' || !(rawStore instanceof MemoryEngine))
  )
    throw new Error('Onboarding requires isolated Firebase staging store');
  const onboarding = config.FIREBASE_CITIZEN_ONBOARDING
    ? new CitizenOnboarding(
        rawStore as MemoryEngine,
        config.FIREBASE_PROJECT_ID!,
        config.FIREBASE_USER_MAPPING_COLLECTION,
        config.FIREBASE_ONBOARDING_OPEN
          ? 'any'
          : new Set(
              config.FIREBASE_ONBOARDING_EMAIL_ALLOWLIST.split(',')
                .map((v) => v.trim().toLowerCase())
                .filter(Boolean),
            ),
      )
    : undefined;
  // Object storage never runs inside a unit of work (it would hold the Postgres write lock for as long as the bucket
  // takes): units read objects before they run again, and a direct call inside one fails the tests (src/lib/unit-objects.ts).
  const { store, storage } = withUnitObjects(
    withVulnerabilityInvalidation(rawStore),
    overrides.storage ?? createStorage(config, () => clock.now()),
    (operation) => {
      if (config.NODE_ENV === 'test')
        throw new Error(
          `object storage ${operation} inside a unit of work: store the object before the unit, or read it with readObject/objectIntact`,
        );
      hooks.log?.error({ operation }, 'object storage called inside a unit of work; it holds the write lock while it waits');
    },
  );
  const auth =
    overrides.auth ?? createAuthProvider(config, store, clock, ids, hooks.onOtp, onboarding ? (uid) => onboarding.refresh(uid) : undefined);
  const secrets = { filesUrl: localSecret(config, config.FILES_URL_SECRET, '.files-secret') };
  const jobs = new InProcessJobQueue(store, clock, hooks.log);
  const events = new EventBus(store, jobs);
  const channel = overrides.channel ?? createChannel(config);
  const notifier = new Notifier(store, jobs, channel, clock);
  const background = new Background(events, jobs, clock, hooks.log, config.RECOVERY_EXISTING_STORE);
  const payments =
    overrides.payments ?? new MockPaymentProvider(localSecret(config, config.PAYMENTS_WEBHOOK_SECRET, '.payments-secret'), '/api/v1');
  return {
    deps: {
      ...(onboarding ? { onboarding } : {}),
      reliefAuthority: overrides.reliefAuthority ?? new UnavailableReliefAuthority(),
      evacuationAuthority: overrides.evacuationAuthority ?? new NormalRecordedScope(),
      alertTransport: overrides.alertTransport ?? createAlertTransport(config),
      mail: overrides.mail ?? createMail(config),
      media: overrides.media ?? new LocalFfmpegInspector(),
      scanner: overrides.scanner ?? createScanner(config),
      clock,
      ids,
      store,
      refs: new ReferenceSequences(store, clock, referenceFormats(config)),
      auth,
      storage,
      secrets,
      jobs,
      events,
      channel,
      notifier,
      background,
      outputs: overrides.outputs ?? pdfLibRenderer,
      payments,
      idSigner: overrides.idSigner ?? createIdSigner(config),
      cipher: new AesGcmCipher(localSecret(config, config.WALLET_ENC_KEY, '.wallet-key')),
    },
    owned: { store: !overrides.store, storage: !overrides.storage },
  };
}

/** BE-17: the advisory SMS provider SMS_PROVIDER picks (the config already requires its settings), else unavailable. */
function createAlertTransport(config: Config): AlertTransport {
  if (config.SMS_PROVIDER === 'semaphore')
    return new SemaphoreSmsTransport({
      apiKey: config.SEMAPHORE_API_KEY!,
      senderName: config.SEMAPHORE_SENDER_NAME ?? null,
      dailyPartCap: config.SMS_DAILY_CAP,
    });
  if (config.SMS_PROVIDER === 'firebase-twilio')
    return createFirebaseTwilioTransport(config.FIREBASE_PROJECT_ID!, config.SMS_FIRESTORE_COLLECTION, config.SMS_DAILY_CAP);
  return new UnavailableAlertTransport();
}

/** Malware scan of uploads: the scanner FILE_SCAN picks (the config already requires its key). */
function createScanner(config: Config): FileScanner {
  if (config.FILE_SCAN === 'metadefender')
    return new MetaDefenderScanner({
      apiKey: config.METADEFENDER_API_KEY!,
      url: config.METADEFENDER_URL,
      timeoutMs: config.FILE_SCAN_TIMEOUT_S * 1000,
      allowSharing: config.METADEFENDER_ALLOW_SHARING === 'on',
    });
  return new NoFileScanner();
}

function referenceFormats(config: Config) {
  return {
    DR: config.REF_FORMAT_DR,
    AR: config.REF_FORMAT_AR,
    IR: config.REF_FORMAT_IR,
    PAY: config.REF_FORMAT_PAY,
    'MM-RES': config.REF_FORMAT_RESIDENT,
  };
}

/** Sign-up email codes: the sender MAIL_PROVIDER picks (the config already requires its settings). */
function createMail(config: Config): MailSender {
  if (config.MAIL_PROVIDER === 'firebase-trigger-email')
    return createFirebaseTriggerEmail(config.FIREBASE_PROJECT_ID!, config.MAIL_FIRESTORE_COLLECTION);
  if (config.MAIL_PROVIDER === 'smtp')
    return new SmtpMail({
      host: config.SMTP_HOST!,
      port: config.SMTP_PORT,
      user: config.SMTP_USER!,
      password: config.SMTP_PASSWORD!,
      fromEmail: config.MAIL_FROM_EMAIL!,
      fromName: config.MAIL_FROM_NAME,
    });
  if (config.MAIL_PROVIDER === 'log') return new LogMail();
  return new UnavailableMail();
}
