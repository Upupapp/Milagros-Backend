# Mobile ↔ backend contract gaps

For Rhowel (Milagros-Mobile-App). This is a running list of where the API differs from what the app does today, kept up to date sprint by sprint.
Each entry has a status: **Open** means it needs an app change or a decision, **Server-side** means the server already handles it, and **Decided** means a lead ruled on it.
Decisions come from Aryhan's round of 4 Oct 2026.

| # | Area | What the app does | What the API does | Status / ask |
|---|---|---|---|---|
| 1 | Casing of keys (decision 4) | Sends camelCase JSON keys and form-field keys (`dateOfBirth`, `party1FullName`) | **snake_case is canonical.** For now camelCase body/query keys are accepted and renamed to snake_case when the route declares the snake key. Form-answer keys are normalized (`dateOfBirth` → `date_of_birth`). Catalogue `formSpec` field keys are served in snake_case. | Server-side for input. **Open:** move the app to snake_case, then we drop the shim. Response DTOs still use the app's camelCase request shape (`referenceNumber`, `statusHistory`); when to switch responses is an open item. |
| 2 | Service key `mcro_live_birth` (decision 4) | Uses `mcro_live_birth` | Canonical key is `dokyu_mcro_live_birth`. The alias works on input (`/catalog/mcro_live_birth`, `service_key`), and catalogue items carry `mobile_key: "mcro_live_birth"` | Server-side. **Open:** rename in the app. |
| 3 | Resubmitted status (decision 2) | After replacing flagged documents, the app's local simulation moves the request on by itself | Server stays at **Resubmitted** until staff act. The portal is the source of truth. | Decided. **Open:** the app should show Resubmitted as is and not advance it locally. |
| 4 | Push token | Field the app may call `fcm_token` | Device registration takes `push_token` (provider-neutral). Notifications go to a mock channel; no real push. | **Open:** send `push_token`. |
| 5 | `remoteUrl` on attachments/files | Expects a remote URL | `remoteUrl` is `null`. Files are fetched through the API's file routes (Sprint 6: short-lived signed URLs, local storage adapter). | **Open:** read the signed URL field; `remoteUrl` stays null until real storage. |
| 6 | Appeal copy | Says the appeal "stays on this device" | Appeals are filed on the server (`POST /citizen/requests/:id/appeal`), one per rejection, within `appeal_until` | **Open:** change the copy. Use `appeal_until` for the last day. |
| 7 | Register: password / OTP | Register form has no password field | Register supports the OTP path (mock OTP in dev); the API also takes a password. | **Open:** product to confirm password vs OTP-only. |
| 8 | `milagros://` deep links | Uses `milagros://` links | The server does not build deep links yet. Notifications carry the entity type and id; the app builds the link. | **Open:** confirm the scheme and paths, then decide whether the server should send the link. |
| 9 | Staff `/auth/me` | n/a (staff use the portal) | Returns `status: null` for staff users (residents get their verification status) | Open, low priority. |
| 10 | Social Pension fee (decision 5) | Catalogue shows `₱100.00` | **Tulong services are always free:** fee `Free`, `payment.required: false`. The server refuses a fee on any Tulong service (400 `TULONG_NO_FEE`). | Decided. **Open:** update the app catalogue. |
| 11 | Requirements: mandatory flag (decision 7) | Plain list of requirement strings | `requirements` is unchanged; new `requirements_detail: [{label, mandatory}]`. Labels with "if applicable"/"if available" are seeded as optional. | Server-side (additive). **Open:** the app may mark optional ones. |
| 12 | Claim codes (decision 1) | n/a | At Mark to Release the resident gets `claim_code` and `claim_code_expires_at` (default 30 days, `CLAIM_CODE_DAYS`). Staff can reissue; the old code stops working. Release without a code needs a staff ID check + remarks (audited). | Server-side (additive). **Open:** show the code and its expiry. |
| 13 | Appeal deadline | Computes locally | `appeal_until` (Manila date) on the request DTO | Server-side (additive). |
| 14 | Demo requests (decision 8) | Seeds six demo requests locally (`_seedDemoStatusSimulationsIfNeeded`) | The same six (SAMPLE-DOK-0014..16, SAMPLE-TUL-0004..06) are seeded server-side for Perlita when `SEED_DEMO_REQUESTS=true` | **Open:** drop the local simulation once the app reads from the API. |
| 15 | Profile completeness (decision 9) | Computes its own score | **Server profile scoring is canonical.** Perlita's birthdate stays 2001-02-04. | Decided. **Open:** read the server score. |
| 16 | Contact edits (decision 10) | Residents can't edit mobile/email in-app | OK for v1: changes go through staff/support | Decided, no change. |
| 17 | Marriage License labels | Repeated labels ("Full Name" twice) | Served as "First Party – Full Name" / "Second Party – …" so the item passes the portal publish checks. Keys are unchanged. | Server-side. |
