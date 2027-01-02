# Production readiness: keys, storage, jobs, proxy, container, settings

Status: **implemented and tested locally, not production-approved** (Phase 2b, built on `feature/production-readiness`; on `main` since).
Everything here ran on one Windows development machine against local stand-ins: PostgreSQL 16, an S3-compatible test
server (s3rver) and the server process started directly with Node 24. Nothing has run on a hosted service. The
container image in `Dockerfile.production` was **not built or run**, because Docker is not installed on that machine.
The hosting provider, the bucket, the secret store and the production identity provider are open owner decisions
(listed at the end). See also [postgres.md](postgres.md) (database) and [security.md](security.md).

## 1. Signing and encryption keys

### What the server holds

| Setting | What it protects | If it is lost or changed |
|---|---|---|
| `FILES_URL_SECRET` | HMAC of signed file links (`/files/:id/raw?exp&sig`, default 300 s), and of the centre CSV import row tokens (`src/modules/centres/imports.ts`) | Links issued in the last `FILES_URL_TTL_S` and open import previews stop verifying (403); clients ask again |
| `WALLET_ENC_KEY` | AES-256-GCM sealing of wallet ID numbers at rest (key = SHA-256 of the secret, ciphertext `v1.<iv>.<tag>.<ct>`) | **Every sealed wallet number becomes unreadable.** Back it up with (but separately from) the database backups |
| `PAYMENTS_WEBHOOK_SECRET` | HMAC of payment gateway webhooks (mock gateway today) | Webhooks are rejected until the gateway uses the new secret |
| `ID_SIGNING_KEY` | Ed25519 signature of the resident ID QR (JWS, `kid` derived from the public key) | Every QR code already issued fails verification ("unknown key") |
| `AUTH_MOCK_SECRET` | HS256 mock tokens; **development only** (mock auth is refused in production) | Everyone is signed out |
| `DATABASE_URL` (password), `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Access to the database and the bucket | Rotate at the provider (below) |
| `GOOGLE_APPLICATION_CREDENTIALS` (a file path) | Firebase / FCM service account (staging only today) | Rotate in the Google console |

Not keys: `FIREBASE_WEB_API_KEY` is the Firebase web app's public identifier. Refresh tokens, session tokens and
passwords are random per user and stored only as hashes.

### No silent fallback in production

Outside production an unset key is generated (file adapter: once, into `DATA_DIR`, mode 0600; otherwise per process),
so local development needs no setup. With `NODE_ENV=production`:

- `FILES_URL_SECRET`, `WALLET_ENC_KEY`, `PAYMENTS_WEBHOOK_SECRET` and `ID_SIGNING_KEY` must be set, or the server refuses
  to start (`src/config/env.ts`), and the adapters refuse to generate a key even if a config is built by hand
  (`src/lib/local-secret.ts`, `src/adapters/idsign/ed25519.ts`).
- The three symmetric keys need at least 32 characters, no whitespace, no `<` `>` (the `.env.example` placeholder), at
  least 10 different characters, no stretch of 8 or more characters that appears twice (a phrase typed twice), an
  estimated entropy of about 128 bits (`src/config/env.ts`: repeated or sequential stretches and keyboard walks such as
  `key-...key-`, `abcd`, `0000` or `qwer` count as one character each, over the alphabet the value uses), and a
  different value each. The generators below (32 or more random bytes) are far above that (none of 20,000 samples of
  each was refused); 16 random bytes in hex sit right at the floor and about 2 in 100 are refused, so generate 32 or
  more. The check has no dictionary: it stops values typed by hand that repeat, count or walk the keyboard, but a long
  enough phrase passes it, so a passing value is not proof of a random one. Always use a generator.
- `ID_SIGNING_KEY` must decode to an Ed25519 private key (checked in every environment).
- The server prints one line per bad setting, by name, and exits 1. No message or log line contains a key's value
  (`test/unit/production-keys.test.ts` checks the messages, the serialised errors and the process output).

### Generating keys

Generate each value on a trusted machine and put it straight into the host's secret store; never paste it into a
ticket, chat or this repository.

```sh
# FILES_URL_SECRET, WALLET_ENC_KEY, PAYMENTS_WEBHOOK_SECRET (one run per key; 64 base64url characters)
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
# or: openssl rand -base64 48 | tr -d '\n='

