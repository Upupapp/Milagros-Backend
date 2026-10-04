# Milagros Backend API changelog

The contract is `docs/openapi-v1.json` (OpenAPI 3.1, generated from the zod route schemas). `test/routes/api-freeze.test.ts` fails if a v1 operation is removed or renamed, a documented status code disappears, or an optional input becomes required. Additive changes are allowed: run `npm run openapi:freeze`, then add a line here.

## 1.1.0 (4 Oct 2026): auth sessions and portal access (additive)

Additive only. `docs/openapi-v1.0.0.json` is kept as a permanent baseline: `api-freeze.test.ts` checks that the live API still has every 1.0.0 operation, operationId, status code and 2xx response field, and that no input became required. `docs/openapi-v1.json` is now the 1.1.0 snapshot (275 operations, up from 269).

**New operations (mobile M1: Rhowel)**

| Operation | Request | Response |
|---|---|---|
| `POST /auth/sign-in` | `{method:"password", identifier, password}` or `{method:"otp", challenge_id, code}` | `200 {token, token_type, expires_at, refresh_token, refresh_expires_at, session_id, user:{id, kind, display_name, person_id}\|null, identity_created}` |
| `POST /auth/otp/start` | `{phone}` | `200 {challenge_id, phone, expires_at, dev_code}` (`dev_code` only with mock auth) |
| `POST /auth/refresh` | `{refresh_token}` | `200` same session fields as sign-in, with a **new** `refresh_token` |
| `POST /auth/sign-out` | `{}` or `{refresh_token?}` or `{all:true}` | `200 {signed_out:"session"\|"all"\|"none", devices_removed}` |
| `DELETE /devices` | `{push_token}` (no session needed) | `204` |
| `GET /auth/methods` | — | `{provider, password, phone_otp, refresh}` |

- **Production sign-in.** `POST /auth/sign-in` and `/auth/otp/start` replace `/dev/auth/*` for the apps. They go through the `AuthProvider` port (mock password/OTP now). With Firebase later, the client SDK signs in and its ID token is the Bearer; methods the provider runs on the client answer `501 NOT_SUPPORTED` (see `GET /auth/methods`). `/dev/auth/*` is unchanged and still dev-only.
- **Refresh (rotation).** Access tokens last `AUTH_TOKEN_TTL_S` (12 h). Refresh tokens last `AUTH_REFRESH_TTL_S` (30 days, sliding) and are single-use: each refresh returns a new one, and the session id stays the same. A spent token presented again (`REFRESH_REUSED`) closes that session, including its access tokens and newest refresh token. Other 401 codes: `REFRESH_INVALID`, `REFRESH_EXPIRED`, `REFRESH_REVOKED` (signed out, signed out everywhere, or account closed), and `ACCOUNT_DISABLED`.
- **Per-session sign-out.** Tokens carry a session id. Signing out lists it in a denylist (`auth_revocations`), so that session's tokens answer `401 SESSION_REVOKED` while the user's other sessions keep working. Tokens minted before 1.1 have no session id and are revoked by their `jti` instead. `all:true` signs out every session, as the existing `token_version` bump does. Devices registered with a session are unregistered when it is revoked. Signing out everywhere, disabling or removing a staff user, and closing an account drop all of that user's devices.
- **Stale tokens.** Sign-in, OTP start, refresh, sign-out and `DELETE /devices` ignore a bad, expired or revoked Bearer instead of answering 401.
- **Auth rate limits** (auth class: dev sign-in/OTP, `/auth/sign-in`, `/auth/otp/*`, `/auth/refresh`, `/citizen/register`, `DELETE /devices`):
  - Budgets are per identifier: normalised email or mobile (all spellings of a number share one budget), else the OTP challenge, refresh token or push token (hashed). The default is `RATE_LIMIT_AUTH_PER_MIN=10` per minute.
  - A per-IP ceiling applies across identifiers: `RATE_LIMIT_AUTH_IP_PER_MIN=120` per minute.
  - Before, the 10-per-minute budget was per IP, so the 11th auth call from shared barangay Wi-Fi got a 429. Now about 60 residents can register (2 auth calls each) from one IP in a minute, while one identifier is still held to 10.
  - `429` answers keep `Retry-After` and `details.limit_per_minute`.
- **Additive fields.** `POST /citizen/register`, `POST /dev/auth/sign-in` and `/dev/auth/otp/verify` add `refresh_token`, `refresh_expires_at` and `session_id`. `POST /devices` ties the device to the calling session.

**Portal (A1/A5: Gaston)**
- `GET /staff/users?include=access` adds `person` (name, role, roleKey, superAdmin, scope, tabs grant tree; the same shape as `GET /staff/users/:id`) to every item. Reads are batched (one users query and one grants query per page), and the plain list uses the same batched reads with an unchanged response. Same guard as the detail endpoint (Access › Admin users).
- Roles can be saved:
  - `POST /staff/roles` (needs Grant).
  - `PATCH /staff/roles/:key`: adding access needs Grant, removing it needs Revoke; `expected_version` gives `409 VERSION_CONFLICT`.
  - `DELETE /staff/roles/:key?expected_version=`: needs Revoke. `409 ROLE_BUILT_IN` for core/roles.ts roles, `409 ROLE_IN_USE` with `details.holders`.
  - Grant trees are validated like `PUT /staff/users/:id/grants`. Each change writes one audit row (`role.create` / `role.update` / `role.delete`). Edited built-in roles keep their edits across restarts.
  - `Role` adds `version`, `built_in` and `customized_at`.
