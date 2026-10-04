# Milagros Backend API changelog

The contract is `docs/openapi-v1.json` (OpenAPI 3.1, generated from the zod route schemas). `test/routes/api-freeze.test.ts` fails if a v1 operation is removed or renamed, a documented status code disappears, or an optional input becomes required. Additive changes are allowed: run `npm run openapi:freeze`, then add a line here.

## 1.0.0 (4 Oct 2026): v1 freeze (Sprint 28)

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
