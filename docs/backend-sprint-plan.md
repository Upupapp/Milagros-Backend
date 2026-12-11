# Milagros Backend: Codebase Review and Node.js Roadmap (rev 2)

Prepared for Aryhan Milagros (Engineering Lead). Clarence Milagros builds it. Paul approves.
Revision 2, 4 Oct 2026 (Asia/Manila), with Paul's answers applied:

- **Fastify + TypeScript** (the house pattern from the PAAIPE backend).
- **No real infrastructure for now:** no Linode or cloud servers, no real database, no Firebase (Auth or FCM), no payment provider, no deploys, and no GitHub Actions. The core sprints build the endpoints and APIs against **local adapters** behind interfaces: an in-memory / JSON-file data layer, a mock auth provider, local disk file storage, a mock notification channel and a mock payment provider. Every sprint ships OpenAPI docs and tests, and runs with a local dev runner.
- **Infrastructure comes later:** Postgres, Firebase Auth, FCM, Linode, object storage, real payments, SMS and production launch are a separate phase outside the core sprints, **pending Paul's approval**.
- **Existing API shapes are kept:** `GET /api/v1/auth/me` (status, access_level, capabilities, per the inherited contract), and server-assigned reference numbers `DR-YYYY-####` (Dokyu), `AR-YYYY-####` (Tulong), `IR-YYYY-####` (Sakuna incidents).

Repo: `Upupapp/Milagros-Backend` (private, like `Milagros-Mobile` and `Milagros-Admin-Portal`). It is seeded with this plan only.