- `POST /staff/users/:id/apply-role` accepts `expected_version`. `DELETE /staff/users/:id` accepts `?expected_version=`. Both answer `409 VERSION_CONFLICT` when stale.
- **CORS:**
  - Allowed request headers: `authorization`, `content-type`, `if-none-match`, `x-view-as`, `x-request-id`.
  - Exposed response headers: `etag`, `retry-after`, `ratelimit-limit/remaining/reset`, `x-request-id`, `content-disposition`.
- Production sign-in returns `user.kind` (`staff` or `citizen`), `display_name` and `person_id` (the portal person id for staff).

**Behaviour change (bug-fix level, not breaking):** a client that sent more than 10 auth calls per minute from one IP for *different* people used to be throttled; now only the same identifier, or more than 120 per IP, is. Mobile: no change needed. Portal: none.

## 1.0.1 (4 Oct 2026): v1 review sweep (internal)

No contract change: `docs/openapi-v1.json` is regenerated identical (same operations, schemas and status codes) and the freeze test passes. Mobile: nothing to do. The changes are internal (indexes, chunked fan-out, blocking-key duplicate scan, shared helpers, error-handling cleanup). Staff-visible behaviour notes for the portal:
- **Broadcasts send in chunks.** When a broadcast is due, jobs write it to residents in chunks of 200. Until the last chunk runs it stays `Scheduled` (no new status), and `recipients` and the `delivery` counts grow as chunks finish. It then becomes `Sent`. `POST /staff/broadcasts/:id/cancel` during that window now stops the remaining chunks; residents in chunks that already ran keep their notification. Before, the whole send was a single transaction and could not be interrupted.
- **Advisory and opt-in notices** (Sakuna advisories, Balita/Events opt-in pushes) are created by background jobs right after publish, not inside the publish request. In dev, `POST /dev/jobs/run` or moving `/dev/clock` drains them at once.
- **Delivery log:** `barangay` filtering uses the barangay recorded at push time. Rows with equal `created_at` are ordered newest id first (previously insertion order).
- **Register-time duplicate check** looks only at indexed candidates (same birthdate, any spelling of the mobile number, the email). The nightly scan compares only accounts that share a blocking key (normalised first + last name with birthdate, mobile, email). Every duplicate rule needs one of those to match, so it flags the same pairs as the all-pairs scan did.
- `/staff/search` results are identical (same algorithm), served from a cache that is rebuilt after any write.



There are 269 operations under `/api/v1`: 11 of them are `dev` operations, which exist only with mock auth outside production, and the other 258 are product operations.

| Area (tag) | Ops | Sprint |
|---|---|---|
| health, reference | 4 | S1–S2 |
| identity (`/auth/me`, devices), dev auth | 4 + 11 | S3 |
| access (staff me, users, grants, roles, audit, view-as) | 12 | S4–S5 |
| files (upload, metadata, signed URL) | 5 | S6 |
| residents, households, duplicates, master file | 24 | S8, S10, S11, S16 |
| verification | 6 | S9 |
| catalog (services, versions, publish) | 13 | S12 |
| requests (citizen and staff workflow, appeals, release, output PDF) | 19 | S13–S16 |
| payments (checkout, webhook, refunds, reconciliation) | 10 | S17 |
| tulong (windows, payouts) | 5 | S18 |
| digital-id (resident ID, QR verify, scan log, wallet, signature) | 21 | S19–S20 |
| sakuna (incidents, hotlines, evacuation centres, advisories) | 21 | S21 |
| balita (posts, events, engagement, moderation, categories) | 32 | S22 |
| app-content (banners, posters, welcome, texts, public files) | 27 | S23 |
| directory, settings | 13 + 6 | S24 |
| notifications (inbox, preferences, templates, broadcasts, delivery log) | 11 | S25 |
| support (problem reports, FAQ, privacy requests, account deletion) | 19 | S26 |
| reports (dashboard, work queue, search, exports) | 6 | S27 |

**Behaviour fixed in 1.0.0 (Sprint 28)**
- Every route can answer `429 RATE_LIMITED`, with `Retry-After` and `RateLimit-Limit/Remaining/Reset`.
  - **Limits:** classes are auth, upload, write and read, at 10/30/120/600 per minute per signed-in user, or per IP before sign-in.
  - **Exempt:** health, docs and the payment webhook.
  - **Config:** `RATE_LIMIT*` env.
- Bodies over 1 MB answer `413 PAYLOAD_TOO_LARGE`, and uploads keep their per-purpose caps. Malformed JSON answers `400 INVALID_JSON`, and a wrong content type `415 UNSUPPORTED_MEDIA_TYPE`. All of these use the standard error envelope.
- Security headers on every response: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive CSP outside `/docs`, `Cross-Origin-Resource-Policy: same-site` (`cross-origin` for `/public-files`), and HSTS in production. Responses to requests carrying a token are `Cache-Control: no-store`.
- `GET /staff/settings/retention` adds `last_sweep`, the result of the daily retention sweep.

**Known v1 conventions clients rely on**
- **Envelope:** errors are always `{error:{code,message,details}}`. Codes are stable strings, and messages may change.
- **Keys:** inputs accept snake_case. Content DTOs that mirror the mobile models use their camelCase keys (open decision on switching DTOs to snake_case).
- **Idempotency:** writes that create from the app carry a `client_uuid`. A replay returns `200` with the same record.
- **Concurrency:** staff updates accept the row `version` and return `409 VERSION_CONFLICT` when it is stale.
- **Cursors:** list cursors are opaque.

## Policy
- Breaking changes go to `/api/v2`, with v1 kept for at least one app release cycle.
- Deprecations are marked `deprecated: true` in OpenAPI and announced here before removal.