# ID_SIGNING_KEY: an Ed25519 private key, PKCS#8 PEM, base64-encoded on one line
node -e "const {generateKeyPairSync}=require('node:crypto');const pem=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});console.log(Buffer.from(pem).toString('base64'))"
# or: openssl genpkey -algorithm ed25519 -out id.pem && base64 -w0 id.pem && shred -u id.pem
```

Moving an existing file store to production keeps its generated keys: `npm run db:import` names the key files it found
in `DATA_DIR`; set each setting to that file's content (`ID_SIGNING_KEY` = base64 of `.id-signing-key.pem`).

### Rotation (documented, not implemented)

Rotation needs design decisions, so none is implemented; until then, **do not change `WALLET_ENC_KEY` or
`ID_SIGNING_KEY` on a system with real data.**

- `FILES_URL_SECRET`: safe to rotate at any time. Set the new value on every instance and restart them; links older
  than `FILES_URL_TTL_S` were expiring anyway. During a rolling restart a link issued by one instance fails on another
  for up to the TTL. Zero-failure rotation would need a second, "previous" secret accepted for one TTL (not built).
- `WALLET_ENC_KEY`: needs a key id in the ciphertext (the `v1.` prefix leaves room for `v2.<kid>.`), decryption with
  old and new keys, and a re-encryption job over `wallet_ids`, plus a decision on where old keys live and when they
  are destroyed. Owner/engineering decision.
- `ID_SIGNING_KEY`: QR codes stay valid for `RESIDENT_ID_YEARS`, so verifiers must accept every public key whose codes
  are still in circulation (a key set by `kid`), and the app must know how to fetch it. Needs a decision on the key
  set, its publication and whether the LGU's managed key (KMS/HSM) replaces a key in an environment variable.
- `PAYMENTS_WEBHOOK_SECRET`: decided with the real gateway (most accept two secrets during a changeover).
- Database and bucket credentials: create the new credential at the provider, set it, restart every instance, then
  revoke the old one.

## 2. Object storage (`STORAGE=s3`)

**Configuration.** `S3_BUCKET` (required), `S3_REGION`, `S3_ENDPOINT` (non-AWS), `S3_FORCE_PATH_STYLE`, `S3_PREFIX`,
`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` (both or neither; neither = the host's own identity) and `S3_SSE`. One adapter
covers AWS S3, Google Cloud Storage (HMAC keys), R2, Spaces and self-hosted S3 servers. No bucket or provider is chosen.

**Private objects.** Keys are server-generated (`YYYY/MM/<uuid>.<ext>`, never from a client) under `S3_PREFIX`. No ACL is
sent, so the bucket's policy decides; the bucket must block public access, and the API credential needs only
`GetObject`, `PutObject`, `DeleteObject` and `ListBucket` on the prefix. Each object carries a `Content-Type` from its
extension (the bytes were type-sniffed at upload) and, with `S3_SSE`, server-side encryption.

**`S3_PREFIX` must be unique per environment** (and so must a bucket used without a prefix). The orphan sweep deletes
any object under the prefix that has a server-style key but no live file row, so two environments sharing a prefix
would delete each other's files. The same holds for `DATABASE_SCHEMA`.

**Limits.** Enforced by the API before anything is stored: size limits per purpose and type (1 MB to 50 MB; a video 25 MB;
`MAX_UPLOAD_BYTES` is 50 MB), types sniffed from the bytes, images re-encoded, one file per request, and `RATE_LIMIT_UPLOAD_PER_MIN`.

**Serving: proxied through the API (kept).** Clients never get bucket URLs. They ask `GET /files/:id/url`, which checks
access and returns a 300-second HMAC link to the API's own `/files/:id/raw`, which re-checks that the file still exists
and is not scoped evidence, then streams the bytes with `nosniff`, a `private` cache policy and the CORS/CORP rules for
`CORS_ORIGINS`.

*Recommendation: keep proxying; do not switch to presigned bucket URLs now.* Presigned URLs would move download traffic
off the API, but:

| | API proxy (current) | Presigned bucket URL |
|---|---|---|
| Revocation | A deleted or re-scoped file stops at once | A URL works until it expires, whatever happens to the record |
| Headers | `nosniff`, CORP per origin, `Content-Disposition`, cache policy set by the API | Depend on the provider; need response-header overrides and bucket CORS for the portal |
| Client changes | None | The URL host becomes the bucket's (app/portal CSP and network allowlists, CORS on the bucket) |
| Cost and load | API bandwidth and memory (objects are buffered, at most 50 MB each) | Provider egress, often a CDN |
| Provider work | None | Signing differs per provider (GCS HMAC, R2, AWS); needs the chosen provider to test against |

It needs a provider choice and client changes, so it is an owner decision. Revisit it if download volume becomes a
cost or memory problem; streaming objects through the API (instead of buffering) is the cheaper first step.

**Deletion and orphans.** Rows are soft-deleted (`deleted_at`) and the object is removed after the change commits.
The hourly `files.cleanup` job marks uploads never attached within `FILES_ORPHAN_HOURS` as deleted and removes their
objects, then removes every object under the prefix with no live row that is more than an hour old (an upload stores its
object seconds before its row, so an in-flight upload is never raced). The age compares the bucket's last-modified time
with the API's clock, so keep both on real time (NTP). Centre original upload intents are protected.

**When storage is down.** Every S3 call has a 3-second connect timeout and a 7-second inactivity timeout (a large
object that keeps moving is never cut off), and the SDK makes 2 attempts, so a service that accepts connections but
never answers fails an operation within about 20 s (14 s when the connection itself succeeds). Any failure other than "no such object" is a
`StorageUnavailableError`, which the API answers as `503 STORAGE_UNAVAILABLE` (the cause is logged with the request id,
never sent).

Object storage is never called inside a database unit of work (`src/lib/unit-objects.ts`; a call inside one fails the
tests), so a slow or unreachable bucket never holds the Postgres write lock: other requests, writes included, carry on
while an upload waits, and only that upload fails.

- **Uploads and generated files** (exports, personal data copies, centre originals) store the object first and record
  its row in a unit of work afterwards. Storage down: 503 and nothing is recorded. Recording fails: the object is removed
  again; if that fails too, or the process stops in between, the orphan sweep removes it once it is an hour old (a
  centre original is kept: its intent key protects it, as before).
- **Reads that check original evidence inside a unit of work** (damage assessments, command incidents, centre originals
  and reviews) read the object with no unit open and then run the unit again with the answer; with storage down they
  answer 503, or report the original as unavailable where the screen already shows that. A unit asks for all the
  objects it needs in one run, so it runs twice however many originals it checks (a review over 50 required originals
  included). The objects are then read four at a time, each object once (a download that checks and sends an original
  reads it once), and the first storage failure stops the reading: a request that needs several objects gets its 503
  after about one S3 timeout (about 20 s), not one per object.
- **Deletes** remove the object after the change committed. A delete during an outage still succeeds for the client;
  the orphan sweep removes the object later.

The readiness probe does not check storage (a bucket call on every probe has a cost); whether to add one is a hosting
decision.

Tested: `test/routes/storage-s3.test.ts` (outage behaviour; `STORAGE=s3` end to end against s3rver under its own
prefixes, which it removes), `test/routes/storage-hang-postgres.test.ts` (Postgres with an S3 endpoint that never
answers: the upload alone fails with 503 after about 14 s, another resident's sign-in succeeds at once, no row is left
and the process keeps running), `test/unit/unit-objects.test.ts` and the storage contract suite
(`MILAGROS_S3_TEST_ENDPOINT`).

## 3. Background jobs

The outbox and job queue live in the data store (`jobs`, `outbox_events`), so they work the same on every adapter and
survive restarts on the file and Postgres adapters.

- **Claim and lease.** A worker claims a due job with a version-checked update to `running`; `run_at` then holds the
  lease deadline (`JOB_LEASE_MS`, 10 minutes). Two instances never run a job at the same time while its lease holds.
- **Crash.** A job still `running` after its lease lost its worker. The next pass reclaims it and counts the lost run as
  a failed attempt (`last_error` says the lease expired); on the last allowed attempt the job goes `dead` instead of
  running again, so a job that crashes its worker cannot loop forever.
- **Retry and dead-letter.** A failure is retried after 1 s, 2 s, 4 s, ... up to `max_attempts` (default 5), then the job
  is `dead` and kept with its `last_error`: the `jobs` table is the dead-letter list.
- **Idempotency.** Enqueue keys are unique (an event becomes one job per handler, `<event>:<handler>`; recurring jobs one
  per slot, so several instances never schedule a slot twice). A run that outlives its lease could overlap the
  reclaimed run, so handlers are written to be idempotent (broadcast chunks per recipient, exports check their state);
  its outcome is written only while its claim holds, so a late run never overwrites the newer one's result.
- **Shutdown.** The loop finishes the job it is running, records its outcome before the database pool closes, and
  claims nothing more: due jobs it had not started (a backlog) stay `pending`, with no attempt counted, for the next
  worker. A job still running when `SHUTDOWN_TIMEOUT_MS` runs out is given back to the queue before the process exits
  (`pending`, due now, attempt not counted, `last_error` says it was released), with at most one more second for that
  write; its handler may have done part of its work, which is safe because handlers are idempotent. The release only
  applies while the job is still running under this worker's claim with no outcome; a handler that returns while (or
  after) it is being released still records its outcome over the release, so a finished job never runs again because
  of a shutdown. Only a crash (or
  a release that could not be written) leaves a job `running`; it is reclaimed after its lease and that run counts as
  an attempt.
- **Visibility.** Each failure is logged at error level (`job failed; will retry`, `job failed permanently`, with the job
  name, id, attempt and message). `npm run jobs:status` (read-only, safe next to a running server) prints counts per
  job and status, pending jobs overdue by more than a minute (no worker running?), runs that lost their worker, and the
  latest dead jobs, without payloads; `--json` for monitoring, `--check` exits 1 when a job went dead in the last 24 h
  or a job is overdue, for a cron alert. There is no staff screen or metrics endpoint: who may see job failures is a
  permission decision for the owner.

**Running the worker apart from the API.** Run the same image twice with the same settings, except:

- API instances (behind the load balancer): `BACKGROUND_WORKER=off`. They write jobs and events and never run them.
- One or more worker instances (not in the load balancer's pool): `BACKGROUND_WORKER=on`. Several are safe (claims), one
  is enough. A worker still listens on `PORT` for its health check; keep that port private.

Without any `on` instance nothing is sent and `jobs:status` reports overdue jobs. With the file or memory adapter the
worker must be the same process as the API (they cannot share a store); separate workers need `DATA_ADAPTER=postgres`.

## 4. API security and the reverse proxy

| Concern | Behaviour |
|---|---|
| Client IP | `TRUST_PROXY` = the hop count or proxy IPs/CIDRs; default `false` (directly exposed). Production refuses what would let a client set its own IP: `true`; a hop count above 5; a range wider than /8 for IPv4 or IPv6 or /104 for IPv4-mapped IPv6 (catch-alls such as `0.0.0.0/0`, `::/0` and `::ffff:0:0/96` in any spelling, also inside a list); and ranges that together cover every IPv4 or IPv6 address (`0.0.0.0/1,128.0.0.0/1`). Addresses are parsed, not matched as text; one that is not an address or CIDR is refused in every environment. |
| CORS | Exact origins only (`scheme://host[:port]`, no path); `*` is refused, also inside a host (`https://*.example.org`); production needs https. Credentials off; explicit allowed headers. |
| Headers | `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a `default-src 'none'` CSP on API responses, CORP, `Permissions-Policy`, `no-store` on anything sent with a token, HSTS in production. |
| Body size | JSON (and payment webhooks) 1 MB; multipart 1 file, 5 fields, per-purpose size up to 50 MB; the sandbox alert webhook 10,000 characters. |
| Rate limits | Per user, else per IP (the real client behind a trusted proxy), per route class; auth also per identifier plus an IP ceiling. In process: with several instances each has its own budget (a shared store is an open item). |
| Errors | Every error is `{error:{code,message,details}}`; a crash is `500 INTERNAL` with no message, stack or path; the full error is logged with the request id. |
| Logs | Request lines carry method, path, client IP and request id, never headers. Query values are replaced by `[redacted]` unless the parameter is a known filter (`src/lib/log-redaction.ts`), so signed-link signatures, search terms and identifiers stay out. Bodies are never logged. |

### Reverse proxy guidance (generic; no provider chosen)

Terminate TLS at the proxy or load balancer and forward plain HTTP to the API on a private network.

- **Client IP.** The proxy must set `X-Forwarded-For` (append the client address) and `X-Forwarded-Proto`, and the API
  must trust exactly the proxies in front of it: `TRUST_PROXY=1` for one proxy, the number of hops for a chain (CDN →
  load balancer → proxy = 3; production accepts at most 5), or the proxies' addresses (`TRUST_PROXY=10.0.0.0/8`; very
  broad ranges are refused in production, see the table above). A hop count must equal the real
  number of proxies in front of the API: one too many lets a client add its own `X-Forwarded-For` entry and choose its
  IP (and with it its per-IP rate limit); one too few makes every request look like it comes from a proxy. The server
  cannot check the count, so prefer the proxies' addresses when they are fixed. Never expose the API port directly
  while trusting proxies: a direct client could then forge `X-Forwarded-For`.
- **Public URL.** Set `PUBLIC_BASE_URL=https://api.<domain>` so signed links point at the public host, not the internal one.
- **Upload size.** Allow request bodies a little over the largest upload (50 MB file + multipart overhead): nginx
  `client_max_body_size 55m;`, Caddy `request_body { max_size 55MB }`. Larger requests are refused by the API anyway.