> **Status note, 8 Nov 2026.** This is the 4 Oct 2026 plan, kept as written for history except where marked. Since then:
> the core sprints and the v1 freeze are done (now 1.18.0); Firebase Auth exists as a **staging-only** adapter and FCM push
> as `NOTIFY=fcm` (both on `main`); a Postgres data adapter, S3-compatible storage and multi-server settings were built on
> `feature/postgres-adapter` and are on `main` now (corrected 23 Nov 2026), as is Semaphore SMS (BE-17). All are opt-in, tested only against local stand-ins, and **none is approved
> for production**. Production sign-in is blocked: the config refuses mock and Firebase auth with `NODE_ENV=production`.
> The hosting provider is **undecided** (the LGU's choice): the Linode/Caddy/pg-boss items below and the Google Cloud
> services named in `docs/ports-checklist.md` are options, not decisions. Current status per item: the README's
> "Infrastructure status" table.

Read-only review of the clients:

| Repo | Commit read | Last commit |
|---|---|---|
| `Upupapp/Milagros-Mobile` | `6de154a` | 2026-10-03 19:15 PHT |
| `Upupapp/Milagros-Admin-Portal` | `b1d66a5` | 2026-10-03 19:05 PHT |

---

## 1. Codebase summary

### 1.1 Headline: there is no backend today, in either repo

- Mobile `README.md` › "Screens only": *"There is no backend. Sign-in, requests, notifications and the resident profile stay on the device in `shared_preferences`."* No Firebase, FCM, APNs, payment provider or maps SDK.
- Admin `README.md`: *"There is **no backend yet**: every count, reference and 'Sample Resident' is sample data held in `src/app/core/`."* `PENDING.md` #1: "No backend, no real sign-in".
- No base URL, `.env`, `google-services.json` or `GoogleService-Info.plist` exists in either repo. The mobile app has no HTTP package (`pubspec.yaml`: image_picker, file_picker, permission_handler, shared_preferences, provider, intl, url_launcher, share_plus, flutter_svg, qr_flutter). The admin portal makes no `HttpClient` calls.
- **Inherited contract (worth reusing):** `Milagros-Mobile-App/MILAGROS_MASBATE_MOBILE_WEB_ALIGNMENT.md` came with the UPUP LGU template. It describes a *template* Laravel backend, not one Milagros has: `GET /api/v1/auth/me` (with `status`, `access_level`, `capabilities`), `GET /api/v1/statuses`, `POST/GET /api/v1/citizen/incidents` (idempotent on `client_uuid`), and server-assigned refs `DR-/AR-/IR-YYYY-####`. The mobile test `test/access_tier_contract_test.dart` pins that access-tier contract, so the new backend should keep those shapes.

### 1.2 Milagros-Mobile (citizen app)

**Stack:** Flutter 3.47 / Dart 3.13 (`Milagros-Mobile-App/pubspec.yaml`), Provider for state, SharedPreferences for persistence. The repo has no CI; a local pre-push hook (`scripts/hooks`) is the only gate. The iOS IPA is built, but there is no App Store Connect record yet (`PENDING.md` #5).

**Persistence seam.** All state lives in `lib/services/*`, so swapping in HTTP means changing these services and not the screens (Alignment doc §8):
`citizen_session_service.dart` (session), `requests_service.dart` (requests, appeals, milestones), `resident_profile_service.dart` (profile, family, household, emergency contact, photo), `government_id_wallet_service.dart` (wallet and signature), `master_file_service.dart` (reusable documents), `notifications_service.dart` and `notification_feed.dart` (read state, derived feed), `balita_service.dart` (like, comment, share, view), `discovery_store.dart` (saved posts, interested events), `app_preferences.dart` (accessibility, language, app lock, quiet hours). Catalogue data is hard-coded in `lib/services/mock_catalog.dart` (2,943 lines, 31 `CatalogItem`s) and `lib/data/*`.

**Features and screens (`lib/screens/`):**
| Area | Screens / evidence | Backend need |
|---|---|---|
| Onboarding | `onboarding/` (3 welcome screens) | Admin "Welcome screens" content (optional CMS) |
| Auth | `auth/login_screen.dart` ("Email or mobile" + Password, "Create account", "Continue as Guest"); `auth/register_screen.dart` (Full name, birth date, sex, mobile, email, address/barangay → **upload valid ID** (camera/gallery/file) → **face check** → terms → "Waiting for review" / "Verification not approved" → resubmit) | Identity, registration, verification queue, file upload |
| Access tiers | `models/access_level.dart`: guest < unverified < verified. Guest sees Balita and Events, Unverified adds Sakuna, Verified adds Dokyu and Tulong (Alignment §4a) | `/auth/me` capabilities |
| Home | `home/home_screen.dart`, banner carousel, advisory card, rejected card, Mayor pop-up poster (`widgets/promotional_banner_dialog.dart`, `milagros_promotion.dart`) | Banners, pop-ups, advisories |
| Dokyu (documents) / Tulong (assistance) | `shared/service_catalog_screen.dart`, `catalog/*`, `shared/service_request_wizard_screen.dart` (Applicant info → form-spec steps → Requirements and Attachments (Master File reuse) → Payment method → Review), `shared/request_detail_screen.dart` (milestone timeline, flagged requirements, rejection, **appeal** `shared/appeal_screen.dart`), `money/*` (receipt, claim ticket, payment history) | Catalogue, requests, attachments, workflow, payments, appeals |
| Sakuna (emergency) | `catalog/incident_report_screen.dart` (type: Flooding, Fire, Landslide, Medical emergency, Road accident, Other; barangay; landmark; description; optional photo), `sakuna/my_reports_screen.dart`, evacuation centres, `directory/hotlines_screen.dart` | Incidents, centres, hotlines, advisories |
| Balita (news feed) | `balita/*`: posts with media, likes, comments, share, saved posts | Posts, engagement, moderation |
| Events | `events/*`: list, detail, "interested" | Events, RSVP-lite |
| Profile | `profile/resident_profile/*` (personal, family, household, review and submit), `profile/g6/*` (household, members), `edit_profile_screen.dart`, `profile_photo_screen.dart` (photo-change cooldown in `models/resident_profile.dart`) | Resident master profile |
| Digital ID | `profile/digital_id_screen.dart`, `profile/g6/digital_id_card.dart`, QR in `utils/resident_id_qr.dart` (currently plain text marked "DEMO ONLY"), wallet of 14 government ID types `models/government_id_type.dart`, `profile/ids/*` (add in 4 steps, photos, consent share), signature pad | Resident ID issuance, signed QR, wallet storage |
| Notifications | `notifications/*` (inbox channels: requests, balita, events, advisories `models/inbox_channel.dart`; preferences: Requests, Balita, Events, General advisories, Emergency advisories (locked on), Account and verification; duplicate-account resolution screens) | Inbox, push, prefs, duplicates |
| Directory | `directory/*` (offices and heads, barangay halls, hotlines) | Directory read API |
| Support / settings | `support/help_support_screen.dart`, `support/report_problem_screen.dart` ("Saved on this device"), `settings/*` (change password, app lock, quiet hours, language, data storage) | Problem reports, FAQ, password |
| Search | `search/global_search_screen.dart` | Search endpoint (optional) |

**Data models (`lib/models/`):** `CitizenAccount` (id, first and last name, email, mobile, barangay, purok, address, birthdate, sex, civilStatus, occupation, profileCompleteness, status), `ResidentProfile` → `Individual` (~35 fields incl. sector flags isSeniorCitizen/isPWD/isSoloParent/isVoter/isFourPsBeneficiary, education fields, relationshipToHead, linkedCitizenAccountId), `Family`, `Household` (ownership, type, rooms, water, toilet, electricity, internet, monthlyIncome), `ServiceRequest` (referenceNumber, applicantId, typeName, category dokyu|tulong|sakunaIncident, office, purpose, status, statusHistory[actor, remarks], attachments, formFields, fee, paymentMethod, receipt, flaggedRequirements, appeal), `FlaggedRequirement`, `RequestAppeal` (open|granted|denied, 30 days), `Attachment` (has `remoteUrl` reserved), `Receipt` (gcash|maya|onsite|free), `CatalogItem` + `ServiceFormSpec` (field types text, textarea, number, date, select, multiselect, checkbox, derivedAge, visibleWhen), `WalletId` + `IdHolder`, `MasterFileDocument`, `Announcement`/`PostMedia`/`PostComment`/`EventItem`, `EvacuationCenter`, `AppNotification`.

**Status vocabulary:** 17 canonical labels in `lib/theme/app_status.dart`, enforced by `test/status_parity_test.dart`. Never invent a label. Request milestones are `Submitted → Under Verification → Approved → Mark to Release → Released`, with branches `Under Review` and `Rejected` (`models/request_milestones.dart`).

### 1.3 Milagros-Admin-Portal (staff / super admin)

**Stack:** Angular 22 (standalone, signals), TypeScript 6, Vitest, `pdfjs-dist` (reads uploaded PDFs in the browser), Node 24. Hosted on Netlify by manual deploy (https://milagros-admin.netlify.app). The site is public, sign-in is a demo account picker (`pages/sign-in.ts`), and all state is in localStorage via `core/persist.ts`.

**Structure:** 14 tabs, 5 clusters, 54 sub functions (`src/app/core/nav.ts`):
| Tab | Sub functions | Actions |
|---|---|---|
| Dashboard | Overview, My work queue, Reports & exports | View, Export |
| Residents | Registry, Verification queue, Duplicate accounts, Households, Rejected & appeals | View, Verify, Edit, Export |
| Digital ID | Resident IDs, Government ID wallet, QR scan log, ID card templates | View, Issue, Suspend |
| Dokyu | Request queue, Services catalogue, Requirements & forms, Fees, Release & pickup | View, Process, Approve, Release |
| Tulong | Applications, Programs, Windows & eligibility, Payouts | View, Process, Approve, Release |
| Sakuna | Incident reports, Hotlines, Evacuation centres, Advisories & alerts | View, Respond, Publish |
| Payments | Transactions, Payment methods, Reconciliation | View, Reconcile, Refund |
| Balita & Events* | Posts, Events, Categories & tags | View, Write, Publish |
| App content* | Home banners, Tab pop-up posters, Welcome screens, App text & labels | View, Edit, Publish |
| Notifications | Broadcasts, Templates, Delivery log | View, Send |
| Directory* | Offices & heads, Elected officials, Office hours, Barangay halls | View, Edit |
| Support | Problem reports, Help & FAQ, Privacy requests | View, Reply, Close |
| Access control* | Admin users, Roles, Permissions, Scopes, Audit log | View, Grant, Revoke |
| System settings* | Barangays, Status labels, Branding, Data retention | View, Edit |
(* = `lguOnly`, so a barangay scope does not narrow it.)

Grant items: 20 Dokyu services, 10 Tulong programs, 15 ID types (`TAB_ITEMS` in `nav.ts`).

**Access model (`core/access.ts`, `docs/ACCESS_MODEL.md`):** Person = {scope: 'lgu' | barangay[], tabs: {tab: {subs[], items: {item: actions[]}}}, superAdmin}. Rules: any action implies View; Grant/Revoke are needed to change access; nobody edits their own access; Super Admin is immutable; view-as is Super Admin only and logged under the real actor; every list is filtered by barangay and item. The doc says outright: *"This is not security yet… A real deployment must enforce the same rules on a server."* **Roles** (`core/roles.ts`, `docs/ROLES.md`) map RA 7160 municipal and barangay positions to grants. Staff roles are the head's role minus Approve, Refund, Publish, Grant, Revoke, Suspend, Issue and Close.

**Workflow (`core/workflow.ts`):** a state machine per status → allowed steps + required action (Process / Approve / Release / Verify / Respond). Sakuna: New → Acknowledged → Closed. Residents: Pending Review/Resubmitted → Verified/Rejected.

**Records (admin shapes):** `RequestRecord` (`core/request-store.ts`: tab, item, resident, barangay, source 'Mobile App' | 'Barangay Encoder', serviceKey, version, answers, requirements[{label, received, flag}], payment{required, fee, method, reference, assessed}, history, appeal, claimedBy), `ResidentRecord` (`core/resident-store.ts`: profile, verification checks, rejection, duplicateOf, household, emergency contact, card{number, issued, until, status Active/Suspended/Expired}, wallet, history), `ServiceDefinition` (`core/service-def.ts`, JSON Schema at `docs/service-builder/service-definition.schema.json`: key, kind, group, office, fee, payment{required, amount, methods}, days, requirements, process, handledBy barangay|lgu, formSpec, status Draft/Published/Paused/Archived, version, output, assistance, window{dates, slots}, eligibility{age, barangays, oncePer}, rejectionReasons, staff[{personId, actions}]), ID templates (`core/id-template-store.ts`), broadcasts by barangay (`pages/broadcasts.ts`).

**Service builder** (`docs/service-builder/01–07`): an 8-step builder publishes Dokyu services and Tulong programs as versioned JSON definitions the mobile wizard can render unchanged (`04-mobile-app.md` mapping). It is blocked on a backend (`06-build-status.md`: store definitions, real sign-in, file storage, OCR, payments).

**Owner rulings (admin `CLAUDE.md`, 3 Oct 2026):** a rejection can be appealed once within 30 days (reads "Under Review"), roles follow real LGU offices, everything saved is atomic (status never outlives its record), and the mobile app is the source of truth for fields and statuses.

### 1.4 Cross-cutting facts that shape the backend

- **One record per resident** shared by Residents and Digital ID. The Resident ID number = the account number, prefix `MM-` (mobile `PENDING.md`).
- **27 barangays** (`docs/MILAGROS_BARANGAYS.md`, admin `core/barangays.ts`) are the scope dimension for almost every table.
- **Files everywhere:** valid ID and selfie (registration), profile photo, requirement attachments, master-file docs, wallet ID front and back, signature, incident photo, Balita media, banners, posters, event images, service source documents (Word/PDF), released documents.
- **Payments:** GCash, Maya, Onsite and Free. Fees can be fixed or "assessed by the office". No provider account exists yet; it needs the LGU (`05-requests-payments-approval.md`).
- **Privacy:** RA 10173 consent on the wallet share, privacy requests in Support, data retention in Settings, a DPO is undecided (admin `PENDING.md` #6). Repos are private and use synthetic data only.

---


---

## 2. Proposed backend (local-first)

### 2.1 Stack

| Layer | Now (core sprints) | Later (infrastructure phase, pending Paul) |
|---|---|---|
| Runtime | Node.js 24, TypeScript, ESM | same |
| HTTP | **Fastify 5** + `zod` (`fastify-type-provider-zod`), `@fastify/swagger` + `@fastify/swagger-ui` at `/docs`, `@fastify/multipart`; rate limiting by the backend's own in-process fixed-window limiter (`src/plugins/security.ts`, corrected 8 Nov 2026: `@fastify/rate-limit` was planned but never used) | a shared store when several servers run |
| Data | **Repository interfaces** with two local adapters: `memory` (tests) and `file` (dev; one JSON file per collection under `./data/`, atomic write-rename, a single-writer lock). Seed loader + `npm run seed` / `npm run reset`. | `postgres` adapter (`pg` + numbered SQL migrations) passing the same repository contract tests |
| Auth | **`AuthProvider` interface** → `MockAuthProvider`: demo users with password `demo`, local HS256 tokens, sign-in at `POST /api/v1/dev/auth/sign-in` (enabled only when `AUTH_PROVIDER=mock`). Demo staff and roles come straight from the Admin Portal (`core/access.ts` `PEOPLE`, `core/roles.ts`). | `FirebaseAuthProvider` (Admin SDK token verification). Roles and grants stay in our DB either way. |
| Files | **`StorageProvider` interface** → `LocalDiskStorage` (`./uploads/`, HMAC-signed expiring URLs served by the API itself) | S3-compatible object storage adapter (planned for Linode Object Storage; hosting now undecided) |
| Notifications | **`NotificationChannel` interface** → `MockChannel`: records every push/SMS/email to an in-memory + file log, viewable at `GET /api/v1/dev/notifications/sent` | FCM (push), SMS aggregator, email |
| Payments | **`PaymentProvider` interface** → `MockPaymentProvider`: simulated GCash/Maya checkout page + simulated signed webhook; Onsite is handled manually by staff | PayMongo / Maya Business / Xendit adapter |
| Jobs | `JobQueue` interface → in-process queue with `setInterval` scheduler (expiry, outbox, exports) | pg-boss on Postgres |
| QR signing / field encryption | Local dev keys from `.env.local` (Ed25519 for ID QR, AES-256-GCM for wallet ID numbers); generated on first run, never committed | Managed secrets on the server |
| Dev runner | `npm run dev` (tsx watch) → `http://localhost:3000`, `/docs` OpenAPI UI, `GET /openapi.json`; `npm run dev:lan` binds 0.0.0.0 so a phone/simulator on the same Wi-Fi can reach it | – |
| Quality gate | `npm run check` = typecheck + `node --test` (unit, route, contract) + OpenAPI lint (`@redocly/cli lint`); local pre-push hook. **No GitHub Actions.** | same |

The adapter is chosen by env (`DATA_ADAPTER=memory|file`, `AUTH_PROVIDER=mock`, `STORAGE=local`, `NOTIFY=mock`, `PAYMENTS=mock`). The app code only sees interfaces, so plugging in Postgres or Firebase later is a new adapter + config, with no route changes.

### 2.2 Module layout

```
src/
  app.ts  server.ts  config/ (zod-validated env)
  ports/            Repository<T>, UnitOfWork, AuthProvider, StorageProvider,
                    NotificationChannel, PaymentProvider, JobQueue, Clock, IdGen
  adapters/
    data/memory/  data/file/          (postgres/ later)
    auth/mock/                        (firebase/ later)
    storage/local/                    (s3/ later)
    notify/mock/                      (fcm/, sms/ later)
    payments/mock/                    (paymongo/ etc. later)
  plugins/ auth · access (policy engine) · audit · errors · idempotency · rate-limit · openapi
  modules/
    reference/ identity/ access/ residents/ files/ catalog/ requests/ payments/
    digital-id/ sakuna/ content/ directory/ notifications/ support/ reports/ dev/
  seed/   barangays, offices, status labels, demo staff + roles (from the portal), demo residents (synthetic),
          Dokyu/Tulong catalogue (from mock_catalog.dart), directory, sample posts/events
test/
  contract/  repository contract suite (every data adapter must pass it), /auth/me and ServiceRequest
             JSON fixtures shared with the mobile models, access/workflow parity cases ported from the portal
```

**Repository contract.** Every repository has `get, list(filter, page), insert, update(id, patch, expectedVersion), delete` plus a `UnitOfWork.run(fn)` that is all-or-nothing. Rows carry `version` for optimistic concurrency. The memory and file adapters implement it now, and the Postgres adapter must pass the same contract tests later. This keeps the admin rule "a status never outlives its record" true across adapters.

### 2.3 Data model (entities)

Conventions (the same in the in-memory/file store now and Postgres later): `uuid` PKs, `created_at/updated_at timestamptz`, soft delete where records must be kept, `barangay_id` on every resident-scoped row so scope filtering is one `WHERE`. Statuses are stored as their canonical label text, checked against `status_labels`.

**Reference:** `barangays` (27, code, name, population_2020, hall address) · `offices` (24 LGU offices, head title) · `status_labels` (17, meaning, set_by) · `system_settings` (k/v JSONB) · `reference_sequences` (prefix, year, next_val) for `DR-/AR-/IR-/PAY-YYYY-####` · `retention_policies`.

**Identity & access:** `users` (firebase_uid UNIQUE, kind citizen|staff, email, phone, disabled_at) · `devices` (user_id, fcm_token, platform, last_seen) · `staff_profiles` (user_id, display_name, role_title, role_key, super_admin, scope_kind lgu|barangays) · `staff_scope_barangays` · `roles` (key, title, office_id, source citation, default grant JSONB) · `staff_grants` (staff_id, tab, sub_slug, item, actions text[]); UNIQUE(staff_id, tab, sub_slug, item) · `audit_log` (actor_id, viewing_as_id, action, entity, entity_id, before JSONB, after JSONB, ip, at); append-only.

**Residents:** `resident_accounts` (user_id, resident_no `MM-…`, status Unverified|Verified|Rejected, verification_status, barangay_id, profile_completeness, blocked) · `individuals` (all `Individual` fields; name fields locked after verification; sector flags; `linked_account_id`) · `families` (head_individual_id, household_id, barangay_id) · `family_members` · `households` (utilities, income, address, barangay_id) · `emergency_contacts` · `verification_submissions` (account_id, id_type, id_file_id, selfie_file_id, submitted_at, status, checks JSONB [6 checks], reviewer_id, reason, fixes) · `duplicate_candidates` (a_id, b_id, match JSONB, status, resolution) · `profile_changes` (field, old, new, by, at).

**Files:** `files` (owner_user_id, bucket, key, mime, size, sha256, purpose enum, scan_status, retention_until, deleted_at) · `master_file_documents` (account_id, document_type, file_id, origin, service_name).

**Catalogue:** `services` (key UNIQUE, kind dokyu|tulong, group, office_id, status, current_version, handled_by) · `service_versions` (service_id, version, definition JSONB validated against the repo schema, published_at, published_by) · `service_staff` (service_id, staff_id, actions[]).

**Requests:** `requests` (reference_no UNIQUE, category dokyu|tulong|sakuna, service_id, service_version, applicant_account_id, barangay_id, source 'Mobile App'|'Barangay Encoder', purpose, status, admin_remarks, guidance, expected_days, client_uuid UNIQUE NULLS NOT DISTINCT, claimed_by, submitted_at, rejected_at) · `request_answers` (request_id, field_key, value JSONB) · `request_requirements` (label, file_id, received, flag_reason, flagged_at, resolved_at) · `request_status_history` (status, actor_label, actor_id, remarks, at) · `request_appeals` (grounds, filed_at, state, decision, decided_by, decided_at); UNIQUE(request_id) · `releases` (request_id, pickup_at, claim_code, released_by, released_at, output_file_id) · `tulong_payouts` (request_id, form Cash|Goods|Service, amount, paid_at, by).

**Payments:** `payment_transactions` (ref `PAY-…`, request_id, method GCash|Maya|Onsite|Free, amount_centavos, assessed, status, provider, provider_ref, paid_at) · `receipts` · `refunds` · `reconciliation_days` · `provider_webhook_events` (idempotent by provider event id).

**Digital ID:** `resident_ids` (account_id, number = resident_no, issued_at, valid_until, status Active|Suspended (Expired is derived), suspend_reason, template_version) · `id_card_templates` (fields shown JSONB, version) · `id_qr_keys` (kid, public key, active) · `id_scans` (resident_id_id, scanner_staff_id, where, result, read JSONB, at) · `wallet_ids` (account_id, type_key, id_number_enc, last4, name_on_id, expires_on, front_file_id, back_file_id, primary, holder JSONB, extra JSONB); UNIQUE(account_id, type_key) · `signatures` (account_id, strokes JSONB or file_id).

**Sakuna:** `incidents` (ref `IR-…`, reporter_account_id, type, barangay_id, landmark, description, lat, lng, photo_file_id, status New|Acknowledged|Closed (map to mobile labels), client_uuid) · `incident_history` · `hotlines` (line, number, source, shown) · `evacuation_centres` (barangay_id, capacity, occupancy, services, amenities, contact, is_sample) · `advisories` (title, body, severity, audience barangays[], published_at, status).

**Content:** `post_categories` · `posts` (kind, title, body, official, author, barangay_id NULL, media JSONB, status Draft|Published|Archived, published_at) · `post_media` (file_id, type image|video) · `post_likes` · `post_comments` (moderation status) · `post_saves` · `post_views` (daily counter) · `events` (title, date, time, venue, category, summary, agenda JSONB, image_file_id, status) · `event_interests` · `home_banners` · `tab_posters` (tab, headline, topics[], tagline, photo_file_id, audience, status) · `welcome_screens` (n, line_a, line_b, photo_file_id, status) · `app_texts` (where, lang, text, status).

**Directory:** `office_contacts`, `elected_officials` (portrait_file_id, source), `office_hours`, `barangay_halls`.

**Notifications:** `notifications` (user_id, channel requests|balita|events|advisories|account, kind, title, body, deep_link, read_at, created_at) · `notification_preferences` (user_id, channel, enabled; emergency forced on) · `quiet_hours` · `notification_templates` · `broadcasts` (title, body, audience lgu|barangays[], sent_by, sent_at) · `delivery_log` (broadcast_id/notification_id, device_id, status, error) · `outbox_events` (domain events → notification fan-out).

**Support:** `problem_reports` · `problem_report_replies` · `faq_entries` · `privacy_requests` (type access|correct|delete, status, handled_by, due_at).


In the local adapters, each entity is a collection (`data/<entity>.json`). Field names and constraints (unique keys, foreign keys, enums) are enforced in the repository layer and covered by contract tests, so the Postgres migration is a straight translation.

### 2.4 API surface (v1, JSON, `/api/v1`)

Auth header `Authorization: Bearer <token>`: a mock-provider token now, a Firebase ID token later (same header, same `/auth/me` response). Citizen and staff routes are separate prefixes so the policy is explicit.

| Domain | Citizen (mobile) | Staff (admin) |
|---|---|---|
| Health/meta | `GET /health/live`, `/health/ready`, `GET /statuses` (labels + `citizen_capability_requirements`), `GET /barangays` | same |
| Identity | `POST /citizen/register`, `GET /auth/me` (status, access_level, capabilities), `POST /devices`, `DELETE /devices/:id`, `DELETE /citizen/account` (privacy erase request) | `GET /staff/me` (grants tree, scope), `POST /staff/view-as/:id` (super admin) |
| Access | – | `GET/POST/PATCH/DELETE /staff/users`, `GET /staff/roles`, `POST /staff/users/:id/apply-role`, `PUT /staff/users/:id/grants`, `GET /staff/audit-log` |
| Files | `POST /files` (multipart; purpose, mime, size checks) → file id; `GET /files/:id/url` → short-lived signed local URL; `GET /files/:id/raw?sig=` (local storage) | same, scoped |
| Profile | `GET/PATCH /citizen/profile`, `PUT /citizen/profile/photo`, `GET/PUT /citizen/household`, `POST/PATCH/DELETE /citizen/family-members/:id`, `PUT /citizen/emergency-contact`, `GET/POST /citizen/master-file` | `GET /staff/residents?barangay&status&q`, `GET /staff/residents/:id`, `PATCH /staff/residents/:id` (Edit; name locked), `POST /staff/residents/:id/transfer`, `GET /staff/households/:id` |
| Verification | `POST /citizen/verification` (id type, id file, selfie file), `GET /citizen/verification` | `GET /staff/verification-queue`, `POST /staff/verification/:id/decision` (approve with 6 checks / reject with reason + fixes) |
| Duplicates | `GET /citizen/duplicates`, `POST /citizen/duplicates/:id/resolve` | `GET /staff/duplicates`, `POST /staff/duplicates/:id/resolve` |
| Catalogue | `GET /catalog?kind=dokyu|tulong&since=` (published only; ETag for offline cache), `GET /catalog/:key` | `GET/POST /staff/services`, `PUT /staff/services/:key/draft`, `POST /staff/services/:key/publish|pause|resume|archive|restore`, `GET /staff/services/:key/versions` |
| Requests | `POST /citizen/requests` (idempotent `client_uuid`; server ref), `GET /citizen/requests`, `GET /citizen/requests/:id`, `POST /citizen/requests/:id/cancel`, `POST /citizen/requests/:id/requirements/:rid/replace`, `POST /citizen/requests/:id/appeal` | `GET /staff/requests?tab&status&barangay&item`, `GET /staff/requests/:id`, `POST /staff/requests/:id/transition` {to, remarks} (validated by the workflow table + action grant), `POST /staff/requests/:id/flag`, `POST /staff/requests/:id/appeal/decision`, `POST /staff/requests/walk-in`, `POST /staff/requests/:id/release`, `PUT /staff/requests/:id/assessment` |
| Payments | `POST /citizen/payments/:requestId/intent` (mock checkout now), `GET /citizen/payments`, `GET /citizen/receipts/:id` | `GET /staff/payments`, `POST /staff/payments/:id/mark-paid` (onsite), `POST /staff/payments/:id/refund`, `GET/POST /staff/reconciliation`; `POST /webhooks/payments/:provider` (mock provider simulates it) |
| Tulong | (via catalogue/requests) | `GET/PUT /staff/programs/:key/window`, `GET/POST /staff/payouts` |
| Digital ID | `GET /citizen/resident-id` (card + signed QR token), `GET/POST/PATCH/DELETE /citizen/wallet[/:id]`, `PUT /citizen/signature` | `GET /staff/resident-ids`, `POST /staff/resident-ids/issue`, `POST /staff/resident-ids/:id/suspend|reinstate|reissue`, `GET/PUT /staff/id-templates`, `POST /staff/id-scans/verify` (QR → result), `GET /staff/id-scans`, `GET /staff/wallet-types/:key` (stats, masked) |
| Sakuna | `POST /citizen/incidents` (unverified allowed, idempotent), `GET /citizen/incidents`, `GET /hotlines`, `GET /evacuation-centres`, `GET /advisories` | `GET /staff/incidents`, `POST /staff/incidents/:id/transition`, CRUD `/staff/hotlines`, `/staff/evacuation-centres`, `/staff/advisories` (+ publish) |
| Content | `GET /posts?cursor`, `GET /posts/:id`, `POST/DELETE /posts/:id/like`, `GET/POST /posts/:id/comments`, `POST/DELETE /posts/:id/save`, `POST /posts/:id/view`, `GET /events`, `POST/DELETE /events/:id/interest`, `GET /app-content` (banners, posters, welcome screens, texts; one cached bundle) | CRUD + publish for `/staff/posts`, `/staff/events`, `/staff/categories`, `/staff/comments/:id/moderate`, `/staff/banners`, `/staff/posters`, `/staff/welcome-screens`, `/staff/app-texts` |
| Directory | `GET /directory` (offices, officials, hours, halls) | CRUD `/staff/directory/*` |
| Notifications | `GET /citizen/notifications`, `POST /citizen/notifications/read`, `GET/PUT /citizen/notification-preferences` | `GET/POST /staff/broadcasts` (Send), CRUD `/staff/notification-templates`, `GET /staff/delivery-log` |
| Support | `POST /citizen/problem-reports`, `GET /faq`, `POST /citizen/privacy-requests` | `GET /staff/problem-reports`, `POST …/:id/reply|close`, CRUD `/staff/faq`, `GET/POST /staff/privacy-requests/:id/…` |
| Reports | – | `GET /staff/dashboard`, `GET /staff/work-queue`, `GET /staff/search?q`, `POST /staff/exports` (CSV; Export action) |
| Dev only (`NODE_ENV!=production`) | `POST /dev/auth/sign-in` {email or mobile, password `demo`} → token; `GET /dev/users` (demo accounts list, like the portal's sign-in picker) | `POST /dev/reset`, `POST /dev/seed`, `GET /dev/notifications/sent`, `POST /dev/payments/:id/simulate` {paid, failed}, `POST /dev/clock` (time travel for expiry/appeal tests) |

Every route has a zod schema → OpenAPI. Errors use one envelope `{ "error": { "code", "message", "details" } }`. Lists are cursor-paginated (`?cursor&limit`). Writes accept `Idempotency-Key`, and citizen submits accept `client_uuid`.

### 2.5 Auth and roles (mock now, same contract later)

- **Citizens:** a token from the mock provider identifies a user. `/auth/me` returns `status`, `access_level` (Unverified | Verified) and `capabilities` (dokyu, tulong, sakuna_incident, community_post, satisfaction_survey) exactly as in Alignment §4a. Guest = no token. Capabilities are enforced on every citizen route.
- **Staff:** demo staff are seeded from the portal's `PEOPLE` and `roles.ts` (Super Admin, MSWDO Staff 2, barangay staff, etc.). A `requireGrant(tab, sub, action, item)` hook ports `core/access.ts`: action implies View, Super Admin bypasses, barangay scope filters lists unless the tab is `lguOnly`, and item filtering applies on Dokyu, Tulong and Digital ID. Grant/Revoke, no self-edit, immutable Super Admin and logged view-as are all server-side.
- **Workflow:** the server owns the transition table from `core/workflow.ts` and the mobile milestones; clients cannot set arbitrary statuses.
- **Swap later:** `FirebaseAuthProvider.verify(token) → Identity {uid, email, phone}` replaces the mock. Nothing else changes. MFA for staff is enforced at that point.

### 2.6 Local run (no infrastructure)

```sh
npm install
cp .env.example .env.local       # adapters: file / mock / local
npm run seed                     # demo data (synthetic only)
npm run dev                      # http://localhost:3000  ·  /docs  ·  /openapi.json
npm run check                    # typecheck + tests + OpenAPI lint
```

The Admin Portal (`localhost:4200`) points at `http://localhost:3000/api/v1` through an environment file. The mobile app points at `http://<laptop LAN IP>:3000` via `--dart-define=API_BASE_URL=…`. That client wiring is Rhowel's and Gaston's work, not part of this repo.

---

## 3. Core sprint plan (28 sprints, no infrastructure)

Each sprint is sized for one engineer (Clarence), about 1 week. **Every sprint's acceptance criteria include:** the new routes appear in `/openapi.json` with request/response schemas and examples, the routes have tests (happy path, validation, auth/scope) that run in `npm run check`, and the feature works with `npm run dev` on the file adapter. "Unblocks" names which client can integrate locally afterwards. Pushes go through Aryhan with Paul's approval.

### Phase A: Foundations (S1–S7)

**S1: Scaffold, dev runner, OpenAPI and test harness**
- Tasks: Fastify 5 + TS + zod type provider; zod-validated config; `GET /health/live`, `/health/ready`; error envelope; request IDs + pino logs; `@fastify/swagger` + UI at `/docs`, `GET /openapi.json`; `npm run dev`, `dev:lan`, `check`; `node --test` harness using `app.inject()`; Redocly lint; pre-push hook; `.env.example`; agent rules (synthetic data only, never invent status labels).
- Depends on: none.
- Acceptance: a clean clone runs `npm install && npm run check && npm run dev`; `/docs` renders; no network calls at runtime.
- Unblocks: none.

**S2: Data layer ports, memory/file adapters and reference data**
- Tasks: `Repository<T>`, `UnitOfWork`, `Clock`, `IdGen` ports; memory adapter; file adapter (JSON per collection, atomic rename, lock, versioned rows); repository contract test suite; seed loader; `npm run seed/reset`; reference entities: barangays (27), offices (24), status labels (17), settings; `ReferenceSequence` → `DR-/AR-/IR-/PAY-YYYY-####`; `GET /barangays`, `GET /statuses` (labels + `citizen_capability_requirements`).
- Depends on: S1.
- Acceptance: both adapters pass the contract suite; data survives a dev restart on the file adapter; 100 concurrent `next('DR')` give unique sequential refs; status labels match the `app_status.dart` fixture exactly.
- Unblocks: both (barangays, statuses).

**S3: Mock auth provider and `/auth/me`**
- Tasks: `AuthProvider` port + `MockAuthProvider` (demo citizens and staff, password `demo`, HS256 tokens with expiry); `POST /dev/auth/sign-in`, `GET /dev/users`; auth plugin (Bearer → Identity → user); `users`, `resident_accounts`, `devices`; `POST /citizen/register` (Unverified, `MM-` resident no); `GET /auth/me` with the §4a contract; `POST/DELETE /devices` (stored for the mock channel).
- Depends on: S2.
- Acceptance: the `/auth/me` JSON matches a fixture copied from Alignment §4a; expired/invalid token → 401; the dev routes do not exist when `AUTH_PROVIDER` is not `mock`.
- Unblocks: **mobile** (sign-in, sign-up, guest), **admin** (sign-in instead of the picker).

**S4: Staff RBAC policy engine with portal demo users**
- Tasks: `staff_profiles`, scope, `staff_grants`, `roles`; seed from `core/access.ts` `PEOPLE` and `core/roles.ts`; `requireGrant` hook + scope filter helper; `GET /staff/me` returning the portal's `Person` shape; port `access.spec.ts` cases.
- Depends on: S3.
- Acceptance: every ported access case passes; barangay-scoped staff get 403 out of scope and filtered lists; `lguOnly` tabs ignore scope.
- Unblocks: **admin** (sidebar and guards from the server).

**S5: Access control API and audit log**
- Tasks: admin users CRUD (create also creates a mock-auth identity), apply role (needs Grant + Revoke), edit grants (no self-edit, Super Admin immutable), disable user = revoke their tokens, view-as (Super Admin; logged `viewing_as_id`); audit plugin on every staff write (before/after); `GET /staff/audit-log`.
- Depends on: S4.
- Acceptance: every rule in `docs/ACCESS_MODEL.md` has a test; every staff write leaves one audit row.
- Unblocks: **admin** (Access control tab).

**S6: Local file storage**
- Tasks: `StorageProvider` port + `LocalDiskStorage`; `files` entity; `POST /files` (multipart; per-purpose mime/size allowlist: id_scan, selfie, profile_photo, requirement, wallet_front/back, signature, incident_photo, post_media, banner, poster, portrait, service_source, output_document); sha256; image downscale to 1200 px + EXIF strip (`sharp`); signed expiring `GET /files/:id/url`; owner/scope checks; orphan cleanup job.
- Depends on: S3, S4.
- Acceptance: a citizen cannot fetch another citizen's file; an expired or tampered signed URL → 403; wrong mime / oversize → 422.
- Unblocks: both (every upload).

**S7: Domain events, mock notification channel and job queue**
- Tasks: `outbox_events` + in-process dispatcher; `JobQueue` port (in-process); `NotificationChannel` port + `MockChannel` (records push/SMS/email payloads); `GET /dev/notifications/sent`; `POST /dev/clock` for time-based tests.
- Depends on: S2.
- Acceptance: emitting an event inside a failed unit of work sends nothing; the mock channel log shows the payload a real FCM call would have carried.
- Unblocks: none directly (used by S9 onward).

### Phase B: Residents (S8–S11)

**S8: Resident master profile.** `individuals`, emergency contact, profile history; `GET/PATCH /citizen/profile` (mobile `Individual` field names, server-computed completeness, name locked after verification, photo cooldown); staff registry list/detail/edit/transfer with scope. *Unblocks mobile (Profile) and admin (Registry, resident page).*

**S9: Registration verification.** `verification_submissions`; citizen submit (ID type + ID file + selfie + terms) and status; staff queue; decision (approve only with all 6 checks; reject needs reason + fixes); resubmit → Resubmitted; events → mock notifications; `/auth/me` capabilities flip. *Acceptance: state machine matches `docs/RESIDENTS_AND_ID.md`. Unblocks mobile (register steps, waiting/rejected screens) and admin (Verification queue, review, Rejected).*

**S10: Households and families.** Households, families, members; citizen CRUD for members and household info (option lists from the apps); staff read-only household page; scope by household barangay. *Unblocks both.*

**S11: Duplicate accounts.** Matcher on register + nightly job (name + birthdate + barangay, mobile/email); `duplicate_candidates`; citizen resolution endpoints for the mobile duplicate screens; staff list + resolve (merge moves requests in one unit of work). *Unblocks both.*

### Phase C: Services and requests (S12–S18)

**S12: Service catalogue.** `services` + `service_versions` validated against `docs/service-builder/service-definition.schema.json` (Ajv); seed 20 Dokyu + 10 Tulong from `mock_catalog.dart`; public `GET /catalog` (published only, ETag); staff draft/publish/pause/resume/archive/restore/copy; publish syncs service staff → grants. *Acceptance: a portal-downloaded definition imports unchanged; mobile `CatalogItem`/`ServiceFormSpec` fixture round-trips. Unblocks both.*

**S13: Request submission.** `requests`, answers, requirements, status history; `POST /citizen/requests` (Verified only; validates against the pinned form spec incl. visibleWhen; eligibility, window, slots; files or master-file reuse; **server ref `DR-YYYY-####` / `AR-YYYY-####`**; idempotent `client_uuid`); list/detail in the mobile `ServiceRequest` JSON shape; cancel. *Acceptance: replay returns the same request (200); `ServiceRequest.fromJson` fixture decodes. Unblocks mobile.*

**S14: Staff workflow and walk-ins.** Server transition table ported from `core/workflow.ts`; queue with tab/status/barangay/item filters and `handledBy` routing; transition (action checked on the record's item); flag requirement → Under Review; citizen replace → Resubmitted; reject with reason; claim; walk-in (`source: Barangay Encoder`); events. *Acceptance: mirrors `workflow.spec.ts`; illegal → 409; missing action → 403 naming it. Unblocks both.*

**S15: Appeals, release and pickup.** One appeal within 30 days (reads Under Review; granted → Under Verification; denied final); Mark to Release → Release; claim code/ticket; Release & pickup list. *Acceptance: `request_appeal_test.dart` scenarios replayed via `/dev/clock`. Unblocks both.*

**S16: Master file and output documents.** Reusable master-file documents; a local PDF output for released Dokyu (pdf-lib) watermarked **SAMPLE** until the LGU approves the seal; `GET /citizen/requests/:id/output`. *Unblocks mobile.*

**S17: Payments with the mock provider.** `PaymentProvider` port + `MockPaymentProvider` (simulated GCash/Maya checkout + signed webhook, `POST /dev/payments/:id/simulate`); Free / Fixed / Assessed fees; Onsite mark-paid by staff; Approved → Mark to Release waits for payment; refunds; reconciliation; receipts in the mobile `Receipt` shape; `PAY-YYYY-####`. *Acceptance: centavo integers; a duplicate webhook is a no-op; a bad signature → 401. Unblocks both.*

**S18: Tulong windows, eligibility and payouts.** Window and slot management, auto-close, atomic slot claim, payouts (Cash/Goods/Service). *Acceptance: two simultaneous submits for the last slot → exactly one succeeds. Unblocks both.*

### Phase D: Digital ID (S19–S20)

**S19: Resident ID and signed QR.** Auto-issue on verification (number = resident no); issue/reissue (1/3/5 years), suspend/reinstate, derived Expired; ID templates; QR = compact JWS (Ed25519, local dev key) with minimal data; `POST /staff/id-scans/verify` + scan log. *Acceptance: an edited QR fails; suspended scans "Suspended"; reissue never lifts a suspension. The mobile "DEMO ONLY" QR stays until the LGU approves. Unblocks both.*

**S20: Government ID wallet and signature.** Wallet IDs with AES-GCM-encrypted numbers (local key) + last4; photos via S6; one per type; primary; remove deletes files; signature; staff wallet-type stats (masked, scoped). *Unblocks both.*

### Phase E: Emergency, content and communication (S21–S26)

**S21: Sakuna.** Incidents (`IR-YYYY-####`, Unverified allowed, idempotent, photo, optional lat/lng; body as in Alignment §5); staff Acknowledge/Close; hotlines (LGU-sourced only), evacuation centres (`is_sample`), advisories with barangay audience + Publish → events. *Unblocks both.*

**S22: Balita and Events.** Posts, media, categories, events; Draft → Published → Archived (Write vs Publish); public cursor feed; likes, comments (moderation), saves, views, event interests; guests read only. *Unblocks both.*

**S23: App content CMS.** Home banners, tab pop-up posters, the 3 welcome screens, app texts; Edit vs Publish; one cached `GET /app-content` bundle with ETag. *Unblocks both; supports Paul's visual-refresh phases.*

**S24: Directory and system settings.** Offices, officials, office hours, barangay halls (seeded with sources); `GET /directory`; staff CRUD; settings: barangays, read-only status labels, branding, retention policies. *Unblocks both.*

**S25: Notifications: inbox, templates, preferences, broadcasts.** Outbox → inbox items (verification, request status, flagged requirement, appeal, payment, advisory, opt-in Balita/events) with dedupe keys; preferences (Emergency always on) and quiet hours; templates; broadcasts to LGU/barangays limited to the sender's scope; delivery log, with all "push" going through the **mock channel**. *Unblocks mobile (server inbox, prefs) and admin (Broadcasts, Templates, Delivery log).*

**S26: Support and privacy requests.** Problem reports + replies/close, FAQ, privacy requests (access/export, correction, deletion per RA 10173) with a local zip export job and retention-aware deletion. *Unblocks both.*

### Phase F: Reporting and API freeze (S27–S28)

**S27: Dashboard, work queue, search and exports.** Scoped dashboard counts, "My work queue", search over residents/requests/services/posts returning only openable records (port `search.spec.ts`), CSV exports via jobs (Export action, audited). Dashboard figures stay illustrative per the 3 Oct ruling unless Paul says otherwise. *Unblocks admin.*

**S28: Hardening and API v1 freeze.** Rate limits per route class, security headers, body caps, audit-coverage test (every staff write), retention jobs, dependency audit, k6 load test against the local runner, a final OpenAPI v1 freeze with a changelog, a Postman/Bruno collection, a client integration guide for Rhowel and Gaston, and a "plug-in checklist" listing each port and what its real adapter must pass. *Acceptance: `npm run check` green; OpenAPI lint clean; contract suites ready to run against future adapters. Unblocks both (stable contract).*

### Sprint summary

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

---

## 4. Later: infrastructure phase (outside the core sprints, PENDING PAUL'S APPROVAL)

Nothing here starts until Paul approves each item. Each one is a new adapter or environment behind an existing port, so no API changes.

*8 Nov 2026:* L1 (as one jsonb table per collection; no numbered SQL migrations and no JSON-file import script yet) and the S3 adapter of L4 are implemented on `feature/postgres-adapter`; L2 exists as a staging-only Firebase candidate (email/password, no OTP, no staff MFA; `/dev/*` stays mock-only) and the FCM part of L5 as `NOTIFY=fcm`, both on `main`. None is approved for production. L3 is not started and its provider (Linode) is no longer assumed: hosting is the LGU's choice. L6 and L7 are not started.

| # | Item | What it involves | Gate |
|---|---|---|---|
| L1 | **PostgreSQL adapter** | `pg` adapter + numbered SQL migrations translated from the entities; pass the repository contract suite; JSON-file → Postgres import script | Paul approves a DB host |
| L2 | **Firebase Auth** | `FirebaseAuthProvider`; citizen email/password (+ phone OTP?); staff MFA; migrate demo identities; disable `/dev/*` | Paul approves the Firebase project |
| L3 | **Linode staging** | VM + Caddy TLS, Managed Postgres, deploy script, backups + restore drill, uptime check, CORS for Netlify admin | Paul approves spend + domain |
| L4 | **Object storage** | S3 adapter for Linode Object Storage (private buckets, presigned URLs), malware scan | With L3 |
| L5 | **Push (FCM) / SMS / email** | FCM HTTP v1 adapter for `NotificationChannel`; optional SMS aggregator; SMTP/Brevo email | Paul OKs FCM (beyond "Firebase only for Auth") and SMS cost |
| L6 | **Real payments** | PayMongo / Maya Business / Xendit adapter, live webhooks, reconciliation import | LGU merchant account + Treasurer rules |
| L7 | **Production launch** | Separate prod env and keys, security review, load test, remove demo controls from both clients, go-live runbook | Paul's go-live approval + LGU approvals (seal, QR, DPO, retention) |

---

## 5. Open questions and risks

**Still open for Paul**
1. **How will clients reach the backend before any hosting?** With no servers, integration is local only: the admin portal on `localhost`, and the mobile app on a simulator or a phone on the same Wi-Fi. Is that enough for demos, or does he want a hosted staging (L3) sooner?
2. **Default dev persistence.** I propose the JSON-file adapter for dev and memory for tests. Is that OK?
3. **Other reference formats.** `DR-/AR-/IR-YYYY-####` are kept. For payments I propose `PAY-YYYY-####` (the admin samples show `PAY-3120`). Confirm.
4. **Login methods for the future Firebase swap.** Email + password only (as the app has today), or add phone OTP later?
5. **Hotline numbers.** Show the five LGU-published numbers or keep them hidden (mobile `PENDING.md` #12)? This affects the seed data.
6. **Dashboard figures.** Keep them illustrative (3 Oct ruling) or compute real counts from the backend data?
7. **Offline submit.** Should the mobile app queue requests offline? The API supports it via `client_uuid`; the work is on the mobile side.
8. **LGU approvals** (seal and photos, signed QR replacing "DEMO ONLY", DPO, retention, fees) are only needed before real data or launch (L7). They don't block the core sprints.
9. **When to schedule the infrastructure phase** (L1–L7), and in what order.

**Risks**
- **File adapter limits:** it is single-process and not for real data. It's fine for dev, and the contract suite keeps the Postgres swap honest.
- **Mock auth is not security.** `/dev/*` routes must never be enabled outside local dev; a test fails the build if they are reachable with `NODE_ENV=production`.
- **Client drift:** statuses, access and workflow parity fixtures must be kept in sync across all three repos.
- **Scope:** 14 admin tabs + a full citizen app. Demo the 13-sprint critical path before Phase E.
- **Single engineer:** OpenAPI + README per sprint keeps the work transferable.

---

## Appendix: key evidence paths

- Mobile: `README.md`, `PENDING.md`, `CLAUDE.md`, `Milagros-Mobile-App/pubspec.yaml`, `MILAGROS_MASBATE_MOBILE_WEB_ALIGNMENT.md` (§2–§8), `lib/models/*.dart`, `lib/services/*.dart`, `lib/theme/app_status.dart`, `lib/models/request_milestones.dart`, `lib/models/access_level.dart`, `lib/screens/auth/register_screen.dart`, `lib/screens/catalog/incident_report_screen.dart`, `lib/data/service_catalog_mock.dart`, `lib/services/mock_catalog.dart`, `lib/utils/resident_id_qr.dart`, `docs/DIGITAL_ID_WALLET.md`.
- Admin: `README.md`, `PENDING.md`, `CLAUDE.md`, `package.json`, `netlify.toml`, `docs/ACCESS_MODEL.md`, `docs/ROLES.md`, `docs/RESIDENTS_AND_ID.md`, `docs/service-builder/01–07` + `service-definition.schema.json`, `src/app/core/{nav,access,roles,workflow,request-store,resident-store,service-def,persist,generated-pages,pages}.ts`, `src/app/app.routes.ts`, `src/app/pages/{sign-in,broadcasts}.ts`.
- House backend pattern: `/workspace/paaipe-backend-deploy/package.json` (Fastify 5, pg, zod, firebase-admin, SQL migrations), `/workspace/ghbe/package.json` (Express 4, pg, firebase-admin).
