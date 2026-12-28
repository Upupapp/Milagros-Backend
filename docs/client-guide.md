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
  - Residents: `perlita.quiambao@example.com` (verified, Matanglad) and `nicanor.sarmiento@example.com` (unverified, Jamorawon), password `demo`. v1.1.1 adds eight portal E2E residents in Tawad and Bacolod (`GET /dev/users`).
  - Staff: `<id>@milagros-admin.test`, password `demo`. Ids are `sa`, `mswdo2`, `mswdo-head` (portal 7799c6d), `tawad1`, `editor1`, `viewer` and the rest of the portal's PEOPLE, plus (v1.1.6) the synthetic cashiers `treasurer1` (Municipal Treasurer) and `tawadtreas` (Barangay Treasurer, Tawad), and (BE-12) `mcr1` (Civil Registrar staff, LGU-wide).
- Phone OTP: `POST /dev/auth/otp/start`, then `/verify`. The code is `AUTH_MOCK_OTP_CODE` (123456).
- **Production sign-in (v1.1):** `POST /auth/sign-in` with `{method:"password", identifier, password}`, or `POST /auth/otp/start {phone}` then `POST /auth/sign-in {method:"otp", challenge_id, code}`. It returns `{token, expires_at, refresh_token, refresh_expires_at, session_id, user:{id, kind, display_name, person_id}}`, where `kind` is `staff` or `citizen`. Use these in the apps; `/dev/auth/*` stays for local tooling. `GET /auth/methods` says which methods the server runs, and with `staff_accounts` whether it can make the sign-in of a new staff member (26 Dec 2026; where it can't, `POST /staff/users` is `501 NOT_SUPPORTED`).
- Send `Authorization: Bearer <token>`. Access tokens last 12 h (`AUTH_TOKEN_TTL_S`).
- **Refresh:** `POST /auth/refresh {refresh_token}` returns a new access token **and a new refresh token**. Keep only the newest, and send one refresh at a time per session. Reusing an old refresh token ends the session. Refresh tokens last 30 days, sliding.
- **Sign-out:** `POST /auth/sign-out` (body optional since v1.1.1) with the Bearer, or with `{refresh_token}` when the access token has expired. It ends only this session (other phones and browsers stay signed in) and unregisters the devices registered with it. `{all:true}` signs out everywhere. Before signing out, a phone should call `DELETE /devices {push_token}`, which needs no valid token.
- **401 codes:** `TOKEN_EXPIRED` means refresh. `SESSION_REVOKED`, `TOKEN_REVOKED`, `ACCOUNT_DISABLED`, `REFRESH_INVALID`, `REFRESH_EXPIRED`, `REFRESH_REVOKED` and `REFRESH_REUSED` all mean sign in again. Sign-in, refresh, sign-out and `DELETE /devices` ignore a stale Bearer.
- The real provider (Firebase or similar) replaces only the token issuer. `/auth/me` and every route stay the same.

## Rules every client should follow
- **Errors:** decide what to do from `error.code` (and `details[]`), never from the message: never parse it, match on it or branch on it, because its wording can change without a version bump. Field problems come as `details[]` with a JSON-pointer `path` and a `message`. Displaying is different from deciding: for `VALIDATION_FAILED` the top-level `message` is a readable English sentence about the first failing field (e.g. `Add private triage notes`; the generic `Invalid body` when no sentence can be built), so a client that has no copy of its own for a code or field may show it to the user as a fallback. Prefer your own (translated) copy keyed by `code` and `details[].path` when you have it.
- **Idempotency:** send a fresh `client_uuid` (UUID v4) per user action on creates (requests, incidents, problem reports), and resend the same one on retry.
- **Versions:** edits send the `version` you loaded as `expected_version`. On `409 VERSION_CONFLICT`, reload and let the person retry. The resident profile also sends it as `ETag: "v<version>"` (v1.1.1).
- **Casing:** send snake_case. camelCase body keys are still accepted (nested objects too); if both forms of one field are sent, snake_case wins.
- **Rate limits:** on `429`, wait `Retry-After` seconds. Do not retry in a tight loop. Auth calls are budgeted per email or mobile (10/min) with a per-IP ceiling (120/min), so many residents on one Wi-Fi can register at once.
- **Too many records:** a list or figure that would have to read more records than it can at once answers `409 TOO_MANY_RECORDS` with `details: {max, what}` and a message saying what to narrow; it never answers from part of the records (round 2, 23 Nov 2026). Show the message. A few older codes for the same thing stay where clients read them (`ANALYTICS_LOCAL_LIMIT`, `REGISTER_LOCAL_LIMIT`, `READINESS_LOCAL_LIMIT`, `OVERVIEW_STOCK_LOCAL_LIMIT`, `RELIEF_LOCAL_LIMIT`). Long lists that used to come back whole still do; `limit`/`cursor` page them where documented.
- **Files:** upload with `POST /files` (multipart, `purpose` first), then attach the returned id in the record body. A file over the purpose limit is `413 FILE_TOO_LARGE` with `details.max_bytes` (v1.1.1); a wrong type is `422 FILE_TYPE_NOT_ALLOWED`. To show a private file, call `GET /files/:id/url`, which returns a short-lived signed URL. Public pictures (banners, Balita media, directory portraits) are plain `/api/v1/public-files/:id` paths. If file storage is down, any call that reads or writes file bytes answers `503 STORAGE_UNAVAILABLE`: keep the user's input and offer a retry (an upload that got it stored nothing).
- **Caching:** `GET /app-content` and `GET /directory` send ETags, so send `If-None-Match` and handle `304`.
- **Time:** timestamps are ISO UTC (`…Z`). Dates such as `starts_on` are Manila calendar days (`YYYY-MM-DD`). Show times in Asia/Manila.

## Mobile (Rhowel)
- `docs/mobile-contract-gaps.md` maps each local mock to its endpoint (rows 1–61), including any key or type differences from the Dart models.
- **Order that unblocks the most:**
  1. `/auth/me` (access level and capabilities).
  2. Registration and verification. A `password` sent to `POST /citizen/register` must have at least 8 characters, 1
     uppercase and 1 lowercase letter, 1 number and 1 special character (a space does not count); otherwise `400
     VALIDATION_FAILED` at `/password` (owner, 26 Nov 2026; row 7). Sign-in does not check it.
  3. Catalog, requests and payments.
  4. Server inbox (`/citizen/notifications`) and preferences.
  5. Balita/Events, Sakuna, `/app-content` and `/directory`.
  6. Support and privacy.
- **v1.1.1 (M2):** profile PATCH in snake_case (camelCase accepted, snake wins); `Prefer not` on the profile; `413 FILE_TOO_LARGE`; `GET /citizen/verification/files` (your own ID photo/selfie with signed URLs); an emergency-contact edit bumps `version`; when `GET /citizen/verification` has `can_respond: true`, show `info_request.message` and reply with `POST /citizen/verification/respond`. See row 58.
- **v1.1.5 (M3):** see row 61.
  - **Fees:** show `amount_due` and `fee_status` from the request, not the catalogue fee. `awaiting_assessment` means the office has not set the fee yet (do not show a price). `due` comes with `amount_due` (the assessed amount once `fee_assessed`). `paid` means a receipt exists.
  - **Onsite:** the request comes back with `receipt: null` and `payment_instructions` (amount, office, reference). Show that, plus your "DUE ONSITE" slip if you keep it, built from the request, not from `receipt`. The receipt appears once staff record the cash.
  - **Checkout:** `checkout_url` is absolute: open it as is. Under `npm run dev:lan` it carries the LAN address the phone used. Set `PUBLIC_BASE_URL` to force another origin.
  - **ERPAT** is served (free). Keep it in the app.
  - **Verification respond:** `message` may be empty when you send a new photo. With no photo it is required (`400 MESSAGE_REQUIRED`).
  - **Dev sign-in picker:** `GET /auth/methods` has `dev_accounts.items` (identifier, kind, role, barangay) with mock auth outside production. The password is `demo`. It is never present in production.
- **Push:** register the FCM token with `POST /devices`. With the default `NOTIFY=mock` the backend only records the exact FCM v1 message it would send (see `GET /dev/notifications/sent`); with `NOTIFY=fcm` it sends it through Firebase Cloud Messaging. Map level `urgent` to an `emergency` Android channel, and honour `data.quiet`.

- **Dashboards (p3/dashboards):** no app change is needed. `GET /citizen/resident-id` now records, once, that the resident opened their Digital ID (for the Residents overview, Q-53); the reply is unchanged.
## Admin Portal (Gaston)
- **v1.1:** `GET /staff/users?include=access` embeds each person's access tree (the `GET /staff/users/:id` `person`) in one call. Roles can be saved with `POST /staff/roles`, `PATCH /staff/roles/:key` and `DELETE /staff/roles/:key`, each taking `expected_version`. A built-in role that was changed has `shipped`, how it came, and goes back to it with `POST /staff/roles/:key/reset` (26 Dec 2026). `apply-role` and `DELETE /staff/users/:id` accept `expected_version`. CORS allows `X-View-As` and exposes `Retry-After`, `ratelimit-*` and `X-Request-Id`.
- **v1.1.1 (A2):**
  - `GET /staff/duplicates` takes `barangay`, `q`, `limit` and `cursor` (returns `next_cursor`); `GET /staff/households` takes `cursor`.
  - Households can be edited: `POST /staff/households`, `PATCH /staff/households/:id`, and `POST|PATCH|DELETE /staff/households/:id/members[/:memberId]`. Link a resident with `linked_account_id`; unlink with `null` or remove the member. These need Edit on Households and take `expected_version` (household version for the household and add, member version for the member edit/remove).
  - Verification has `decision: "request_info"` (`reason` + `message`). It closes the submission as `Rejected` with `info_request` set. The resident's reply comes back as a `Resubmitted` attempt with `response`.
  - The resident detail has `latest_verification_id`. `PATCH /staff/residents/:id` returns `history`.
  - Demo residents for E2E: `MM-RES-2024-9101..9113(-DUP)` in Tawad and Bacolod (`tawad1`, `mswdo2`).
- **v1.1.2 (A3):**
  - **No-op edits:** any staff `PATCH`/`PUT` whose body changes nothing (including `{}`) returns `200` with the current record, no `version` bump and no audit row. Treat it as success. A stale `expected_version` is still `409`.
  - **Walk-in form:** `GET /staff/services/:key` also works for staff who have Process on that service (queue page) but not the Services/Programs catalogue page. The reply has `access: "walk_in"`, the live form only (`draft: null`, `can_manage: false`). Catalogue staff get `access: "catalogue"`.
  - **Catalogue versions:** `StaffService` and list items have `version`. Send it as `expected_version` on `PUT /staff/services/:key/draft` (body) and on publish, pause, resume, archive, restore and `DELETE` (query). A mismatch is `409 VERSION_CONFLICT`. It is optional, as before.
  - **Program windows:** `PUT` a window with `version` (or `expected_version`) `0` when it has never been saved. `0` is now checked like any other version (`409 STALE` on mismatch).
  - **Residents:** list rows have `info_requested` and `has_open_duplicate`. The detail adds `info_request` (same shape as the citizen `info_request`), `duplicate_status` (`open`/`settled`/null) and `duplicate_id`.
  - **Requests:** `GET /staff/requests?appeal=open|decided|any|none`. Without `status`, an appeal filter searches all statuses.
  - **Money:** `GET /staff/payments` takes `barangay` (403 outside scope), `limit` and `cursor` (`total`, `next_cursor`). `GET /staff/payouts` takes `barangay`, `q`, `limit` and `cursor`. `GET /staff/pickup` takes `limit` and `cursor`. `POST /staff/reconciliation/notes {date, provider_ref|payment_ref, note}` annotates a discrepancy (shown as `note` on the discrepancy).
- **v1.1.3 (A4):**
  - Send `expected_version` (the record's `version`) on writes to posts, events, advisories, resident IDs, banners, posters, welcome screens, app texts, hotlines and evacuation centres: in the body for PATCH, reissue and suspend; as `?expected_version=` on publish, archive, discard, hide, reinstate and DELETE. On `409 VERSION_CONFLICT`, reload the one record.
  - Reload one record with `GET /staff/{posts|events|advisories|hotlines|evacuation-centres|banners|posters|welcome-screens|app-texts}/:id` (and `/staff/resident-ids/:id`).
  - Those lists take `limit` + `cursor` and return `next_cursor`; without them nothing changes.
  - Severity and advisory level are lowercase in responses; any casing is accepted on input.
  - Release without a claim code: send `id_type` and `last4` (last 4 digits only). Never type a full ID number anywhere: it is refused with `400 FULL_ID_NOT_ALLOWED`. `id_checked` + remarks is deprecated.
  - Pictures: upload with `POST /files` (`purpose` `banner`, `poster` or `welcome_screen`), put the id in `photo_file_id`, and show `photo.draft.url` / `photo.live.url` from the item. Signed URLs expire: refetch the item to get a fresh one.
- **v1.1.4:**
  - **Pictures:** `photo_file_id` + `POST /files` + `GET /files/:id/url` stays the main path; the 1.1.3 `photo {live, draft}` links remain available (unchanged). Upload purposes: `banner` (16:9), `poster` (3:4), `welcome_screen` or its alias `welcome` (9:19.5; stored and returned as `welcome_screen`). The shape is checked on the downscaled image within ±3% (`IMAGE_ASPECT_TOLERANCE`); otherwise `422 IMAGE_ASPECT_RATIO` with `details.expected` (e.g. `"16:9"`), `expected_ratio`, `actual_ratio`, `width`, `height`, `tolerance`. Crop before uploading. A `banner` (or `poster`) file put on another kind is checked against that kind's shape when you save (`422 IMAGE_ASPECT_RATIO`, `details.field: "photo_file_id"`), so upload welcome screen pictures as `welcome`.
  - **Draft media:** post media and event images (`post_media`) open only for Balita staff and the uploader until the post or event is Published (residents get `403 FILE_FORBIDDEN`, `/public-files` `404`). The portal is unaffected if it reads them as staff.
  - **Pickup:** `GET /staff/pickup?barangay=` outside your scope is `403 OUT_OF_SCOPE` (was an empty list), like payments and payouts.
  - **Program windows:** a stale `version`/`expected_version` is now `409 VERSION_CONFLICT` (was `STALE`), with `details.expected`, `actual` (and `version`). Handle it like every other conflict.
  - **`id_checked` is deprecated** (OpenAPI `deprecated: true`) and **will be removed in 1.2.0**: send `id_type` + `last4` for an ID-checked release.
  - **Advisory audience:** before publishing, `GET /staff/advisories/audience-count?level=&barangays=` (comma-separated names or ids; empty = all, LGU-wide staff only) returns `residents`, `inbox`, `push_recipients`, `devices`, `muted`, `emergency`, `template_paused` for the confirm dialog. `danger` is Emergency: pushed to everyone regardless of preferences. Since BE-14 the older publish (`POST /staff/advisories/{id}/publish`) notifies nobody (the app opens only S04 advisories); use Sakuna › Advisories & alerts (`/staff/alert-advisories`) to reach residents.
- **v1.1.5:**
  - **Transition conflicts:** `POST /staff/requests/:id/transition` with a stale `version` is `409 VERSION_CONFLICT` (was `STALE`), `details.expected` / `actual`. `details.legacy_code: "STALE"` stays until 1.2.0: match on `VERSION_CONFLICT`.
  - **Onsite payments** now arrive unpaid (no receipt) until you record them with `POST /staff/requests/:id/payment` or `POST /staff/payments/:id/mark-paid`.
  - **ERPAT** (`tulong_erpat_registration`) is published under the grant item `ERPAT` (Tulong › Social welfare). The portal added it to `TAB_ITEMS` and the server re-vendored `nav.ts` (P1-PRE-02, portal 1ac6e0f), so the MSWDO head and staff roles cover it, and the roles that view every Tulong item can view it.
  - **Signed file links (A5):** use the `url` from `GET /files/:id/url` as is in `<img>`, a download link, a frame (PDF preview) or `fetch()` **without credentials** (no `withCredentials` / `credentials: 'include'`; the signature is in the URL). It expires after `expires_at` (5 min): ask again rather than caching it. Works from the origins in the server's `CORS_ORIGINS` only, so the deployed portal origin must be listed there, and `PUBLIC_BASE_URL` must be the API's public origin.
  - **Conflicts on settings-type writes:** send the `version` you read as `expected_version` on directory offices / officials / halls (PATCH, DELETE as `?expected_version=`), office hours (PUT; `versions.standard` / `five_day` from `GET /staff/directory/hours`), FAQ (PATCH, DELETE), notification templates (PATCH) and retention rules (PUT; `0` for a rule never set). A mismatch is `409 VERSION_CONFLICT` with `details.expected` / `actual`: reload and retry.
  - **Single records:** `GET /staff/directory/offices/:id` (id or key), `/officials/:id`, `/halls/:id` (id or barangay name), `/hours/:schedule`.
  - **Broadcast progress:** poll `GET /staff/broadcasts/:id` while `progress.status` is `queued` or `sending`; show `percent`, `sent` / `total`, and `failed`. When `done`, sent + skipped + failed = total.
- **v1.1.6:**
  - **Cashier only:** show "Record payment" / "Mark paid" / "Refund" and the walk-in "Pay now" option only to the Super Admin and people whose `roleKey` (on `GET /staff/me` `person`) is `treasurer`, `treasurer-staff` or `barangay-treasurer` (refund also needs the Refund action; a Barangay Treasurer only barangay-handled fees in their barangays). Everyone else gets `403 CASHIER_ROLE_REQUIRED`. Encoders file walk-ins without `pay_now`; the Treasurer records the payment from the request or from Payments › Transactions.
  - **Branding:** send `expected_version` (the `version` from `GET /staff/settings/branding`) on PUT; `409 VERSION_CONFLICT` means reload.
  - **Role detail:** `GET /staff/roles/:key`.
  - **Delivery log:** page with `limit` and `cursor` (= the previous `next_cursor`) until `next_cursor` is null.
  - **Broadcasts:** the create reply already has `progress`; start polling `GET /staff/broadcasts/:id` from it.
- **Staff notices (owner, 27 Nov 2026; the bell's "System" view and My notifications › System notices):**
  - `GET /staff/notices?category=&unread=true&q=&since=&limit=&cursor=` returns the signed-in person's own notices,
    newest first: `{ items, next_cursor, unread, counts }`. `counts` are unread per category (`imports`, `exports`,
    `advisories`, `access`, `sakuna`, `system`) whatever `category`/`q` say; `unread` is their sum. Page with `cursor` =
    the previous `next_cursor` until it is null (default 30 a page, at most 100). A cursor the server did not issue is
    `400 INVALID_CURSOR`. While viewing as someone, it is still the signed-in person's own list.
  - A row: `id, category, level (info|success|warning), title, detail ("" allowed), link, link_label, created_at,
    read_at`. `link` is an in-portal path starting with `/` (never a URL) or null; show it only if the person can open
    that page (the server does not check that).
  - `POST /staff/notices/:id/read` → `{ notice }` (idempotent; someone else's is `404 NOT_FOUND`).
    `POST /staff/notices/read-all` with `{}` or `{ category }` (or no body) → `{ updated }`. Neither is audited.
  - `POST /staff/notices/announce { title, detail?, link?, link_label?, client_uuid? }` (Super Admin only, not while
    viewing as someone: else `403 FORBIDDEN`) → `{ sent }`: one `system` notice to every active staff person. Send a
    `client_uuid` so a retry writes nothing twice.
  - Who gets what (each once per event; notices go after 90 days):
    - **imports:** the person who ran an import, when it finishes (`Import IMP-… finished`, the counts, warning when rows
      need fixing) and when it is undone (by whom, by role, if someone else). Link: `/<residents|tulong|sakuna>/imports/<id>`.
    - **exports:** the requester, when a `POST /staff/exports` file is ready (link `/dashboard/reports-and-exports`).
      Downloads made on the spot write none.
    - **advisories:** the sender of a broadcast that was scheduled for later, when it is sent, and of any broadcast that
      could not reach everyone (link: broadcasts or the delivery log); the sender of an advisory send (or retry) whose
      push or SMS attempts could not all be delivered, once they all have an outcome (link
      `/sakuna/advisories-and-alerts/review/<id>`). Whoever can approve an advisory, once somebody who can't has reviewed it
      (same link).
    - **access:** the person whose permissions, barangays, role, role title or office assignments (command, damage,
      advisory, report, evacuation, relief, contact directory, relief intake) someone else changed: "Your access
      changed", what changed, "Changed by <role>". Nothing for one's own changes. No link. Reload `GET /staff/me`.
    - **sakuna:** everyone who can open Sakuna › Disasters (Reports & executive, Damage & needs, Command & response or
      Incident reports) when a disaster record is started, except who started it (link `/sakuna/disasters/<id>`).
      Whoever approves a center, when it is sent for approval, or the Super Admins when nobody who was chosen can approve
      it (link: the center's page). The people who write damage reports for an office, or the Super Admins when nobody
      does, when a report is approved with a need whose person has left (link `/sakuna/damage-and-needs/review/<id>`).
      Whoever can close an incident, when its closure is proposed (link `/sakuna/command-and-response/closure-review/<id>`).
    - **system:** Super Admin announcements. A `delete` rule under Settings › Data retention that is going to start: the Super
      Admins and everyone with Edit there, when it is saved (not the person who saved it) or gets its day, and again the day
      before it starts (link `/settings/data-retention`). Whoever can approve or reject a barangay update, when it is sent
      (link `/residents/barangay-updates/<id>`).
    - A notice about a step that needs a second person never goes to whoever did the step before it, and to Super Admins
      only when nobody else can take it.
- **Who can take the next step (28 Dec 2026).** Where a page waits for somebody else, or has no button for the signed-in person,
  say who can:
  - `GET /staff/who-can/:step/:id` (steps: `barangay-update`, `advisory`, `closure`, `damage-report`, `casualty`,
    `preparedness` with the barangay's id, `relief-request`, `relief-list`, and `relief-hand-out` with the list's id) →
    `{ waiting, mine, needs: { item, action }, people: [{ name, role, super_admin, barangays }], total }`. Whoever may open the
    record may ask. `waiting: false` once it is decided. `mine: true` when the signed-in person did the step before it.
    `total: 0`: nobody can yet, so somebody has to get the right first.
  - `GET /staff/who-can?tab=residents&item=Barangay%20updates&actions=Submit%20barangay%20updates|Approve%20moves&barangay=Tawad`
    → `{ rights: [{ action, people, total }] }`: who has each right on a page (in Sakuna also an office of that area, and for
    `Distribute relief` a warehouse). Whoever may see the page may ask; `400 UNKNOWN_RIGHT` for a page or right that Access control doesn't have.
  - At most 12 people are named; `total` is how many there are. An older server answers 404: then name the roles instead.
- **Dashboards (p3/dashboards, additive; shapes in `sprint-plan/API-DASHBOARDS.md`):**
  - Overview reads: `GET /staff/sakuna-analytics/{incidents,evacuation-centres,advisories,summary}`, `/staff/service-analytics?kind=`, `/staff/resident-analytics`, `/staff/payment-analytics`. Each block is a `Source<>`: show `denied` / `unavailable` / `partial` as such, never as 0. Show "Test data" when `test_data` is true and "Test payments only" when `test_data_reasons` has `MOCK_PAYMENTS`.
  - **Add household member:** send `registration_channel` (`walk_in` or `outreach`) on `POST /staff/households/:id/members`; make the choice required in the form (Q-53). The server still accepts it missing (older clients) and records "not recorded".
  - **Staff inputs:** "Processing time (working days)" on a service (`PUT /staff/services/:key/processing-days`) and a programme budget (`PUT /staff/tulong-programmes/:key/budget`), shown to the service's managers only (Approve on the item, or Super Admin; Q-57).
- `GET /staff/me` returns the grants tree and scope that the portal's `core/access.ts` uses. Every list is already filtered to the person's barangays and items, so do not filter again client-side.
- Each portal page has a staff route under `/staff/...`, and the operation summary names the action it needs (for example "(Publish)"). A missing action returns `403 NO_ACCESS` / `MISSING_ACTION`, and an out-of-scope barangay `403 OUT_OF_SCOPE`.
- Every staff write is audited (`GET /staff/audit-log`). View-as (`POST /staff/view-as/:id`) applies the viewed person's access, but audit rows name the real actor.
- **Audit log (26 Dec 2026):** ask only for what the answer's `filters` lists; a server from before leaves `filters` out and passes over questions it doesn't know. `from` and `to` are whole days in Manila. `kind=changes` leaves out rows that only say somebody opened, listed or searched something. `entity` + `entity_id` + `related=1`, or `number=MM-RES-2026-0001`, is the whole history of one record. **With `kind` or `actor=resident` a page can be short or empty while `next_cursor` is set:** read on until it is null. `record` and `resident` say what a row is about, by number or public name.
- **Dashboard:** `/staff/dashboard` returns live counts (`figures:"live"`). Whether the portal shows them or keeps illustrative figures is still open.
- **Search:** `/staff/search` uses the portal's own matching code, so results line up with the client index.
- **Broadcasts:** sending is chunked (200 recipients per job). A due broadcast can stay `Scheduled` for a moment while `recipients` / `delivery` grow, then turns `Sent`. Cancelling in that window stops the remaining chunks, and residents already reached keep the notice. Advisory and opt-in pushes are also written by jobs a moment after publish.
- **Exports:** `POST /staff/exports` returns `202`. Poll `GET /staff/exports/:id` until `Ready`, then open `file_id` via `/files/:id/url`.

## Dev helpers (mock mode only)
`/dev/clock` (move time; moving it also drains the outbox and due jobs), `/dev/jobs/run` (run the outbox and due jobs now), `/dev/jobs/auth-sessions-sweep` (run the session sweep now, v1.1.1), `/dev/notifications/sent` (what a push would carry), `/dev/users` (demo accounts), `/dev/files/cleanup`, and mock payment completion (`/dev/payments/:id/simulate`). None of these exist in production.