- **Timeouts.** Uploads on slow mobile links take time: allow at least 60 s of read time for request bodies, and do not
  buffer whole uploads to disk unnecessarily.
- **TLS and HSTS.** The API sends HSTS in production, so serve the API host over HTTPS only and redirect HTTP to HTTPS.
- **Health checks.** Load balancer: `GET /api/v1/health/ready` (503 while the database is unreachable). Liveness (process
  up): `GET /api/v1/health/live`. Do not route `/api/v1/health/*` from the internet if you prefer not to show adapter
  names.
- **Graceful drains.** On deploys, stop sending new requests to an instance before it gets SIGTERM, or rely on the API
  refusing new connections and finishing in-flight ones within `SHUTDOWN_TIMEOUT_MS`.

nginx (sketch):

```nginx
server {
    listen 443 ssl;
    server_name api.example.org;              # placeholder
    # ssl_certificate / ssl_certificate_key from the host's certificate management
    client_max_body_size 55m;
    client_body_timeout 60s;
    location / {
        proxy_pass http://127.0.0.1:3000;     # or the private address of the API instances
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Request-Id $request_id;
        proxy_read_timeout 60s;
    }
}
```

Caddy (sketch; Caddy obtains certificates itself and sets `X-Forwarded-For`/`-Proto`):

