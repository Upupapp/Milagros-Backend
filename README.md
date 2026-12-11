# Milagros Backend

Node.js backend for the **Milagros, Masbate** citizen app ([`Upupapp/Milagros-Mobile`](https://github.com/Upupapp/Milagros-Mobile))
and its admin portal ([`Upupapp/Milagros-Admin-Portal`](https://github.com/Upupapp/Milagros-Admin-Portal)).

**Status (8 Nov 2026): version 1.18.0, not deployed, not approved for production.** The 28 core sprints and the API v1
freeze are done, followed by the BE-S01 to BE-S10 module work (see [`docs/api-changelog.md`](docs/api-changelog.md)).
It runs locally on local adapters by default; some real adapters exist but are opt-in and unapproved (see
[Infrastructure status](#infrastructure-status-8-nov-2026)). The original plan (codebase review, architecture, entities,
API surface, sprints, open questions) is in [`docs/backend-sprint-plan.md`](docs/backend-sprint-plan.md). Repo rules:
[`AGENTS.md`](AGENTS.md).

## Ground rules

- **Fastify 5 + TypeScript** (Node 24), zod schemas, OpenAPI at `/docs`, tests in every sprint (`npm run check`).
- **Local adapters by default:** everything sits behind interfaces (ports), and the defaults are local:
  in-memory / JSON-file data layer, mock auth provider (demo users and roles from the Admin Portal access model),
  local disk file storage, mock notification channel, mock payment provider. Real adapters (Firebase Auth staging,
  FCM, Postgres, S3) are opt-in by config and none is approved for production; no cloud servers and no deploys.
- **API shapes kept from the inherited contract:** `GET /api/v1/auth/me` (status, access_level, capabilities) and
  server-assigned references `DOK-YYYY-####` (Dokyu), `TUL-YYYY-####` (Tulong), `IR-YYYY-####` (Sakuna). Dokyu and
  Tulong printed `DR-` and `AR-` until the owner's decision of 24 Nov 2026; requests filed before keep those numbers.
- **No GitHub Actions** (no CI credits). The gate is a local pre-push hook running `npm run check`.
- **Synthetic data only.** Never commit a real person's data, an ID scan, a secret or a key.
- **Status labels come from the mobile app** (`lib/theme/app_status.dart`); never invent one.
- Pushing, merging and any deploy need the owner's approval via the Engineering Lead.

## Data layer (Sprint 2)

Code only sees the ports in `src/ports/` (`Repository<T>`, `UnitOfWork`, `Clock`, `IdGen`). Two adapters implement them:
`memory` (tests) and `file` (dev: one `data/<collection>.json` per collection, temp-file + rename writes, a `.lock`
single-writer lock). Both pass the contract suite in `test/contract/repository.contract.ts`; the Postgres adapter
(`DATA_ADAPTER=postgres`, on `main`, opt-in) passes it too when `MILAGROS_PG_TEST_URL` points at a database, and has numbered
migrations, a JSON-file import and a Postgres run of the whole suite ([docs/postgres.md](docs/postgres.md)). Rows carry `version` for optimistic concurrency; `store.run(fn)` is all-or-nothing.
`store.read(fn)` is the read-only unit of work (round 2, 23 Nov 2026): one consistent snapshot, no write lock, so pages
that only read never queue behind writes on Postgres; any write inside it is refused. Lists and figures that must see
every row either do (counted in the database where they can) or refuse with `409 TOO_MANY_RECORDS`
(`src/lib/row-limits.ts`); none answers from the first 500 rows without saying so.
Reference numbers (`DOK-/TUL-/IR-/PAY-/PR-/DP-/IMP-/DUP-/MM-RES-YYYY-####`, `src/modules/reference/sequences.ts`) come from gapless per-year counters in Manila time; sample and demo numbers have the same shape (standards batch 4).

## Architecture and hot paths (v1 review sweep)

- **Layers:** `src/modules/<area>/` (routes → services) talk to infrastructure only through `src/ports/`. Concrete
  adapters live in `src/adapters/` and are chosen in the composition roots (`src/container.ts`, `src/app.ts`,
  `src/wiring/`, which also registers the cross-module domain-event handlers). `test/unit/architecture.test.ts` enforces
  this, forbids importing another module's routes, and forbids swallowed errors (empty `catch`, `catch(() => null)`).
- **Shared helpers:** `lib/errors` (envelope, `errorResponses`, `rethrowAuthError`), `lib/pagination` (`pageAfterId`,
  `keysetPageDesc` for in-memory read models), `lib/objects` (`definedOnly` for PATCH bodies), `lib/time` (Manila
  day/month ranges), `lib/casing` (camelCase → snake_case input shim), and `access/service`
  (`assertInScope`, `assertAudienceInScope`, `scopeIn` / `scopeList`).
- **Indexed reads:** the `Repository` port has `find({where, in, range, order, limit})`, `countBy` and `project`, plus
  `DataStore.revision(collection)`. Collections declare their secondary indexes in `src/data/collections.ts`; the
  memory/file engine keeps hash and sorted indexes in step with each unit of work. These map to plain `WHERE … IN …
  ORDER BY … LIMIT` and `CREATE INDEX` in Postgres. Declare an index whenever you add a query on a new field.
- **Auth sessions (v1.1):** `POST /auth/sign-in` / `/auth/otp/start` / `/auth/refresh` / `/auth/sign-out` go through the
  `AuthProvider` port (`refresh`, `revokeSession`). Tokens carry a session id; `auth_revocations` denylists signed-out
  sessions, and devices are tied to the session that registered them. `/dev/auth/*` stays for local tooling.
- **Fan-out:** broadcasts and opt-in/advisory notices are written by `broadcast.chunk` / `notify.fanout` jobs in units
  of at most 200 recipients (`FANOUT_CHUNK`), so no single transaction grows with the audience.
- **Duplicates:** the nightly scan compares only accounts sharing a blocking key (normalised first + last name with
  birthdate, mobile, email), not every pair.
- **Benchmark:** `npm run bench -- 5000 3000` seeds 5,000 residents (10k requests, 20k notifications/delivery
  rows/audit rows) and 3,000 accounts for the duplicate scan, then prints timings as JSON. Baselines are in
  `bench/results/`. `npx -y knip@5` lists unused files, exports and dependencies (`knip.json`); it is a manual check.

| Hot path (bench, 5,000 residents) | Before (2d96185) | After |
|---|---|---|
| Staff dashboard | 184 ms | 29 ms |
| Work queue | 143 ms | 24 ms |
| Search (warm / right after a write) | 355 ms | 108 / 234 ms |
| Delivery log page | 31 ms | 0.8 ms |
| Broadcast send to 5,003 residents | 14.7 s in one transaction | 0.7 s in 26 chunks of ≤ 200 |
| Duplicate scan, 3,000 accounts | 9.5 s | 42 ms (same 60 pairs) |

## Mock auth (Sprint 3)

`AuthProvider` port → `MockAuthProvider` (HS256 tokens with expiry; refused when `NODE_ENV=production`).
Demo accounts load on boot in development (`SEED_DEMO_ON_BOOT`), all synthetic, password `demo`:

| Who | Sign in with | State |
|---|---|---|
| Perlita Quiambao (MM-RES-2024-9002) | `perlita.quiambao@example.com` or `0919 000 9002` | Approved → Verified (Dokyu, Tulong) |
| Nicanor Sarmiento (MM-RES-2024-9001) | `nicanor.sarmiento@example.com` | Pending Review → Unverified (Sakuna only) |
| Perlita duplicate (MM-RES-2024-9002-DUP) | `perlita.quiambao.dup@example.com` | Pending Review (duplicate scenario) |
| Portal sample staff | `sa@`, `mswdo2@`, `tawad1@`, `editor1@`, `viewer@milagros-admin.test` | grants arrive with `/staff/me` in Sprint 4 |

```sh
curl -s -X POST localhost:3000/api/v1/dev/auth/sign-in -H 'content-type: application/json' \
  -d '{"identifier":"perlita.quiambao@example.com","password":"demo"}'      # → { token, … }
curl -s localhost:3000/api/v1/auth/me -H "authorization: Bearer $TOKEN"    # status, access_level, capabilities
```

`/api/v1/dev/*` exists only with `AUTH_PROVIDER=mock` outside production. `POST /api/v1/citizen/register` creates an
Unverified account with a server-assigned `MM-RES-YYYY-####` number. A password it is sent must have at least 8
characters with an uppercase and a lowercase letter, a number and a special character (`src/lib/password-policy.ts`);
sign-in does not check the rule.

## Roadmap: 28 core sprints (local, no infrastructure)

Each sprint ships its routes in OpenAPI, with tests, runnable via `npm run dev`.

| # | Sprint | Unblocks |
|---|---|---|
| 1 | Scaffold, dev runner, OpenAPI, tests | none |
| 2 | Data ports, memory/file adapters, reference data, `DR-` refs | both |
| 3 | Mock auth provider, `/auth/me`, register | both |
| 4 | Staff RBAC engine (portal demo users) | admin |
| 5 | Access control API and audit log | admin |
| 6 | Local file storage | both |
| 7 | Domain events, mock notification channel, jobs | none |
| 8 | Resident profile | both |
| 9 | Verification flow | both |
| 10 | Households and families | both |
| 11 | Duplicate accounts | both |
| 12 | Service catalogue | both |
| 13 | Request submission | mobile |
| 14 | Staff workflow and walk-ins | both |
| 15 | Appeals, release and pickup | both |
| 16 | Master file and output docs | mobile |
| 17 | Payments (mock provider) | both |
| 18 | Tulong windows and payouts | both |
| 19 | Resident ID and signed QR | both |
| 20 | ID wallet and signature | both |
| 21 | Sakuna | both |
| 22 | Balita and Events | both |
| 23 | App content CMS | both |
| 24 | Directory and settings | both |
| 25 | Notifications (mock channel) | both |
| 26 | Support and privacy | both |
| 27 | Dashboard, search, exports | admin |
| 28 | Hardening and API v1 freeze | both |

First end-to-end local demo (citizen registers → verified → files Dokyu → staff approves → released): **S1–S9 and S12–S15** (13 sprints).

## Infrastructure status (8 Nov 2026)

The original plan put all infrastructure in a later phase, each item pending Paul's approval. Where each item stands
now, compared against the code. "Tested" means automated tests in this repo, against local stand-ins; nothing has run
against a hosted service, and **nothing is production-approved**.

| Item | Implemented | Tested | External dependency | Production-approved |
|---|---|---|---|---|
| PostgreSQL data adapter (`DATA_ADAPTER=postgres`) | Yes, on `main` (`src/adapters/data/postgres/`, opt-in; the default stays `file`): one jsonb table per collection; read units that take no write lock (round 2); numbered migrations (`npm run db:migrate`, `DATABASE_MIGRATIONS`); JSON file store import (`npm run db:import`) ([docs](docs/postgres.md)). Firebase citizen onboarding still needs the in-memory store | Against a local Postgres 16 (`MILAGROS_PG_TEST_URL`): repository contract, Postgres-only store, migration and import tests in `npm run check`; the whole suite on Postgres with `npm run test:pg-routes` (results in the docs) | A Postgres host (not chosen) | No |
| S3-compatible storage (`STORAGE=s3`) | Yes, on `main` (`src/adapters/storage/s3.ts`, opt-in); Phase 2b: timeouts, `503 STORAGE_UNAVAILABLE`, outage-safe deletes, Content-Type ([docs](docs/production.md#2-object-storage-storages3)) | Storage contract suite and `storage-s3.test.ts` against a local S3-compatible server (`MILAGROS_S3_TEST_ENDPOINT`) | A private bucket (not chosen) | No |
| Several servers (`TRUST_PROXY`, `BACKGROUND_WORKER`, leased jobs) | Yes, on `main` (opt-in); Phase 2b: dead-letter for jobs that lose their worker, `npm run jobs:status`, separate worker instances ([docs](docs/production.md#3-background-jobs)) | `hardening.test.ts`, `events-jobs.test.ts`, `jobs-status.test.ts` | A proxy / load balancer | No |
| Production settings and keys (Phase 2b) | `NODE_ENV=production` refuses missing or weak keys, `TRUST_PROXY=true` and loose CORS origins; redacted request logs; graceful shutdown; `Dockerfile.production` ([docs](docs/production.md)) | `production-keys`, `api-security`, `graceful-shutdown`, `settings-docs` tests; the server run directly with a production config. **The container image was not built** (no Docker on the build machine) | Hosting provider, secret store | No |
| Firebase Auth (`AUTH_PROVIDER=firebase`) | Yes, on `main`, as a **staging-only** candidate: email/password for pre-provisioned identities; phone OTP and sign-up answer `NOT_SUPPORTED` ([contract](docs/firebase-staging-contract.md)) | Unit and route tests with a fake gateway; an optional local emulator suite | Firebase project, Firestore user mapping, a service credential | No: the config refuses it with `NODE_ENV=production` |
| Push (`NOTIFY=fcm`) | Yes, on `main` | `fcm-channel.test.ts` with a fake sender | Firebase project and a credential with the FCM Admin role | No |
| Rate limits | In-process fixed window (`src/plugins/security.ts`), not `@fastify/rate-limit` | `hardening.test.ts` | A shared store if several servers run (open) | No |
| SMS | Yes, on `main`, off by default: Semaphore (`SMS_PROVIDER=semaphore`, `src/adapters/alerts/semaphore.ts`) or the Firebase Twilio extension (`firebase-twilio`) ([docs](docs/sms.md)); without a provider, sending answers `503 ADVISORY_PROVIDER_UNAVAILABLE` | `semaphore-sms.test.ts`, `firebase-twilio-sms.test.ts`, `alerts-sms.test.ts` with fakes; no real message sent | An SMS provider account (cost decision, the owner's) | No |
| Payments | Mock gateway only | `payments.test.ts` | LGU merchant account and Treasurer rules | No |
| Hosting | **Undecided**: the LGU's choice. The older docs name both Linode (Caddy, pg-boss) and Google Cloud (Secret Manager, Cloud Armor, Cloud Tasks); neither is decided | n/a | The LGU | No |

**Production sign-in is blocked.** With `NODE_ENV=production` the config refuses `AUTH_PROVIDER=mock` and
`AUTH_PROVIDER=firebase` (staging-only), so the only production setting that starts is `AUTH_PROVIDER=none`, which signs
nobody in. Approving a production identity provider is the owner's decision. Production launch also needs the LGU
approvals the plan lists (seal, QR, DPO, retention periods).

## Local run

Node 20.19+ (24 recommended, see `.nvmrc`). No network access is needed at runtime.

```sh
npm install                 # also installs the pre-push hook (.githooks/pre-push → npm run check)
cp .env.example .env.local  # optional; defaults are the local adapters. Every setting: docs/production.md
npm run seed                # reference + demo data into ./data (JSON files; reference data also auto-loads on boot)
npm run dev                 # http://localhost:3000/api/v1 · /docs (Swagger UI) · /openapi.json
npm run dev:lan             # same, bound to 0.0.0.0 so a phone on the same Wi-Fi can reach it; prints the LAN URL
npm run check               # typecheck + ESLint + Prettier check + node:test (fastify.inject) + Redocly OpenAPI lint
```

| Script | What it does |
|---|---|
| `dev` / `dev:lan` | `tsx watch src/server.ts` (`--lan` binds 0.0.0.0) |
| `start` | run once without watch |
| `seed` / `reset` | load seed data into `DATA_DIR` (idempotent) / wipe it first. Stop the dev server before `reset` (the data dir is locked) |
| `db:migrate [-- --status]` | apply (or list) the Postgres migrations for `DATABASE_URL` / `DATABASE_SCHEMA` ([docs/postgres.md](docs/postgres.md)) |
| `db:migration:new -- <slug>` | write the next migration from `src/data/collections.ts` changes (no database needed) |
| `db:import -- --from <DATA_DIR> [--dry-run] [--skip-existing]` | copy a JSON file store into a migrated, empty Postgres schema, all or nothing |
| `jobs:status [-- --json | --check]` | read-only background job report: counts, overdue and lost runs, dead jobs ([docs/production.md](docs/production.md#3-background-jobs)) |
| `test:pg-routes [filter]` | the test suite with the Postgres store instead of the in-memory one (needs `MILAGROS_PG_TEST_URL`, a scratch database) |
| `typecheck` | `tsc --noEmit` |
| `lint` | ESLint (typescript-eslint) |
| `format` / `format:check` | Prettier: rewrite, or only check, the TypeScript and JavaScript files (`.prettierrc.json`; `.prettierignore` leaves out prose, data, SQL and the vendored client copies). The one whole-repo formatting commit is in `.git-blame-ignore-revs`; `git config blame.ignoreRevsFile .git-blame-ignore-revs` makes `git blame` skip it |
| `test [filter]` | node's built-in test runner over `test/**/*.test.ts`, one file per core (2 to 4; `TEST_CONCURRENCY` overrides) |
| `lint:openapi` | exports `build/openapi.json` from the route schemas and runs `redocly lint` |
| `check` | all of the above; the pre-push gate |
| `parity:refresh` | after re-vendoring a client file, record `test/fixtures/client-parity.json` (needs both client clones; prints the commit and branch it records and warns about a detached HEAD or local-only commits; see "Client parity" below) |
| `bench [residents] [dupAccounts]` | hot-path benchmark on synthetic data (memory adapter), JSON on stdout |

### Client parity (vendored files)

The backend keeps read-only copies of client files: the Admin Portal's access model
(`src/modules/access/portal/{nav,roles,people}.ts` from `src/app/core/{nav,roles,access}.ts`), its service-definition
schema (`src/modules/catalog/portal/service-definition.schema.json`), and the mobile catalogue
(`src/seed/mobile-catalog.json`, generated from `lib/services/mock_catalog.dart`). Current sources: portal `57a0f48` (FE-31: the MDRRMO roles of FE-22 `a446300` and the FE-29 evacuee roster, approved by the owner, 19 Nov 2026; on top of FE-26 `25198b3`: MIO closes problem reports, MSWDO staff approve for now; roles.ts and access.ts PEOPLE; nav.ts unchanged since `1ac6e0f`),
mobile `690df78`. `npm test` checks them two ways (`test/parity.ts`):

- **always:** each copy must hash to `test/fixtures/client-parity.json`, so a hand edit to a vendored file fails the gate;
- **with the clones:** each copy must equal the live client file. Point at them with `MILAGROS_ADMIN_REPO` and
  `MILAGROS_MOBILE_REPO` (or `MILAGROS_CLIENTS_DIR` holding `Milagros-Admin-Portal` and `Milagros-Mobile`; default
  `../src`). Without them the run ends with a `PARITY SKIPPED` banner: client drift was not checked.

To re-vendor: copy the portal files with only the documented edits (header lines, `.ts` imports, exports, non-null
assertions, the `./defaults.ts` import), or run `npx tsx scripts/import-mobile-catalog.ts <mock_catalog.dart>`, then
`npm run parity:refresh` with both clones configured. The vendored role list builds its defaults without the
disaster-response sub functions listed in `src/modules/access/portal/defaults.ts` until the owner decides who gets
them (P1-PRE-03). A role change re-vendored from the portal reaches unedited stored roles on the next boot, but not the
people who already hold the role (giving a role copies its grant): `src/modules/access/role-rulings.ts` (backend-only)
names such an owner ruling, read from the vendored list, and adds it to existing holders and edited roles once per
environment at boot (BE-12, 17 Nov 2026: the MSWDO roles work the live-birth and death certificate copies; BE-14, approved by the owner, 19 Nov 2026:
the MDRRMO roles' incident response and advisories, with the MDRRMO office for advisories and
Command & response; BE-18, 18 Nov 2026: Close on problem reports for the MIO and Approve for MSWDO staff, added only to
the items a holder already works; owner, 21 Nov 2026: Damage & needs for the MDRRMO head, with every office for damage
assessments, and a whole-LGU Coordination directory scope for every MDRRMO role holder who has none).
A page the portal retires by merging it into another is listed in `src/modules/access/retired-subs.ts` (backend-only;
owner, 7 Dec 2026: Dokyu's `requirements-and-forms` is `services-catalogue`): grants that name it are accepted on
writes and read as the page it merged into, it is never listed, and stored grants are rewritten at boot. It works the
same before and after the vendored nav.ts drops the page.
