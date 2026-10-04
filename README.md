# Milagros Backend

Node.js backend for the **Milagros, Masbate** citizen app ([`Upupapp/Milagros-Mobile`](https://github.com/Upupapp/Milagros-Mobile))
and its admin portal ([`Upupapp/Milagros-Admin-Portal`](https://github.com/Upupapp/Milagros-Admin-Portal)).

**Status: core sprints in progress (local only).** The full plan (codebase review, architecture, entities, API surface,
sprints, open questions) is in [`docs/backend-sprint-plan.md`](docs/backend-sprint-plan.md). Repo rules: [`AGENTS.md`](AGENTS.md).

## Ground rules

- **Fastify 5 + TypeScript** (Node 24), zod schemas, OpenAPI at `/docs`, tests in every sprint (`npm run check`).
- **No real infrastructure in the core sprints:** no cloud servers, no real database, no Firebase, no payment provider,
  no deploys. Everything runs locally behind interfaces (ports) with local adapters:
  in-memory / JSON-file data layer, mock auth provider (demo users and roles from the Admin Portal access model),
  local disk file storage, mock notification channel, mock payment provider.
- **API shapes kept from the inherited contract:** `GET /api/v1/auth/me` (status, access_level, capabilities) and
  server-assigned references `DR-YYYY-####` (Dokyu), `AR-YYYY-####` (Tulong), `IR-YYYY-####` (Sakuna).
- **No GitHub Actions** (no CI credits). The gate is a local pre-push hook running `npm run check`.
- **Synthetic data only.** Never commit a real person's data, an ID scan, a secret or a key.
- **Status labels come from the mobile app** (`lib/theme/app_status.dart`); never invent one.
- Pushing, merging and any deploy need the owner's approval via the Engineering Lead.

## Data layer (Sprint 2)

Code only sees the ports in `src/ports/` (`Repository<T>`, `UnitOfWork`, `Clock`, `IdGen`). Two adapters implement them:
`memory` (tests) and `file` (dev: one `data/<collection>.json` per collection, temp-file + rename writes, a `.lock`
single-writer lock). Both pass the contract suite in `test/contract/repository.contract.ts`, which a future Postgres
adapter must also pass. Rows carry `version` for optimistic concurrency; `store.run(fn)` is all-or-nothing.
Reference numbers (`DR-/AR-/IR-/PAY-/MM-RES-YYYY-####`) come from gapless per-year counters in Manila time.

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
Unverified account with a server-assigned `MM-RES-YYYY-####` number.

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

## Later: infrastructure phase (outside the core sprints, PENDING PAUL'S APPROVAL)

Nothing here starts until Paul approves each item. Each one is a new adapter or environment behind an existing port, so no API changes.

| # | Item | What it involves | Gate |
|---|---|---|---|
| L1 | **PostgreSQL adapter** | `pg` adapter + numbered SQL migrations translated from the entities; pass the repository contract suite; JSON-file → Postgres import script | Paul approves a DB host |
| L2 | **Firebase Auth** | `FirebaseAuthProvider`; citizen email/password (+ phone OTP?); staff MFA; migrate demo identities; disable `/dev/*` | Paul approves the Firebase project |
| L3 | **Linode staging** | VM + Caddy TLS, Managed Postgres, deploy script, backups + restore drill, uptime check, CORS for Netlify admin | Paul approves spend + domain |
| L4 | **Object storage** | S3 adapter for Linode Object Storage (private buckets, presigned URLs), malware scan | With L3 |
| L5 | **Push (FCM) / SMS / email** | FCM HTTP v1 adapter for `NotificationChannel`; optional SMS aggregator; SMTP/Brevo email | Paul OKs FCM (beyond "Firebase only for Auth") and SMS cost |
| L6 | **Real payments** | PayMongo / Maya Business / Xendit adapter, live webhooks, reconciliation import | LGU merchant account + Treasurer rules |
| L7 | **Production launch** | Separate prod env and keys, security review, load test, remove demo controls from both clients, go-live runbook | Paul's go-live approval + LGU approvals (seal, QR, DPO, retention) |

## Local run

Node 20.19+ (24 recommended, see `.nvmrc`). No network access is needed at runtime.

```sh
npm install                 # also installs the pre-push hook (.githooks/pre-push → npm run check)
cp .env.example .env.local  # optional; defaults are the local adapters
npm run seed                # reference + demo data into ./data (JSON files; reference data also auto-loads on boot)
npm run dev                 # http://localhost:3000/api/v1 · /docs (Swagger UI) · /openapi.json
npm run dev:lan             # same, bound to 0.0.0.0 so a phone on the same Wi-Fi can reach it; prints the LAN URL
npm run check               # typecheck + ESLint + node:test (fastify.inject) + Redocly OpenAPI lint
```

| Script | What it does |
|---|---|
| `dev` / `dev:lan` | `tsx watch src/server.ts` (`--lan` binds 0.0.0.0) |
| `start` | run once without watch |
| `seed` / `reset` | load seed data into `DATA_DIR` (idempotent) / wipe it first. Stop the dev server before `reset` (the data dir is locked) |
| `typecheck` | `tsc --noEmit` |
| `lint` | ESLint (typescript-eslint) |
| `test [filter]` | node's built-in test runner over `test/**/*.test.ts` |
| `lint:openapi` | exports `build/openapi.json` from the route schemas and runs `redocly lint` |
| `check` | all of the above; the pre-push gate |
| `bench [residents] [dupAccounts]` | hot-path benchmark on synthetic data (memory adapter), JSON on stdout |