```caddy
api.example.org {
    request_body {
        max_size 55MB
    }
    reverse_proxy 127.0.0.1:3000
}
```

With either, run the API with `TRUST_PROXY=1` (one proxy) and `HOST` bound to the private interface.

## 5. Container and shutdown

`Dockerfile.production` (the staging `Dockerfile.staging` is unchanged): two stages, `npm ci --omit=dev
--ignore-scripts`, source owned by root and read-only to the non-root `node` user, only `/var/lib/milagros/{data,uploads}`
writable, `NODE_ENV=production`, no `.env` or key file in the image (`.dockerignore`), `HEALTHCHECK` against
`/api/v1/health/live`, `STOPSIGNAL SIGTERM`. Pin the base image by digest when a release process exists.

**Not verified: the image was never built**, because Docker is not installed on the development machine. What was
verified instead, by running `node --import tsx src/server.ts` (the image's `CMD`) directly: a production config
(Postgres throwaway schema with `DATABASE_MIGRATIONS=apply`, `STORAGE=s3` against s3rver, generated keys, port 3457)
answered `/health/live` 200 and `/health/ready` 200, the `HEALTHCHECK` command exited 0, HSTS was sent, and SIGTERM led
to "shut down cleanly" and exit 0.

**Shutdown** (`src/server.ts`, `src/app.ts`): SIGTERM or SIGINT stops accepting connections (a keep-alive request that
arrives meanwhile gets 503), lets in-flight requests finish, stops the background loop after its current job (the rest of a
backlog stays pending), then closes the database pool and the storage client, in that order, and exits 0. After
`SHUTDOWN_TIMEOUT_MS` (default 8 s, below Docker's default 10-second stop timeout; give the container a longer stop
timeout if requests or jobs can be slow) it gives a still-running job back to the queue and exits 1 within about one
more second; a second signal exits at once. `test/routes/graceful-shutdown.test.ts` starts the real server on a
free port. On Windows a child process cannot receive a POSIX signal, so the test delivers it through a test-only stdin
bridge to the server's own handlers; the real-SIGTERM case runs on Linux and macOS only.

Database migrations run as a separate release step with a privileged role, before the new version starts (see
[postgres.md](postgres.md)): `node --import tsx scripts/db-migrate.ts` in the same image.

## 6. Settings reference

Every setting the server reads. "Prod" = required for `NODE_ENV=production` to start (or required by the adapter
named). "Secret" = keep it in the host's secret store; never commit, log or bake it into an image.
`test/unit/settings-docs.test.ts` fails when a setting in `src/config/env.ts` is missing here or in `.env.example`.

| Setting | Prod | Default | Secret | Notes |
|---|---|---|---|---|
| `NODE_ENV` | `production` | `development` | | `development`, `test`, `production` |
| `HOST` | | `127.0.0.1` | | `0.0.0.0` in a container |
| `PORT` | | `3000` | | |
| `PUBLIC_BASE_URL` | set it | from the request | | Public origin for absolute links |
| `LOG_LEVEL` | | `info` | | |
| `SHUTDOWN_TIMEOUT_MS` | | `8000` | | Graceful shutdown limit |
| `BUILD_COMMIT` | Recommended | unset (unknown) | | Git SHA of the build, shown by `GET /health/live` (`build.commit`). Set at build time (`docker build --build-arg BUILD_COMMIT=$(git rev-parse --short HEAD)`). 7-40 lowercase hex; empty counts as unset (BE-07) |
| `BUILT_AT` | Recommended | unset (unknown) | | Build time, ISO 8601 with offset, shown by `GET /health/live` (`build.built_at`); empty counts as unset (BE-07) |
| `CORS_ORIGINS` | https only | `http://localhost:4200` | | Exact origins; `*` refused |
| `TRUST_PROXY` | not `true`, at most 5 hops, no range wider than /8 (/104 IPv4-mapped) | `false` | | Hop count (= the real number of proxies) or proxy IPs/CIDRs |
| `DATA_ADAPTER` | | `file` | | `memory`, `file`, `postgres` |
| `DATA_DIR` | | `./data` | | File adapter data |
| `DATABASE_URL` | with postgres | | yes | Contains the password |
| `DATABASE_SCHEMA` | | `milagros` | | Unique per environment |
| `DATABASE_POOL_MAX` | | `10` | | Per instance |
| `DATABASE_MIGRATIONS` | not `off` | `check` in production, else `off` | | See postgres.md |
| `AUTH_PROVIDER` | `none` only today | `mock` | | Production refuses `mock` and `firebase` |
| `TEST_DATA_LABELS` | `shown` | `shown` | | `hidden` sends `test_data: false` on a demo staging server (no "Test data" badge); production refuses `hidden` |
| `AUTH_TOKEN_TTL_S` | | `43200` | | |
| `AUTH_REFRESH_TTL_S` | | `2592000` | | |
| `AUTH_MOCK_SECRET` | (mock refused) | generated | yes | Dev only |
| `AUTH_MOCK_OTP_CODE` | (mock refused) | `123456` | | Dev only |
| `SEED_DEMO_ON_BOOT` | | on in development | | Mock auth only |
| `SEED_DEMO_REQUESTS` | | `true` | | With the demo users |
| `SEED_DEMO_CENTRES` | | `true` | | With the demo users: sample centre profiles, shared publicly |
| `FIREBASE_PROJECT_ID` | with `NOTIFY=fcm` or `SMS_PROVIDER=firebase-twilio` | | | |
| `FIREBASE_WEB_API_KEY` | (firebase refused) | | | Public identifier |
| `FIREBASE_USER_MAPPING_COLLECTION` | | `milagros_user_mappings` | | |
| `FIREBASE_CITIZEN_ONBOARDING` | (refused) | `false` | | Staging only |
| `FIREBASE_ONBOARDING_EMAIL_ALLOWLIST` | | empty | | Synthetic test emails |
| `FIREBASE_ONBOARDING_OPEN` | (refused) | `false` | | Staging only: any email may sign up; the allowlist is not read |
| `SIGNUP_CONTACT_VERIFICATION` | | `off` | | `required`: sign-up needs a verified email or mobile (docs/signup-codes.md) |
| `FIREBASE_PASSWORD_RESET` | | `off` | | `on`: forgotten passwords and the first password of staff. The server's Google identity needs the role Firebase Authentication Admin (`firebaseauth.users.update`) |
| `PORTAL_URL` | | | | The admin portal's address, for the password link in the email to staff |
| `MAIL_PROVIDER` | | `none` | | Sign-up and password emails: `smtp` or `firebase-trigger-email` (`log` refused) |
| `SMTP_HOST` | with `MAIL_PROVIDER=smtp` | | | e.g. `smtp.gmail.com` |
| `SMTP_PORT` | | `587` | | STARTTLS required; `465` is TLS from the start |
| `SMTP_USER` | with `MAIL_PROVIDER=smtp` | | | Gmail: the address |
| `SMTP_PASSWORD` | with `MAIL_PROVIDER=smtp` | | yes | Gmail: an app password. Never logged |
| `MAIL_FROM_EMAIL` | with `MAIL_PROVIDER=smtp` | | | Gmail: the same as the login |
| `MAIL_FROM_NAME` | | `Milagros, Masbate` | | The sender name residents see |
| `MAIL_FIRESTORE_COLLECTION` | | `milagros_mail` | | The Trigger Email extension's collection |
| `FILES_URL_SECRET` | yes | generated outside production | yes | Section 1 |
| `WALLET_ENC_KEY` | yes | generated outside production | yes | Section 1 |
| `PAYMENTS_WEBHOOK_SECRET` | yes | generated outside production | yes | Section 1 |
| `ID_SIGNING_KEY` | yes | generated outside production | yes | Base64 of an Ed25519 PKCS#8 PEM |
| `STORAGE` | | `local` | | `local`, `memory`, `s3`; several instances need `s3` |
| `UPLOADS_DIR` | | `./uploads` | | `STORAGE=local` |
| `FILES_URL_TTL_S` | | `300` | | |
| `FILES_ORPHAN_HOURS` | | `24` | | |
| `IMAGE_ASPECT_TOLERANCE` | | `0.03` | | |
| `S3_BUCKET` | with s3 | | | |
| `S3_REGION` | | `us-east-1` | | |
| `S3_ENDPOINT` | | AWS | | |
| `S3_FORCE_PATH_STYLE` | | `false` | | |
| `S3_PREFIX` | | bucket root | | Unique per environment |
| `S3_ACCESS_KEY_ID` | | host identity | yes | With the secret key, or neither |
| `S3_SECRET_ACCESS_KEY` | | host identity | yes | |
| `S3_SSE` | | none | | `AES256` or `aws:kms` |
| `FILE_SCAN` | | `none` | | `metadefender` scans every upload before it is stored ([file-scan.md](file-scan.md)) |
| `METADEFENDER_API_KEY` | with `FILE_SCAN=metadefender` | | yes | Paid licence only; never logged |
| `METADEFENDER_ALLOW_SHARING` | | `off` | | `on` allows a free key, whose files are shared: test servers only, refused in production |
| `METADEFENDER_URL` | | `https://api.metadefender.com/v4` | | A regional host keeps the files in that region |
| `FILE_SCAN_TIMEOUT_S` | | `45` | | 5 to 75; then the upload is refused |
| `BACKGROUND_WORKER` | | `on` | | Section 3 |
| `NOTIFY` | | `mock` | | `fcm` needs Google credentials |
| `SMS_PROVIDER` | | `none` | | `semaphore` or `firebase-twilio` sends advisory SMS ([sms.md](sms.md)) |
| `SMS_FIRESTORE_COLLECTION` | | `messages` | | `firebase-twilio`: the Twilio extension's collection |
| `SEMAPHORE_API_KEY` | with `SMS_PROVIDER=semaphore` | | yes | Never logged |
| `SEMAPHORE_SENDER_NAME` | | account default (`SEMAPHORE`) | | A registered sender name, 1-11 letters, digits or spaces |
| `SMS_DAILY_CAP` | | `500` | | SMS parts (credits) per Manila day; past it nothing is sent |
| `RATE_LIMIT` | | on (off under `NODE_ENV=test`) | | |
| `RATE_LIMIT_AUTH_PER_MIN` | | `10` | | |
| `RATE_LIMIT_AUTH_IP_PER_MIN` | | `120` | | |
| `RATE_LIMIT_UPLOAD_PER_MIN` | | `30` | | |
| `RATE_LIMIT_WRITE_PER_MIN` | | `120` | | |
| `RATE_LIMIT_READ_PER_MIN` | | `600` | | |
| `PAYMENTS` | | `mock` | | Only value |
| `PAYMENT_CONFIRM_ON_SUBMIT` | | `true` | | |
| `PAYMENT_CHECKOUT_MINUTES` | | `30` | | |
| `REF_FORMAT_DR` | | `DOK-{YYYY}-{####}` | | Dokyu (owner, 24 Nov 2026; DR- before) |
| `REF_FORMAT_AR` | | `TUL-{YYYY}-{####}` | | Tulong (owner, 24 Nov 2026; AR- before) |
| `REF_FORMAT_IR` | | `IR-{YYYY}-{####}` | | |
| `REF_FORMAT_PAY` | | `PAY-{YYYY}-{####}` | | |
| `REF_FORMAT_RESIDENT` | | `MM-RES-{YYYY}-{####}` | | |
| `CLAIM_CODE_DAYS` | | `30` | | |
| `RESIDENT_ID_YEARS` | | `3` | | 1, 3 or 5 |
| `OUTPUT_SEAL_APPROVED` | | `false` | | LGU approval |
| `ID_QR_APPROVED` | | `false` | | LGU approval |
| `INCIDENT_REPORTER_CONTACT` | | `off` | | Q-17 (DPO) decision |
| `SAKUNA_EXPORT_PERSONAL` | | `off` | | Q-17 (DPO) decision |
| `CENTRE_REVIEW_SYNTHETIC` | (refused) | `false` | | Synthetic fixture |
| `EVAC_PLANNING_SYNTHETIC` | (refused) | `false` | | Synthetic fixture |
| `SYNTHETIC_ARRIVAL` | (refused) | `false` | | Synthetic fixture |
| `SYNTHETIC_CHECKOUT` | (refused) | `false` | | Synthetic fixture |
| `RECOVERY_EXISTING_STORE` | | `false` | | Set in code by the recovery launcher, not from the environment |
| `RECOVERY_ORIGINAL_DATA_DIR` | | | | Recovery launcher only |

Read outside `src/config/env.ts`:

| Variable | Read by | Notes |
|---|---|---|
| `ENV_FILE` | config loader, scripts | Settings file (default `.env.local`; the image sets `/nonexistent`) |
| `GOOGLE_APPLICATION_CREDENTIALS` | Google SDK (FCM, Firebase) | Path to a service-account key file kept outside the repo and image (secret file) |
| `AWS_*` (`AWS_ACCESS_KEY_ID`, `AWS_PROFILE`, ...) | AWS SDK default chain | Only when `S3_ACCESS_KEY_ID` is unset |
| `FIREBASE_AUTH_EMULATOR_HOST`, `FIRESTORE_EMULATOR_HOST` | Firebase gateway | Local emulator tests only |
| `MILAGROS_PG_TEST_URL`, `MILAGROS_S3_TEST_*`, `MILAGROS_TEST_*`, `TEST_CONCURRENCY` | tests | Never in a deployment |
| `MILAGROS_CLIENTS_DIR`, `BENCH_GOLDEN` | scripts, bench | Development tools |

## 7. Dependency audit (9 Nov 2026)

`npm audit`: 17 moderate (7 with `--omit=dev`), no high or critical. Nothing was changed: every fix npm offers is a
major-version change.

- **`uuid` < 11.1.1 (GHSA-w5hq-g745-h8pq), runtime**, via `firebase-admin@13.10.0` → `@google-cloud/firestore` →
  `google-gax` and `@google-cloud/storage` → `teeny-request` (uuid 9.0.1). The flaw is a missing bounds check in `v3`,
  `v5` and `v6` when the caller passes an output buffer. **Not reachable here:** both callers only use `v4()` without a
  buffer (`google-gax/build/src/util.js`, `teeny-request/build/src/index.js`), this app never calls `uuid` itself
  (it uses `crypto.randomUUID`), and `firebase-admin/storage` is not imported. Firebase is opt-in and staging-only.
  **No non-breaking fix:** 13.10.0 is the newest 13.x; the fix is `firebase-admin@14`, a major version that needs
  Node 22+ (`engines` here allow 20.19). Forcing `uuid@11` under `google-gax` with an `overrides` entry would replace a
  major version under a library that declares `^9`. Upgrade to `firebase-admin@14` as its own change (and raise
  `engines`), with the Firebase tests and emulator suites.
- **`minimatch` 7.0.0 - 11.0.0 (GHSA-g3hv-75wg-m249, ReDoS-style glob amplification), development only**, via
  `eslint@10` → `@eslint/config-array`, which also flags `eslint`, `@eslint/js` and `typescript-eslint`. Only ESLint uses
  it, on this repository's own config globs; nothing in production installs it (`npm ci --omit=dev`). npm's only fix is
  downgrading to `eslint@9` (breaking). Wait for an `@eslint/config-array` release with a fixed `minimatch`.

Re-run `npm audit` and `npm audit --omit=dev` on every dependency change.

## 8. The staging server (OPS-02, owner confirmed 12 Nov 2026)

- `https://milagros-api.staging.lguids.com.ph` runs on the Linode **LGUIDS-SHARED-LINODE**: a Linode 2GB
  (`g6-standard-1`, $12/month), region `ap-south`, created 30 Aug 2026, **Linode backups off**. Caddy answers in front
  of the API. DNS for `lguids.com.ph` is not hosted at Linode.
- Around 9 Nov 2026 (before Sakuna v2) it reported 560 OpenAPI paths, with adapters data=file, auth=firebase,
  storage=local, notify=mock and payments=mock, and an uptime of about 2 days.
  From BE-07 on, `GET /api/v1/health/live` reports `build.commit` when a build sets `BUILD_COMMIT`.
- On 12 Nov 2026 it ran commit `bbebb24` as one plain `docker run` container (`milagros-staging-bbebb24`, stock Node
  image, source run with tsx from `/srv/milagros-support-staging/main-bbebb24-…`), reached by eBPCO's Caddy container
  through the network alias `milagros-food-20261102-r1`. The full layout is in `docs/staging-deploy.md` §1.
- The VM is **shared** with Taytay, Esperanza and eBPCO. Deploys touch only Milagros containers and folders, never
  restart Caddy or another service (Caddy gets a `reload`), and archive the data and uploads before each deploy (the
  last 5 are kept). With Linode backups off, those archives are the only backups. How to deploy:
  `docs/staging-deploy.md` (OPS-03; not yet installed on the VM).

## 9. Decisions for the owner (not made here)

- Hosting provider, the reverse proxy/load balancer in front of the API, TLS certificates and the domain.
- The secret store, and whether keys live in environment variables or a KMS/HSM (especially `ID_SIGNING_KEY`).
- Key rotation design for `WALLET_ENC_KEY` and `ID_SIGNING_KEY` (section 1).
- The bucket, provider and region; `S3_SSE`; lifecycle/backup rules; whether readiness should check storage.
- Presigned bucket URLs versus the API proxy (section 2; recommendation: keep the proxy).
- Who may see job failures in the portal, if anyone (a permission decision); alerting on `npm run jobs:status -- --check`.
- A shared rate-limit store for several instances.
- Production identity provider (production sign-in is blocked until one is approved).
- The `firebase-admin@14` upgrade (Node 22+).
