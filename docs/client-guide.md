# Client integration guide (mobile and Admin Portal)

For Rhowel (Flutter app) and Gaston (Angular Admin Portal). This guide covers what you need to switch a screen from local mocks to the backend.

## Run it
```
npm ci && npm run dev          # http://127.0.0.1:3000, demo users seeded (file adapter in ./data)
npm run dev:lan                # same, reachable from a phone on the LAN
npm run reset                  # wipe ./data and reseed
```
- API base: `/api/v1`. Docs: `/docs`. Raw contract: `/openapi.json` (frozen copy: `docs/openapi-v1.json`).
- Postman/Bruno: import `docs/milagros-api-v1.postman_collection.json` and set `baseUrl`. Sign in with "POST /dev/auth/sign-in", then paste `token` into `{{token}}`.

## Sign in (mock auth)
- `POST /dev/auth/sign-in {identifier, password}` returns `{token}`.
  - Residents: `perlita.quiambao@example.com` (verified, Matanglad) and `nicanor.sarmiento@example.com` (unverified, Jamorawon), password `demo`.
  - Staff: `<id>@milagros-admin.test`, password `demo`. Ids are `sa`, `mswdo2`, `tawad1`, `editor1`, `viewer` and the rest of the portal's PEOPLE.
- Phone OTP: `POST /dev/auth/otp/start`, then `/verify`. The code is `AUTH_MOCK_OTP_CODE` (123456).
- Send `Authorization: Bearer <token>`. Tokens expire (`AUTH_TOKEN_TTL_S`, 12 h) and are revoked on sign-out-everywhere or account closure. On `401`, sign in again.
- The real provider (Firebase or similar) replaces only the token issuer. `/auth/me` and every route stay the same.

## Rules every client should follow
- **Errors:** read `error.code`, never the message. Field problems come as `details[]` with a JSON-pointer `path`.
- **Idempotency:** send a fresh `client_uuid` (UUID v4) per user action on creates (requests, incidents, problem reports), and resend the same one on retry.
- **Versions:** staff edits send the `version` you loaded. On `409 VERSION_CONFLICT`, reload and let the person retry.
- **Rate limits:** on `429`, wait `Retry-After` seconds. Do not retry in a tight loop.
- **Files:** upload with `POST /files` (multipart, `purpose` first), then attach the returned id in the record body. To show a private file, call `GET /files/:id/url`, which returns a short-lived signed URL. Public pictures (banners, Balita media, directory portraits) are plain `/api/v1/public-files/:id` paths.
- **Caching:** `GET /app-content` and `GET /directory` send ETags, so send `If-None-Match` and handle `304`.
- **Time:** timestamps are ISO UTC (`…Z`). Dates such as `starts_on` are Manila calendar days (`YYYY-MM-DD`). Show times in Asia/Manila.

## Mobile (Rhowel)
- `docs/mobile-contract-gaps.md` maps each local mock to its endpoint (rows 1–56), including any key or type differences from the Dart models.
- **Order that unblocks the most:**
  1. `/auth/me` (access level and capabilities).
  2. Registration and verification.
  3. Catalog, requests and payments.
  4. Server inbox (`/citizen/notifications`) and preferences.
  5. Balita/Events, Sakuna, `/app-content` and `/directory`.
  6. Support and privacy.
- **Push:** register the FCM token with `POST /devices`. Today the backend's mock channel only records the exact FCM v1 message it would send (see `GET /dev/notifications/sent`). Map level `urgent` to an `emergency` Android channel, and honour `data.quiet`.

## Admin Portal (Gaston)
- `GET /staff/me` returns the grants tree and scope that the portal's `core/access.ts` uses. Every list is already filtered to the person's barangays and items, so do not filter again client-side.
- Each portal page has a staff route under `/staff/...`, and the operation summary names the action it needs (for example "(Publish)"). A missing action returns `403 NO_ACCESS` / `MISSING_ACTION`, and an out-of-scope barangay `403 OUT_OF_SCOPE`.
- Every staff write is audited (`GET /staff/audit-log`). View-as (`POST /staff/view-as/:id`) applies the viewed person's access, but audit rows name the real actor.
- **Dashboard:** `/staff/dashboard` returns live counts (`figures:"live"`). Whether the portal shows them or keeps illustrative figures is still open.
- **Search:** `/staff/search` uses the portal's own matching code, so results line up with the client index.
- **Broadcasts:** sending is chunked (200 recipients per job). A due broadcast can stay `Scheduled` for a moment while `recipients` / `delivery` grow, then turns `Sent`. Cancelling in that window stops the remaining chunks, and residents already reached keep the notice. Advisory and opt-in pushes are also written by jobs a moment after publish.
- **Exports:** `POST /staff/exports` returns `202`. Poll `GET /staff/exports/:id` until `Ready`, then open `file_id` via `/files/:id/url`.

## Dev helpers (mock mode only)
`/dev/clock` (move time; moving it also drains the outbox and due jobs), `/dev/jobs/run` (run the outbox and due jobs now), `/dev/notifications/sent` (what a push would carry), `/dev/users` (demo accounts), `/dev/files/cleanup`, and mock payment completion (`/dev/payments/:id/simulate`). None of these exist in production.
