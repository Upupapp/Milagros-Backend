# Plug-in checklist: ports and what a real adapter must pass

Every piece of infrastructure sits behind a port in `src/ports`. A real adapter is "done" when it passes the listed suites unchanged and the whole `npm run check` stays green with it selected by config. No route or module code should change.

| Port | Local adapter(s) today | Real adapter (infra phase) | Must pass |
|---|---|---|---|
| `DataStore` / `Repository` (`repository.ts`) | memory, file (JSON, single process) | Postgres (Cloud SQL) | `test/contract/repository.contract.ts` (CRUD, unique indexes, optimistic versions, transactions roll back, list/cursor, reference sequences). Run it the way `memory.contract.test.ts` / `file.contract.test.ts` do. Then the full route suite on the adapter. Add indexes for the scans noted in sprint reports (queues, dashboard, search, delivery stats). |
| `StorageProvider` (`storage.ts`) | memory, local disk | Cloud Storage bucket (private, CMEK) | `test/contract/storage.contract.ts` (byte-exact get, overwrite, list with size/mtime, idempotent delete, rejects non-server keys). Signed URLs stay app-signed (`FILES_URL_SECRET`) or move to bucket V4 signing behind `/files/:id/url`. Add virus scanning (`scan_status`). |
| `AuthProvider` (`auth.ts`) | mock (HS256, password and phone OTP) | Firebase Auth / Identity Platform | `test/routes/auth.test.ts` and `register.test.ts` with the adapter: verifyToken, token_version revocation, OTP start/verify, createIdentity. `NODE_ENV=production` refuses mock auth (config guard). |
| `JobQueue` (`jobs.ts`) | in-process (rows in the data store, interval scheduler) | pg-boss on Postgres, or Cloud Tasks + Scheduler | `test/unit/events-jobs.test.ts`: idempotency key, `runAt`, retries with backoff, `every`, at-least-once handlers. Jobs today: notify.push, broadcast.send, events.remind, privacy.export, privacy.erase, export.csv, retention.sweep, files.cleanup, duplicates.scan, payments.expire, programs.autoclose. |
| Outbox events (`modules/events`) | in-process dispatcher | same code on Postgres (LISTEN/NOTIFY optional) | Handlers must stay idempotent (notifier dedupes by event and dedupe_key). |
| `NotificationChannel` (`notify.ts`) | mock (records the FCM v1 message); **FCM** (`NOTIFY=fcm`, `adapters/notify/fcm.ts`) | done for push; SMS gateway for OTP/text still to come | `events-jobs.test.ts` push cases (no double send on retry, `failed`/`no_device` logging) and `fcm-channel.test.ts` (Admin SDK message shape; a token Firebase rejects as unregistered or invalid drops the device and is not retried; other failures retry). Needs `FIREBASE_PROJECT_ID` and Google credentials whose identity has the "Firebase Cloud Messaging API Admin" role. |
| `PaymentProvider` (`payments.ts`) | mock gateway (signed webhooks, settlement report) | PayMongo / Maya / GCash aggregator | `test/routes/payments.test.ts`: checkout, webhook signature (`WebhookSignatureError`), replay-safe events, refunds, reconciliation. Settlement mode is still an open decision. |
| `IdSigner` (`id-signer.ts`) | Ed25519 (key in DATA_DIR or env) | KMS-held Ed25519 key | `test/routes/resident-id.test.ts` QR sign/verify and `publicJwk`. `ID_QR_APPROVED` gates use. Key rotation needs a `kid`. |
| `FieldCipher` (`field-cipher.ts`) | AES-256-GCM (key in DATA_DIR or env) | KMS envelope encryption | `test/routes/wallet.test.ts` (sealed ID numbers never leave in clear). |
| Output renderer (`requests/output.ts`) | pdf-lib (Helvetica) | same, with embedded fonts and the approved seal | `test/routes/master-file-output.test.ts`. `OUTPUT_SEAL_APPROVED` gates the seal. |
| `Clock`, `IdGen` | system / manual | system | Already final. Tests inject `ManualClock`. |
| Rate limiter (`plugins/security.ts`) | in-process fixed window | Redis or Cloud Armor (multi-instance) | `test/routes/hardening.test.ts` rate-limit case. Set `trustProxy` behind the load balancer so `req.ip` is the client. |

**Before go-live (all adapters)**
- Secrets come from Secret Manager, never from DATA_DIR files.
- `npm audit --omit=dev` is clean (0 at freeze).
- Run the k6 smoke (`load/k6-smoke.js`) against staging.
- Retention periods must be set by the LGU; the sweep and deletions do nothing until then.
