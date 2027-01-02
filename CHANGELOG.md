# Changelog

API contract history lives in [`docs/api-changelog.md`](docs/api-changelog.md); app-facing gaps in
[`docs/mobile-contract-gaps.md`](docs/mobile-contract-gaps.md). This file records repository-level changes.

## Unreleased: after the end-to-end test (11 Dec 2026)

- **Two households can be combined into one** (2 Jan 2027, `src/modules/residents/combine.ts`). Staff choose the head; the other
  household closes and everybody in it comes along with the id they have. What follows it: relief lists (a family on a waiting list
  is served first, whichever of the two it is; a list made from damage reports takes the family the people are in now), help asked for
  inside a center, the former head's relief page and house details in the app, and "Same person" in Duplicate accounts
  (`src/modules/duplicates/combined.ts`: the place in the combined household goes to the account that is kept). Somebody who asked to
  close the account can't be made the head; once it is closed, the household can still go into another one. The same for an
  account that was settled as a second one of somebody in the other household; while it is empty, its own household is in no list
  and no count. A former head reads the evacuation plan of the family they live with now. The app's empty income never clears what
  the barangay wrote (`PUT /citizen/household`). Tested in `test/routes/households-combine.test.ts` and
  `test/routes/duplicates-kept.test.ts`.
- **"Prefer not to say", 4Ps member since, and who lives in a house** (2 Jan 2027). Staff can save the sex a resident chose in the
  app, and tables by sex show it under "Not stated" with a line that says who is in it (`notStatedLine()` in
  `src/lib/display-words.ts`). A 4Ps beneficiary can have the year or month they joined (`four_ps_since`; `keepFourPsSince()` in
  `src/modules/residents/options.ts` clears it with the 4Ps mark). The Households files name everyone who lives there. More
  searches find a name by any of its words, also with a comma (`hasWords()`). Somebody listed in another household while their
  own is empty is one of its people and no second household (`householdsOnPaper()` in `src/modules/registry/people.ts`, read by
  the list, the counts, the files and the affected families). Tested in `test/routes/households-linked.test.ts`.
- **The emails the server sends are in the Milagros green** (Kim, 2 Jan 2027). The sign-up code, the code for a new password and the
  staff password link share one layout in `src/modules/identity/emails.ts`; the plain text versions are unchanged. Tested in
  `test/unit/identity-emails.test.ts`.
- **Email codes go out from a Gmail account, and Brevo is gone** (Kim, 2 Jan 2027). `MAIL_PROVIDER=smtp` with `SMTP_HOST`,
  `SMTP_USER`, `SMTP_PASSWORD` and `MAIL_FROM_EMAIL`; `MAIL_PROVIDER=brevo` and `BREVO_API_KEY` are removed. See
  `docs/signup-codes.md`. Tested in `test/unit/smtp-mail.test.ts`.
- **A step that needs a second person says who that is, and tells them** (tester's finding, 28 Dec 2026). A tester sent a barangay
  update and waited for a button that only somebody else has. `GET /staff/who-can/:step/:id` names who can take the step a record
  waits for, by the same rules as the step itself; `GET /staff/who-can` names who has which right on a page
  (`src/modules/next-person/`). A barangay update, a reviewed advisory and a proposed incident closure now also send a staff
  notice to whoever can approve them (`tellNext()`; Super Admins only when nobody else can). Tested in
  `test/routes/next-person.test.ts`.
- **A video on a Balita post has a picture of itself** (Kim, 28 Dec 2026). `GET /public-files/:id/poster`, made with ffmpeg when
  first asked for and kept in memory (`src/modules/appcontent/video-posters.ts`), so older posts have one too. Without ffmpeg on
  the host it answers 503 and the app shows a plain tile. Tested in `test/routes/balita-replies-media.test.ts`.
- **After approval, staff withdraw the approval instead of rejecting** (Kim, 28 Dec 2026). The status stays Rejected; `wasWithdrawn()` in
  `src/modules/requests/dto.ts` reads it from the history. Tested in `test/routes/appeals-release.test.ts`.
- **File size limits by type** (Kim, 28 Dec 2026): photos 10 MB, videos 25 MB, PDF and Word as before. `maxBytesFor()` in
  `src/modules/files/purposes.ts`; tested in `test/unit/file-limits.test.ts` and `test/routes/file-limits.test.ts`.
- **Uploads can be scanned for viruses before they are stored** (Kim, 28 Dec 2026). `FILE_SCAN=metadefender`, off by default; see
  `docs/file-scan.md`. Tested in `test/routes/file-scan.test.ts` and `test/unit/metadefender-scan.test.ts`.
- **Whoever rejected a request is told when it is appealed** (Kim, 28 Dec 2026). A staff notice of the new category `requests`
  (`noticeRejecter()` in `src/modules/requests/appeals.ts`). Tested in `test/routes/appeals-release.test.ts`.
- **An Official Receipt number is used once, by anyone** (Kim, 27 Dec 2026). Two payments of the same resident could carry the
  same number. `assertOrNumberFree()` in `src/modules/payments/rows.ts`; tested in `test/routes/payments-e2e-dec25.test.ts`.
- **A Super Admin may decide the appeal of a request they rejected** (Kim, 27 Dec 2026). Everyone else is still held to the
  rule (`ownRejection()` in `src/modules/requests/appeals.ts`). Tested in `test/routes/services-e2e-dec25.test.ts`.
- **A resident's new verification attempt is always logged on that attempt**, also when two were sent in the same instant
  (`ownRecord()` in `src/modules/audit/personal.ts`).
- **Year / Grade Level is a list of choices on Educational Assistance** (Kim, 27 Dec 2026): Grade 1 to 12 and 1st to 5th Year
  College. The app's catalogue is imported again, and a service nobody edited gets the choices at boot
  (`src/modules/catalog/service.ts`). Tested in `test/routes/e2e-1224-gaps.test.ts`.
- **No planning officers; the Civil Registrar approves moves** (Kim, 27 Dec 2026). The roles `mpdc` and `mpdc-staff` and the
  sample account `mpdc1` are gone; the planning office stays in the list of offices. Ruling `moves_to_civil_registrar`
  (`src/modules/access/role-rulings.ts`) gives Approve moves to the Civil Registrar roles and the people who hold them, and
  marks a stored planning role as removed when nobody holds it. Tested in `test/routes/planning-roles-retired.test.ts`.
- **Balita: several replies, comments by the LGU, shares, videos and documents** (Kim, 26 Dec 2026).
  `src/modules/content/service.ts`, `balita-overview.ts`, `src/modules/files/purposes.ts` and `Range` on
  `/public-files` (`src/modules/appcontent/routes.ts`). Tested in `test/routes/balita-replies-media.test.ts`; see
  `docs/api-changelog.md`.
- **Everyone has the Dashboard overview** (Kim, 26 Dec 2026). Every built-in role holds View on Dashboard › Overview, and the
  ruling `everyone_overview` (`src/modules/access/role-rulings.ts`) gives it once to every stored role and to every person
  who holds any access. The figures stay limited to each person's own access. Tested in `test/routes/everyone-overview.test.ts`.
- **Role and barangays in one save; gone roles and accounts marked in the audit log** (approved by Paul, 19 Dec 2026).
  `applyRole` (`src/modules/access/admin.ts`) takes `barangays` and writes them with the role, so the portal's Create
  staff account and Change role no longer save in two requests; `GET /staff/audit-log` adds `entity_deleted` to role and
  staff account entries (`src/modules/access/admin-routes.ts`). Tested in `test/routes/access-admin.test.ts`; see
  `docs/api-changelog.md`.
- **Roles show what giving them does; a new title drops the old role** (owner, 19 Dec 2026, Access control live test).
  `rulingOffices()` (`src/modules/access/role-rulings.ts`) fills a role's `offices` from the rulings when the role sets
  none, and `patchStaffUser` clears `role_key` when the title no longer matches the held role. Tested in
  `test/routes/portal-access-v11.test.ts`; see `docs/api-changelog.md`.
- **A role keeps which emergency contacts it gives** (owner, 18 Dec 2026: "pag magseset ng role andito na lahat").
  `contacts` on roles (`src/modules/access/admin.ts`), checked against the office and barangay lists, null when not set.
  Tested in `test/routes/portal-access-v11.test.ts`; see `docs/api-changelog.md`.
- **The MDRRMO works all of Sakuna** (owner, 15 Dec 2026, "MDRRMO should have full access of sakuna features"; merged
  17 Dec 2026). The portal's `roles.ts` and sample people are re-vendored, and ruling `mdrrmo_full_sakuna`
  (`src/modules/access/role-rulings.ts`) brings existing holders up once, at boot: the head every action, the staff every
  action but the deciding ones. It includes "staff create and send, head validates and can do everything the staff can"
  (Kim, 17 Dec 2026, ruling `mdrrmo_staff_damage_capture`, applied on staging first). Tested in
  `test/routes/mdrrmo-damage-capture.test.ts`.
- **Duplicate pairs say when the accounts no longer match as flagged.** A pair's `match` is saved once by `flagPair()`
  and the page shows it next to the accounts' current names, so a pair flagged before a resident renamed read "Match 100 ·
  Same name, date of birth and barangay" beside two different names. The stored match is still never re-scored and the
  pair is not settled (renaming must not dodge the duplicate check). `staffDto()` adds `match_now` (`matchOf()` on the
  accounts as they are now, null when no rule matches) and `details_changed` (it is not the stored match: null, or another
  rule, other fields or another score); `citizenDto()` adds `matched_now` (the fields only, like `matched`) and
  `details_changed`. `src/modules/duplicates/service.ts`; tested in `test/routes/duplicates.test.ts`.
- **Command responder lookup by plain index.** `GET /staff/command-people/{personId}` ("Find lead" / "Find team member")
  reads the person by `staff_profiles.person_id` and their office assignment by `command_office_access.person_id`. Both
  are unique keys, but on Postgres a unique key's index is on `NULLIF(data->'field', 'null')`, which the store's
  equality read (`data->'field' = …`) cannot use, so both reads were sequential scans. Both fields are now also plain
  indexes (`src/data/collections.ts`, Postgres migration 0017). The file and memory stores already looked them up by hash
  index. A test pins that the lookup reads only by id or declared key, and makes the same reads with 40 more staff.
- **Decided 11 Dec 2026 by the team on the owner's behalf** (the owner delegated the follow-ups of the end-to-end test of
  10-11 Dec 2026). The five entries below.
- **Evacuee check-in picker: name search.** The portal paged through up to 2,000 families to find one name.
  `GET /staff/evacuation-family-identities` takes `q` (2 to 100 characters; case and accents ignored), matched against
  the family name, the head's name (also as "Last, First") and every member's name. `searchFamilies()`
  (`src/modules/evacuees/identity.ts`) walks the same office-scoped pages the plain picker reads (families by the indexed
  `barangay_id`, in created order, 50 at a time), names each page with two batched indexed reads (heads by id, members
  by `family_id`), and stops at `limit` matches or after 200 families read (`NAME_SEARCH_BUDGET`). `next_cursor` resumes
  right after the last family read; a page with more matches than room is read again up to the last match returned, so
  nothing is skipped. No whole-collection scan and no new index. Only the matches are resolved as identities. Tested in
  `test/routes/evacuees-independent.test.ts`.
- **A revoked verification keeps its approval.** Revoking wrote over the approved submission's `decided_at` /
  `decided_by_*`, so the approval's date and approver were lost and the resident's history lost "approved".
  `revokeVerification()` (`src/modules/verification/service.ts`) now records `revoked_at`, `revoked_by_user_id` and
  `revoked_by_name` beside them. `decided_*` always mean the review decision (for a Revoked submission, its approval);
  `submissionDto()` reads a submission revoked before this change (no `revoked_at`) as revoked by its `decided_*`, with
  no approval on record. A Revoked row inserted for a resident verified without a submission (seed or import) has no
  `decided_*`. Side effect: the resident analytics' approval turnaround uses the approval time for submissions revoked
  from now on (it used the revocation time). Tested in `test/routes/verification.test.ts`.
- **Incident report notices** (`src/modules/notifications/case-notices.ts`, `src/modules/command/cases.ts`):
  - Under Verification (closure proposed) adds, on its own line, the "Update the resident sees" text staff typed, as a
    Processing notice already did. It was left out.
  - A report closed after a not-actionable or duplicate review gets "Your report is closed. Staff found nothing a
    response team could act on, so no team was sent. Thank you for reporting." or "Your report is closed. Staff found
    it is about an incident already reported, and it is followed up with that report. Thank you for reporting." instead
    of the stock line. The `command.phase_changed` payload carries `outcome` while such a review stands.
  - New notice `command.responders_arrived` ("Responders have arrived at the reported location.", Processing, with the
    staff's message if any) from the new event `command.responders_arrived`: when staff record the response action
    `arrived`, once per dispatch, for the resident who sent the SOS or report. When the arrival is also the first
    response it is sent in place of the Processing notice. No notice for the other response updates (en route, helping,
    update, ...). Turned on by the fourth case-notice ruling, `command_arrival_notice` (`case-notice-rulings.ts`), for
    environments where the command ruling already ran. Tested in `test/unit/case-notices.test.ts` and
    `test/routes/case-notices.test.ts`; `docs/resident-case-notices.md` updated.
- **Postgres: a lookup by a unique key can use its index.** A unique key's index is on `NULLIF(data->'f', 'null'::jsonb)`,
  and `buildWhere` wrote equality as `data->'f' = $1`, which that index cannot serve, so every read by a unique key (a
  resident account by sign-in, a family by owner, a session by token hash, ...) was a sequential scan. `buildWhere` moved
  to `src/adapters/data/postgres/where.ts`; for a field of a unique key (`keyLookupFields`: unless a plain index already
  leads with it) an equality or IN with non-null values is written over the index's own expression (`uniqueKeyExpr`,
  `ddl.ts`, which the DDL now uses too; the index text is unchanged, so no migration). Same results: NULLIF only turns a
  JSON null into SQL NULL, and a null value keeps the old form. The plain `person_id` indexes of migration 0017 stay.
  Unit test of the generated SQL: `test/unit/pg-where.test.ts`. Staging runs the file store; this is for production.
- **Auth: independent checks are read at once, never skipped or cached.** Staff saves on staging took 5-7 s. On every
  request the Firebase path read the Firebase user and then the app's mapping (two round trips to Google, one after
  the other), and the auth plugin read the session revocation and then the user. Each pair is now read at once and
  checked in the same order with the same errors (`currentPrincipal()` in `src/adapters/auth/firebase/gateway.ts`,
  `src/plugins/auth.ts`). Tested in `test/unit/firebase-auth.test.ts` (both reads in flight before either answers; the
  order of the checks and errors kept).

## Unreleased: families without the app can be registered as evacuees (owner decision, 10 Dec 2026)

- **Walk-in and imported families.** On staging, 21 of the first 25 families could not be checked in because their
  accounts have no app sign-in. The owner decided they can be, as long as they are in the household records.
  `evacuationFamily()` (`src/modules/evacuees/identity.ts`) accepts them for the staff evacuation paths (registry,
  arrival, departure, transfer, checkout, coverage, readiness basis, admission recorder, planning) with
  `owner_user_id` null and `app_sign_in` false; `canonicalFamily()` still requires a sign-in, so relief, Resident ID QR
  and the resident's own reads are unchanged. Blocked accounts, turned-off sign-ins and inconsistent households are
  still refused.

## Unreleased: more fixes from the end-to-end test (10 Dec 2026, evening)

- **Follow-up owner list.** `GET /staff/alert-followup-owners?community_id=` lists, by name, everyone a follow-up accepts
  as owner for that community (the same rule as `followupOwner()`, now shared with the per-person lookup), so the portal's
  follow-up form chooses the owner instead of asking for a person ID. Guarded like the lookup (Manage advisory followup,
  the community's office and barangay). Super Admins are found by a new index on `staff_profiles.super_admin`
  (Postgres migration 0016); the advisory office assignments are read within 2,000 rows (their offices are a list).
- **Follow-ups only where needed.** Each audience community's `unresolved_registered` is now its own figure (the residents
  with the app in its barangay whom no targeted community reaches; it was null), and publishing asks for a follow-up only
  in the communities where it, `missing_phone` or `missing_device` is above 0. Before, the advisory's total stood for every
  community, so one community with residents not reached needed a follow-up in all of them.
- **"Message text".** An advisory's empty `body` is now refused as "Message text is required", the portal's label.
- **Preparedness history.** Each row keeps the staff person's name and role at the time (`actor_name`, `actor_role`), a
  validation change reads `validate:<state>` instead of `edit::reopened:`, and the history lists newest first (keyset
  cursor).
- **Not-actionable and duplicate reports (flow 05).** A review that finds a resident's report not actionable or a
  duplicate now tells them: event `command.review_recorded`, notice `command.review_outcome` (Under Review, with what
  staff found; once per finding), turned on by a third case-notice ruling (`command_review_outcome_notice`, under the
  owner's ruling of 18 Nov 2026) for environments where the command ruling already ran. The tracking line says what the
  review found instead of "Staff review pending", the citizen report has `review_outcome`, and the Under Verification
  notice for a report closed straight from Submitted no longer says "The response is finished".
- **Responder updates say which kind** (`kind` on each tracking update: en route, arrived, helping, …), so the resident
  no longer reads a bare "Response update recorded".
- **Resource history names the incident.** `allocated:` and `released:` rows of a command resource's history carry
  `incident_id` and `incident_ref` (IR-YYYY-####), read by id for the page.

## Unreleased: fixes from the end-to-end test (10 Dec 2026)

- **Evacuee family picker.** `GET /staff/evacuation-family-identities` answered 403 ("Current resident identity is
  unavailable") for everyone, the Super Admin included, as soon as one family in scope could not be registered: an
  imported registry record with no sign-in, a blocked or turned-off account, or a household record needing correction.
  Such a family is now left out of the page and counted in `unavailable`; the single-family lookup still gives the reason.
- **Barangay preparedness validation is an independent review.** The person who recorded the assessment's current
  evidence (any field change, now stored as `recorded_by_user_id`; for older assessments read from the history) cannot
  validate it, and validating while viewing as someone else is refused: 403 `INDEPENDENT_VALIDATION_REQUIRED`, as the
  incident closure review does. Planning checks are not evidence. Publishing still needs a validated assessment.
- **Revoked verifications on resident rows.** `latest_verification_status` on the resident list, the resident detail and
  the registry rows: the status of the latest verification submission, so `Revoked` tells a revoked resident from a
  rejected one. The account status stays the canonical Rejected (the app's label), the submission reads Revoked, as before.
- **A withdrawn advisory keeps its title for residents** (`GET /citizen/alert-advisories/{id}`, the feed and the
  notification read), so the app can show "Withdrawn · <title>"; its body, source, authority and actions stay suppressed.
  Superseded advisories are unchanged (no title).
- **A repeated save or decision is not a conflict.** `PUT /citizen/household` with a stale `expected_version` is refused
  only when it would change something: the same save sent again after a lost reply answers 200 with the saved household
  (and writes nothing). `POST /staff/verification/{id}/decision` sent again with the same decision by the same person
  answers with the recorded decision (no new audit row, notice or status change); anything else is still 409 NOT_OPEN.
- **Resident list.** `GET /staff/residents` reads the page's individuals in one query instead of one write unit per row.
- **Registry list.** `GET /staff/registry/people` (and the registry exports and reports, `loadRegistry`) reads individuals,
  households, families, family members and settled duplicate pairs for the accounts in view only, instead of whole
  tables, and looks households and living-member counts up by id (no search inside the per-person loop). Same answer.
- **Dispatch options say where a busy team is** (`GET /staff/command-resources`, `GET /staff/command-resources/{id}`).
  New `allocated_to`: each incident the unit is deployed on (`unit_reserved`) or that holds one of the responders a
  dispatch would reserve (`responder_person_ids`: a team's roster, a vehicle's driver), with its `reference`
  (IR-YYYY-####). Such a unit reads `reason: allocated_to_incident` and `available_quantity: 0`, instead of "readiness
  missing or expired" (readiness cannot be checked again while it is allocated) or a free unit that dispatch then refuses.
- **Dispatch refusals name what is missing.** `CAPABILITY_SHORTFALL` lists every short capability in the message and in
  `details.shortfalls` (`capability`, `unit`, `needed`, `selected`, `missing`); `details.capability`/`unit` stay for the
  first. `RESPONDER_ALREADY_ALLOCATED` names the incident holding the responder, in the message and in `details`
  (`person_id`, `incident_id`, `reference`, `allocated_to`). Allocation is checked before readiness, so a unit whose crew
  is out reads as allocated even after its readiness has expired; a unit itself deployed is `RESOURCE_NOT_AVAILABLE`
  naming the incident (`details.reason: allocated_to_incident`, `allocated_to`).
- **Departure counts say why they are unknown.** When a center's count cannot be read for a checkout
  (`GET /staff/normal-checkout/families/{id}` and its source options), the reason now says why: no opening count has
  been approved for the center, its saved count no longer matches the recorded stays, or the refusal's own words (an
  incomplete placement index, a sample source). It used to be "Contact the coordinator…" in every case. Each count
  read also carries `centre_label`, the center's name, so the page can name the center without the source options
  (which need Manage evacuation).
- **`scripts/add-sample-responder.ts`** (staging data, run by hand with the server stopped): adds the synthetic staff
  member "Sample Responder Two (test)" (`sample-responder-2`, no permissions, cannot sign in) with MDRRMO command office
  access, so a second team can be created for them through the API. `--dry-run` writes nothing; a second run is a no-op.

## Unreleased: contact audit names who acted (owner, 8 Dec 2026)

- **Audit rows keep the actor's role.** `appendAudit` stores `actor_role` (the signed-in staff person's `role_title` at
  that moment) on every new row; residents' and system rows have none. Rows written before have no role and read null.
- **The coordination contact audit** (`GET /staff/coordination-contacts/{id}/audit`) returns `actor_name` and
  `actor_role`, so the portal's contact history reads "by MDRRMO Staff 1 · MDRRMO staff". Same access as the audit itself
  (View coordination audit, the contact in scope); the ids stay behind View coordination private.

## Unreleased: batch 4 decisions (owner, 8 Dec 2026)

- **Status tones follow the app** (`src/lib/status-labels.ts`): Submitted sky (was blue), Processing blue (was the
  processing blue), Completed brand green (was green), Cancelled slate (was the muted wash). Families are unchanged;
  `status-labels.test.ts` pins the new colours and, with the clone, reads them from `app_status.dart`.
- **Privacy requests read canonical labels** (`PRIVACY_STATUS_RESIDENT`): Submitted, Under Verification, Completed, and
  Cancelled for a declined one (not Rejected, which would imply the request appeal; privacy requests have none).
- **Mobile catalogue re-vendored** (`src/seed/mobile-catalog.json`): the form steps are in sentence case, as in the app.

## Unreleased: statuses, reference numbers and export file names (standards batch 4, owner, 6 Dec 2026)

- **One status module.** `src/lib/status-labels.ts` holds every status word the backend writes into notices, messages,
  exports and summaries: the 17 app labels (`app_status.dart`, the stored request and account values, unchanged) with the
  app's flags and its colour and tone family per label; `residentStatusLabel` ("Mark to Release" reads "Ready for pickup"
  to residents, MO-15); the incident (command) phases with the status a resident reads (`COMMAND_PHASE_STATUS`, the app's
  `commandPhaseStatus`), the word staff read (`COMMAND_PHASE_WORD`, the portal's `PHASE_LABELS`) and one tone per phase;
  the payment state words; and the resident's privacy-request words. `reference/data.ts` (the status table and `STATUS`),
  the case notices, the incident chat card, the request notices (`wiring/domain-handlers.ts`), the notification template
  seed, the overview and Sakuna exports, the dashboard card and the privacy requests read from it. No stored value, enum
  value or status label changes. The backend draws no status in colour (its PDFs and pages print words), so the tones are
  a pinned table for anything it colours later.
- **Text that changes:** the overview exports print an older closed report's phase as "Closed before this system" (was
  "Legacy closed"), and the Sakuna exports likewise (was "Closed before this system (older app or imported)"), as the
  portal does; a resident's refusal messages (cancel, replace a flagged requirement, resubmit, the released document)
  name a Mark to Release request "Ready for pickup", as the app does.
- **Reference numbers PREFIX-YYYY-####.** `src/modules/reference/sequences.ts` adds `DUP` (`DUP-{YYYY}-{####}`): a newly
  flagged duplicate pair is numbered from the per-year counter (`DUP-2026-0001`; was `DUP-0001` from a count of all
  pairs). Pairs flagged before keep their numbers and are still found by id or `ref`. The demo requests are DOK-2026-0014
  to 0017 and TUL-2026-0004 to 0006 (were DOK-0014.. and TUL-0004..), the paid one's receipt PAY-2026-0014 (was
  SAMPLE-PAY-0014), and the sample incident report IR-2026-0001 (was SAMPLE-IR-0001). A store seeded earlier is renumbered
  on the next demo boot (requests, receipt, payment row, the resident's notices about them; the incident and its command
  case), unless the new number is already taken; the counters of 2026 move past the demo numbers (`reserveReference`), so
  a request, payment or report filed later never takes one. The import templates' sample rows read IR-2024-0001/0002 (were
  SAMPLE-IR-…) and, in the Tulong past records, DV-2024-0001 and CN-2024-0002 (were SAMPLE-DV-0001 and SAMPLE-CN-0002;
  DV and CN are the LGU's voucher and control numbers, not prefixes of ours). Government numbers keep their SAMPLE marker
  (the FishR sample SAMPLE-FR-0001, RSBSA and FishR in tests).
- **Export file names** `milagros-<what>[-<barangay>]-<YYYY-MM-DD>.<ext>` (`src/lib/file-names.ts`, the Manila day from
  `format-date.ts`; the barangay only when the file covers one, chosen or the only one the viewer covers; templates
  undated). Old → new:
  - Overview exports: `milagros-<page>-overview-<from>-to-<to>.<ext>` (or `…-overview-<day>`) →
    `milagros-<page>-overview[-<barangay>]-<day>.<ext>`; the range stays in the title.
  - Balita summary: `milagros-balita-summary-<from>-to-<to>.<ext>` → `milagros-balita-summary-<day>.<ext>`.
  - SitRep: `SitRep-<n>-<disaster>-<cut-off day>.<ext>` → `milagros-sitrep-<n>-<disaster>-<cut-off day>.<ext>`.
  - Center teams: `centre-teams-<disaster>.csv` → `milagros-center-teams-<disaster>-<day>.csv`.
  - Affected people: `affected-by-sector-<disaster>.csv` / `farmers-fisherfolk-<disaster>.csv` →
    `milagros-affected-by-sector-<disaster>-<day>.csv` / `milagros-farmers-fisherfolk-<disaster>-<day>.csv`.
  - Disaster report export: `report-<id>.<json|csv>` → `milagros-disaster-report-<day>.<json|csv>`.
  - Pre-disaster profile: `Pre-DisasterProfile-<center>-<day>[-PARTIAL].xlsx` →
    `milagros-pre-disaster-profile-<center>[-partial]-<day>.xlsx`; its import template `Pre-DisasterProfile-template.xlsx`
    → `milagros-pre-disaster-profile-template.xlsx` (the other templates already read `milagros-<kind>-template.xlsx`).
  - Import rows: `<IMP-ref>-<outcome>.csv` → `milagros-import-imp-<year>-<n>-<outcome>-<day>.csv`.
  - Registry: `resident-registry-<barangay|all-barangays>-<day>.<csv|pdf>` and `households-…` →
    `milagros-resident-registry[-<barangay>]-<day>.<ext>` and `milagros-households[-<barangay>]-<day>.<ext>`;
    `population-summary_<barangay|all-barangays>_<day>.<pdf|xlsx>` and `profiling-coverage_…` →
    `milagros-population-summary[-<barangay>]-<day>.<ext>` and `milagros-profiling-coverage[-<barangay>]-<day>.<ext>`.
  - Sakuna exports: `milagros-sakuna-<dataset>-<day>.<ext>` → `milagros-sakuna-<dataset>[-<barangay>]-<day>.<ext>`, with
    `evacuation-centers` and `center-analytics` in American spelling (the path values stay `evacuation-centres` and
    `centre-analytics`).
  - Released document: `<reference>.pdf` → `milagros-<reference, lowercase>-<release day>.pdf`
    (`milagros-dok-2026-0014-2026-12-05.pdf`).
  - Staff exports (`POST /staff/exports`): `milagros-<dataset>-<day>.csv` (`problem_reports` with an underscore) →
    `milagros-<dataset>[-<barangay>]-<day>.csv` (`problem-reports`).
  - Data copy: `milagros-data-<DP-ref>.zip` → `milagros-data-copy-<day>.zip`.
  - Both the staff export and the data copy now download under that name (`GET /files/{id}/raw`); they downloaded as
    `<file id>.<ext>` before. Uploaded files (evidence, proofs, originals) still download as `<file id>.<ext>`.
- **Tests:** `test/unit/status-labels.test.ts` (the table against the app's labels and colours, also live against the
  mobile clone; resident wording; phases; no other file words them), `test/unit/file-names.test.ts`, the reference test
  (DUP, `reserveReference`), the demo seed test (renumbering from SAMPLE-DOK-/DOK-0014 and SAMPLE-PAY-0014, the counters
  past the demo numbers), and the tests that pinned old numbers and file names.

## Unreleased: Dokyu Services catalogue and Requirements & forms are one sub function, services-catalogue (owner, 7 Dec 2026)

- **One page, "Services".** The Admin Portal merges Dokyu's "Services catalogue" and "Requirements & forms" into one
  page shown as "Services" (its nav.ts drops "Requirements & forms"; its roles.ts moves the Civil Registrar's grant to
  "Services catalogue"). `SUB_DISPLAY['services-catalogue']` is "Services" (was "Services catalog"), so refusals ("No
  access to Services"), the portal search and the access catalog's `display_label` say so. The slug and the label
  "Services catalogue" stay the key in grants.
- **The retired sub function maps; it is never refused or written.** `src/modules/access/retired-subs.ts` (backend-only)
  lists it: `requirements-and-forms` (or its label "Requirements & forms") reads as `services-catalogue`, merged without
  duplicates, so whoever had either keeps the Services page. Reads: `loadPerson` (GET /staff/me, every access check),
  the role list and role detail, `canOpenSub` and `assertSub`. Writes: `normaliseGrantTree` accepts it (an older portal
  tab may still send it) and stores `services-catalogue` (PUT /staff/users/{id}/grants, role create and edit,
  apply-role); the service builder's staff step, the role rulings' merge, the reference seed's roles and the demo
  staff (seed, sample sync, sample reset) map it too. `registerSectionPermissions` drops it from the live tab list, so
  the sidebar, the access catalog and search never list it, whether or not the vendored nav.ts still does.
- **Stored data.** At boot, after the reference seed, `normaliseRetiredSubs` rewrites stored staff grants and roles that
  still name it (idempotent; one `access.retired_subs.normalise` system audit row when it changes anything; a staff grant
  row is written fresh, as the sample sync does, so an untouched sample stays untouched). `npm run seed` runs it too.
- Tests: `test/routes/retired-subs.test.ts` (read mapping, write mapping, de-duplication, /staff/me and the access
  catalog, role read and edit, the boot rewrite); `test/unit/display-words.test.ts` pins "Services".

## Unreleased: wording and spelling in text people read (standards batch 3, owner, 6 Dec 2026)

- **One display-words module.** `src/lib/display-words.ts`: `NOT_RECORDED` ("Not recorded", the one word for a missing
  value; zero stays 0), `optionLabel` (an option value in sentence case for display, "Solo Parent" → "Solo parent",
  "Person with Disability (PWD)" → "Person with disability (PWD)", acronyms and proper nouns kept, as the app shows them),
  `americanWords` (labels the exports build from keys: "open_centres" → "Open centers") and `recordNoun` / `aRecord` (a
  Dokyu record is a "request", a Tulong record an "application"). Stored values, option values, enum values, API fields,
  paths, operationIds, error `code`s and access keys are unchanged.
- **Requests and applications.** Messages and notices about one record follow its kind ("An application that is
  Approved can no longer be cancelled", "Application cancelled", "Open the application to see how to pay"); a text about
  both says "Dokyu requests and Tulong applications"; a not-found where the kind is unknown says "No request or
  application". The welcome and verified notices: "Your account is ready. Your resident number is MM-RES-…. Verify your
  identity to make Dokyu requests and Tulong applications." and "Your Resident ID is active (resident number MM-RES-…).
  Dokyu requests and Tulong applications are now open to you." The FAQ seed says "apply" and "application" for Tulong.
  The `request.cancelled` event payload now carries `kind`.
- **Resident, never citizen,** in messages, notices, OpenAPI descriptions and tags, the dev sign-in list's role
  fallback, the upload refusal ("Residents cannot upload …") and a new cancellation remark ("Cancelled by resident.").
  Kept: "senior citizen" (the sector and the Senior Citizen ID, as the app shows them), the stored history actor
  `Citizen` (the app compares it), the stored incident source `Citizen Portal`, user `kind: citizen` and `/citizen/…`
  paths.
- **Resident ID.** "Not a Resident ID QR" (scan log reason, was "Not a Milagros ID QR"); the release ID-check label
  `resident_id` reads "Resident ID ending 1234"; the overview export's "From sign-up to Resident ID" and "Resident IDs"
  parts and its scope note. The access tab key `digital-id`, its vendored label "Digital ID" and the grant item
  "Milagros Resident ID" stay the keys: staff see "Resident ID" through `TAB_DISPLAY` / `ITEM_DISPLAY`
  (`section-permissions.ts`) in refusal messages, the portal search and the access catalog (`display_label` on tabs,
  `item_labels`).
- **Resident number.** The ID card template's locked field reads "Resident number" (was "Resident ID number"); export
  columns keep "Resident no.".
- **Service names** as in the app's catalog in the demo texts ("Certificate of Live Birth (Certified Copy)", "Death
  Certificate (Certified Copy)", "Medical Assistance (AICS)", "Financial Assistance (AICS)").
- **Not recorded** for a missing value: the released-document PDF's "Released to" and "Receipt" (a free document's
  receipt reads "No fee"), the SitRep's unstated figures (was "Not stated"), and the duplicate-pair fields (date of birth,
  address, mobile, ID shown; was blank or "None yet").
- **Date of birth** as the label: registry export column, the resident field names in validation messages, the
  duplicate-pair field, the ID card template field, and the residents and Tulong past-records import columns (old files
  with a "Birthdate" column still match); "date of birth" in sentences.
- **American spelling** in what people read: center, program, catalog, acknowledgment, labeled, normalized, authorized,
  recognized, in messages, notices, export titles, headers and notes, summaries and OpenAPI descriptions. Access
  keys that carry the old spelling (the "Evacuation centres" and "Services catalogue" pages, the Sakuna "Centre …" pages
  and actions, "Manage relief catalogue") stay the keys; staff see the American spelling through `SUB_DISPLAY` and
  `ACTION_LABELS`.
- **Sentence case** for option values the backend prints: the registry export's civil status and household columns,
  the overview export's sector classes, the registry sector labels ("Senior citizens (60+)", "Solo parents", …).
- **Kept as is, on purpose:** status labels ("Cancelled" and the rest, batch 4) and therefore "cancelled" in sentences;
  the sample center names "Sample Centre: <barangay>" (the demo seed finds them by name); export file names (a later
  batch); the vendored client copies (`access/portal/*`, `seed/mobile-catalog.json`); import header aliases; the triage
  severity and validation enum value "Unknown"; blank CSV/XLSX cells (left empty so a spreadsheet filters and sums them).
- **Tests:** `test/unit/display-words.test.ts` (no error message says "citizen" or uses British spelling; the helpers;
  the display names of access keys); the tests that pinned old texts assert the new ones.

## Unreleased: a household's applications for the household page (owner, 7 Dec 2026)

- **`GET /staff/households/{id}/applications`** (`getHouseholdApplications`, `residents/household-routes.ts`) feeds the
  redesigned household page's Applications donut and 12-month timeline: the Dokyu requests and Tulong applications of
  the household's people with an account (the head, and members linked to a resident account in the viewer's
  barangays), as `GET /staff/residents/{id}/requests` attributes them to each person (filed by them, or a past imported
  record linked to them; unlinked possible matches are not counted). It sits beside `GET /staff/households/{id}` and
  takes the same guard (Households sub function), the same `id` forms and the same barangay scope; each kind follows the
  per-resident rule (Dokyu needs the Dokyu tab, Tulong the Tulong tab; a kind the viewer cannot open is left out, its
  count is null and it is named in `withheld`). The window is the last `months` calendar months in Manila time
  (default 12, 1 to 36). The reply has the items (with the member each belongs to), counts by stored status per kind,
  `released_centavos` for the Tulong items counted (null when Tulong is withheld), `accounts`, `from` and `as_of`. It
  reads by indexed IN queries (family members by household, accounts by id, requests by applicant account, payouts by
  request) and is audited as a staff read (`household.applications_read`).
- **Tests:** `test/routes/household-applications.test.ts` (the window, order, counts and amount; an imported record
  linked to a member; an unlinked one left out; a kind withheld; a member outside the viewer's barangays left out; no
  kinds at all; 403 out of scope and without Households, 404, 401, 400 and the audit row).

## Unreleased: sectors filter on the Residents overview (owner, 7 Dec 2026)

- **`GET /staff/resident-analytics?sector=`** takes one of the registry's sector keys (`senior`, `pwd`, `solo_parent`,
  `voter`, `four_ps`, `farmer`, `fisherfolk`; `registry/people.ts` `SECTORS`). Every figure then counts only residents in
  that sector: registered residents and their weekly series, verification and its card series, the funnel, Digital IDs,
  how people were registered (accounts and staff-entered members), age × sex, and households, which become the
  households with at least one member (the head included) in the sector. Who is in a sector is the registry's own rule
  (`sectorsOf`, now exported: the record's flags, and senior also by age 60+ today), for living people who have not
  moved out, as the registry lists them. The sector's records are read once, inside the block gates, and pushed into
  every query as an IN filter beside the barangays; past `ANALYTICS_LIMIT` a block reads `ANALYTICS_LOCAL_LIMIT`, never
  a partial count. Scope and the barangay filter are unchanged. The reply echoes `sector` (and `filters.sector`), and
  the summary names the people ("2 persons with disability are registered in Barangay Tawad.").
- **The Residents export** (`GET /staff/overview-exports/residents`) takes the same `sector` (QA2-02: the page's
  filters) and names it in the title.
- **Verification queue:** each `VerificationQueueRow` (`GET /staff/verification-queue` items, `submission` of
  `GET /staff/verification/{id}` and of the decision reply) has `sectors`, the resident's sector keys by the same rule,
  so staff can check them against the ID and papers.
- **Where the overview links:** `GET /staff/verification-queue?sector=` lists only residents in the sector, and
  `GET /staff/households?sector=` only households with at least one member in it, so a filtered overview never opens an
  unfiltered list. The rule lives once in `registry/people.ts` (`isInSector`, `sectorMembers`), used by all three.
- **Households export:** `GET /staff/registry/exports/households?sector=` now keeps only households with at least one
  living member (the head included) in the sector, as the households list does (before, the sector only reached the
  title line).
- **Tests:** `test/routes/resident-analytics-sector.test.ts` (every figure narrowed, households with a member in the
  sector, senior by age, deceased people left out, the scope and barangay filter kept, 400 for an unknown key, the
  export, `sectors` on the queue item and the review, the queue and households lists matching the overview).

## Unreleased: people's names, barangays and offices in text people read (standards batch 2, owner, 6 Dec 2026)

- **One name module.** `src/lib/format-name.ts`: `displayName` "Juan P. Dela Cruz Jr." (middle initial), `fullName`
  "Juan Pedro Dela Cruz Jr." (a person's own record, a detail view's Name, printed documents), `sortedName` "Dela Cruz,
  Juan Pedro Jr." (sorted lists, an export with one Name column) and `upperName` (certificates). Missing parts are
  skipped, the stored case is kept, and a name that is one string ("Sample Resident 04", staff role names) is shown as
  it is. It replaces `fullName` in `identity/service.ts`, the import `displayName` (now `partsFullName`, the stored full
  name of a row) and the hand-joined names in alerts, relief, command, damage, evacuees, disasters, registry, the Sakuna
  incident support list, the register endpoint's auth display name and the demo seed.
- **Names that change:** the advisory community member `display_name` and the reporter stored on a new incident report
  were "First Last" and are now "First M. Last Suffix"; relief family labels ("… family") likewise; the Affected people
  list names a family head in full, like its members. The `POST /staff/exports` residents CSV `name` and the registry
  households export's Head column read "Last, First Middle Suffix" (the people export already did). JSON fields that
  already carried a full name (`full_name`, `applicant_name`, `holder_name`, …) are unchanged.
- **Barangays:** "Barangay Tawad" in sentences: the registry report summaries (were "Brgy. Tawad"), the overview
  summaries (" in Tawad" → " in Barangay Tawad"), the transfer notice, the Barangay updates 404s and the import row
  messages ("Barangay Tawad is outside your barangays."). Halls: the hall directory seed names "Barangay Tawad Hall" (was
  "… hall"), the sample centre "Barangay San Antonio Hall" (was "San Antonio Barangay Hall"), and the certificate of a
  barangay-handled document says it was issued at "Barangay Tawad Hall". "Brgy. X" stays in the list PDFs' one-line
  filter subtitle; staff role names ("Brgy. Tawad Staff 1") and the input parsers are unchanged.
- **Offices** (the portal's `roles.ts` spellings): the directory seed names offices in full ("Office of the Mayor",
  "Municipal Civil Registrar's Office", "Municipal Social Welfare and Development Office", "Municipal Disaster Risk
  Reduction Management Office", "Municipal Treasurer's Office"; the acronym moves to the subtitle) with the roles.ts head
  titles; the cashier 403 messages say "Municipal Treasurer's Office"; the Barangay updates 403 names "the Municipal Civil
  Registrar's Office" and "the Municipal Planning & Development Coordinator's Office"; the older-app incident
  acknowledgement body names the MDRRMO in full; the MDRRMO hotline's organisation and a demo request's actor ("Office of
  the Mayor Staff") follow roles.ts.
- **Suffix:** `PATCH /staff/residents/{id}` accepts an optional `suffix` (part of the locked name: the stored value is a
  no-op, another is 409 `NAME_LOCKED`), and the Tulong past-records import has an optional Suffix column. Register,
  `PATCH /citizen/profile`, `POST /staff/residents` and the citizen registry and evacuee imports already took it.
- **Kept as is, on purpose:** the incident report phase lines (a copy of the app's `commandPhaseStep`, owner wording, so
  "The MDRRMO has checked your report…" stays until the app changes it); the import templates' column order (Last,
  First, Middle, Suffix, as the paper forms they come from); the evacuee profiling workbook (the DSWD form's own cells);
  staff error messages that name the MDRRMO office by its acronym; vendored client files.
- **Tests:** `test/unit/format-name.test.ts`; `test/routes/residents.test.ts` (staff `suffix`); the tests that pinned the
  old texts (overview summaries, the sample centre names, the Tulong template columns) assert the new ones.

## Unreleased: dates, times and money in text people read (standards batch 1, owner, 6 Dec 2026)

- **One date module and one money module.** `src/lib/format-date.ts` (`formatDate` "24 Nov 2026", `formatDateTime`
  "24 Nov 2026, 3:42 PM", `formatLongDate` / `formatLongDateTime` "24 November 2026" for printed documents,
  `formatClock` "8:00 AM", `formatDateRange` "14–15 Oct 2026", `cellDate` / `cellDateTime` "2026-11-24 15:42" for
  CSV/XLSX), always Asia/Manila, and `src/lib/format-money.ts` (`formatPeso` / `formatPesoAmount` "₱1,234.00",
  `pesoCell` "1234.00" for a CSV number column, `formatCount` "12,345"), integer arithmetic with no locale data. The
  hand-rolled month tables, `toLocaleString('en-PH')` amounts and `.slice(0, 10)` dates in notices, messages, exports,
  reports and the certificate now go through them (see `docs/api-changelog.md` for every text that changed).
- **Fixes on the way:** a few sentences used the UTC day (chat closed, retention, duplicate labels) and now use the
  Manila day; the registry report and certificate no longer print month-first dates; the `POST /staff/exports` CSV no
  longer mixes UTC ISO times with the Manila "2026-11-20 18:00" of the SitRep CSV.
- **Kept as is, on purpose:** JSON fields (ISO timestamps, centavos); the executive disaster report export (a machine
  manifest with `display_timezone`); the Sakuna import's disaster choice "Name (2026-11-20)", which is the value a
  file's Disaster column must match; event labels and fees staff typed; the zone label on the SitRep ("Manila time",
  an official cut-off instant), on export headers ("Exported … (Manila)", "Generated … (Asia/Manila)") and on the privacy
  data copy (a legal record).
- **Tests:** `test/unit/format-date-money.test.ts` (Manila, day first, 12-hour, long form, CSV form, ₱ with commas and
  two decimals); `test/routes/reports.test.ts` checks a CSV time cell; the route tests that asserted the old texts
  assert the new ones. The two tests that make an MP4 with ffmpeg (`test/routes/command.test.ts`,
  `test/unit/command-video.test.ts`) give it `CHILD_TIMEOUT_MS` instead of 15 s, which ran out on a busy machine.

## Unreleased: "Ready for pickup" in the resident's Mark to Release notice (MO-15, Kim, 3 Dec 2026)

- **Resident notice wording** (`src/wiring/domain-handlers.ts`, kind `request.ready`): the notification, push and inbox
  item sent when a request reaches Mark to Release now reads "Ready for pickup" / "… is ready for pickup. Show claim
  code XXXX when you claim it." (was "Ready for release" / "… is ready. Show claim code XXXX when you pick it up."), as
  the app now shows the step. The stored status `Mark to Release`, the notification kind, the portal's template name
  and every staff text are unchanged. There is no Filipino variant of this notice on the server.
- **Tests:** `test/routes/appeals-release.test.ts` asserts the new title and body.

## Unreleased: look up my own command by client_uuid (BE-01, UI/UX review 3 Dec 2026)

- **`GET /staff/command-commands/:client_uuid`** (`src/modules/command/routes.ts`): the portal can now learn whether
  a Sakuna command & response command whose reply it never got was saved, instead of keeping "Other actions are
  paused" for good (FE-02 calls it). It reads `command_commands` by its existing unique key `(actor_user_id,
  client_uuid)` with `actor_user_id` = the signed-in staff person, so nobody can read another person's commands; an
  unknown, refused or other person's `client_uuid` answers `200 { found: false }` (never 404). Any signed-in staff
  person, no new permission. Read-only, no audit row (it returns ids and a time, no personal data; the command was
  audited when made), and no new collection, index or migration.
- **Tests:** `test/routes/command.test.ts` (a refused closure review is not found; the reviewer's saved review is
  found with its incident; another person's, a resident's and an unknown `client_uuid` are not found; a resource
  command has no incident; 401, 403 `STAFF_ONLY` and 400).

## Unreleased: occupancy for LGU-wide staff and the Relief distribution report (owner, 1 Dec 2026)

- **Evacuation centre occupancy for LGU-wide authority** (`src/modules/sakuna-insights/analytics.ts`
  `managedCentres`): a Super Admin, or staff holding Centre readiness "View readiness private" with a whole-LGU Sakuna
  scope (the MDRRMO Head), now reads every managed centre in the barangay filter without a per-centre readiness
  assignment (`managed.data.basis: 'lgu_wide'`). Each centre is still read through the readiness view, so its scope
  checks and exclusion reasons apply as before. A narrower scope keeps reading only its assigned centres
  (`basis: 'assigned'`) and, with none, the block stays denied `READINESS_CENTRE_UNASSIGNED`. The Sakuna centre export
  uses the same rule. No write and no audit change.
- **Relief distribution report** (`src/modules/sakuna-insights/relief-distribution.ts`): new
  `GET /staff/sakuna-analytics/relief-distribution` (relief releases in a period by barangay and by item, totals and
  the newest 25 releases, under the gate and scope of the overview's relief block) and the `relief-distribution`
  dataset of `GET /staff/sakuna-exports/{dataset}` (.xlsx/.pdf, audited; also needs Export reports on Reports &
  executive). No new collection, index or migration: the reads are the relief block's own.
- **Tests:** `test/routes/sakuna-analytics.test.ts` (LGU-wide occupancy without an assignment, the barangay filter, a
  barangay-scoped person still denied) and `test/routes/sakuna-relief-distribution.test.ts`.

## Unreleased: Sakuna dashboard additions (owner, 30 Nov 2026)

- **Additive fields on the Sakuna analytics endpoints** (`src/modules/sakuna-insights/analytics.ts`, `summary.ts`,
  schemas in `analytics-routes.ts`), each read under the gate and scope of the block it comes with, and with that
  endpoint's filters. No new collection, index or migration: every new read uses an existing key or index.
- `GET /staff/sakuna-analytics/incidents`: `active` (the active command cases for the map: `total`, `with_location`
  and at most 200 `items`, newest update first, each with its reported `lat`/`lng`). It is the set `active_now`
  counts, read in the same query; null when the `command` block is not readable. Older-app reports are not listed
  (no command phase). The existing `event_id` filter applies.
- `GET /staff/sakuna-analytics/advisories`: `in_effect_items` (the S04 advisories `in_effect_now` counts, newest
  publication first, at most 20, with an area label). `event_id` is accepted but not applied, because advisories
  carry no disaster link; `not_available` then says so.
- `GET /staff/sakuna-analytics/evacuation-centres`: `open_centres`, `families_sheltered`, `support_needs` (needs from
  the household vulnerability records of the families checked in now: infant, senior, PWD, medical, mobility and
  assisted evacuation; pregnancy and nursing are not recorded) and `support_needs_reason`. Under the roster's scope;
  the needs only with Evacuee monitoring "View evacuee needs".
- `GET /staff/sakuna-analytics/summary`: `relief.data.relief_by_barangay` and `relief.data.relief_by_item` (exact
  decimal sums), and `event_id` for the relief block (a release's disaster is its relief cycle's event, through the
  release command, the intake and its mapping). Only barangays in the caller's Sakuna scope are named.
- **Overview export** (`src/modules/overview/exports.ts`, `GET /staff/overview-exports/sakuna`): three new parts
  (Active incidents now, Families sheltered and their needs, Advisories in effect now (S04)) under the export gate of
  the block each comes with, and the relief lists in the Relief releases part. Map coordinates are not written to the
  file. The overview's `event_id` now also reaches the summary (relief) and the advisories (their "not linked" note).
- **Tests:** `test/routes/sakuna-dashboard-additions.test.ts` (fields, order and the 200/20 caps, event_id on
  incidents, advisories and relief, barangay scope for map points, needs and releases, needs counting with families in
  several needs and without a record, relief sums by barangay and item, the export parts and their gate).

## Unreleased: Tulong people served by age (owner, 30 Nov 2026)

- **`classes` in the Tulong overview** (`src/modules/overview/service-analytics.ts` `classFigures`) also counts the
  approved applicants by age: `by_age` (`0-17`, `18-59`, `60+`, `not_recorded`), each person once, by age today (Manila
  day) from the profile birthdate (`registry/people.ts` `ageOn`; no profile, no birthdate or a future one is
  `not_recorded`), under the same range, barangay and programme filters as `approved_applicants`.
- **Small numbers (owner, 30 Nov 2026):** on the whole selection, not per barangay. With 1 to 4 approved applicants every
  band is hidden (`count` null, `display` "hidden", `by_age_hidden_table` true, `by_age_sentence` "Too few residents in
  this selection to show safely"); otherwise a band of 1 to 4 is `count` null, `suppressed` `under_5`, `display` "<5"
  (the shared cell's wording in `suppress.ts`), and 0 or 5 and more show exactly. The class figures are unchanged.
- **Export** (`overview/exports.ts`): the "Approved applicants by class" block writes "By age · <band>" rows with the
  shown values ("<5" for a small band), or one "By age" row with the sentence when the bands are hidden.
- **Tests:** `test/routes/dashboards-tulong-ages.test.ts` (17/18, 59/60, birthday today, leap days, no birthdate or
  profile, one person approved twice, range/barangay/programme filters, under 5 people hidden, a band of 3 as "<5", a
  true 0, the export).

## Unreleased: staff notices (owner, 27 Nov 2026)

- **New module `src/modules/staff-notices/`** with a new collection `staff_notices` (`C.staffNotices`; unique per
  recipient and event key; Postgres migration `0015_staff_notices.sql`). Routes: `GET /staff/notices`, `POST
  /staff/notices/{id}/read`, `POST /staff/notices/read-all`, `POST /staff/notices/announce` (Super Admin). Other modules
  write notices through `notifyStaff(tx, userIds, notice)` (and `noticeAccessChanged` / `noticeOfficeAccess`) inside the
  unit of work of the event, never through the routes; a notice's key makes every write idempotent.
- **Producers wired:** `POST /staff/imports/{id}/finish` and `/undo` (`imports/routes.ts`); the `export.csv` job
  (`reports/service.ts runExport`); broadcast completion (`notifications/service.ts`: the send job, the last chunk and
  a chunk that failed for good); advisory delivery outcomes (`alerts/delivery.ts`, once a send's attempts are all
  settled, including interrupted ones recovered as unknown); access changes made by someone else (`access/admin.ts`
  grants, apply role, role title, sample reset; the command, damage, advisory, report, evacuation, relief, contact
  directory and relief intake assignment writes); disaster records started (`disasters/access.ts
  noticeDisasterStarted`, called from `POST /staff/disasters` and `POST /staff/damage-events`).
- **Not wired, because the event does not exist in the backend:** scheduled SitRep generation (SitReps are filed by
  staff; the schedule only says when one is due) and scheduled advisories (an S04 advisory is sent when staff send it).
  The privacy-request data copy is built in the background but its requester is a resident, so it writes no staff notice.
- **Retention:** the daily sweep removes staff notices older than 90 days (`STAFF_NOTICE_KEEP_DAYS`), in batches,
  recorded as `staff_notices_removed` in the `retention_sweep` setting.
- `canReadDisasters` moved from `disasters/routes.ts` to `disasters/access.ts` (the damage module uses it now).
- **Tests:** `test/routes/staff-notices.test.ts` (own notices only, filters, counts, paging, read and read-all,
  announce 403/400/once, every producer to the right person and not the actor, idempotency of a retried job,
  retention); `test/routes/audit-coverage.test.ts` cases for the three writes.

## Unreleased: citizen password rule (owner, 26 Nov 2026)

- **A password a citizen sets** must have at least 8 characters (at most 128) with at least 1 uppercase letter, 1
  lowercase letter, 1 number and 1 special character (anything that is not a letter or a number; a space does not
  count). The rule lives in one place, `src/lib/password-policy.ts` (`NewPassword`, `passwordProblem`, `PASSWORD_RULE`
  for the OpenAPI wording), and the only route that sets a citizen's password uses it: `POST /citizen/register`, for
  mock password registration and Firebase Email/Password onboarding alike. A failing password is `400
  VALIDATION_FAILED` at `/password` with a message naming what is missing. Characters are counted as code points, and
  letters and numbers from any alphabet count; white space, combining marks and invisible characters are not special.
- **Unchanged:** sign-in (`/auth/sign-in`, `/dev/auth/sign-in`), the other dev routes and the staff mock-auth user
  creation (`POST /staff/users`) do not check the rule, so accounts made before it and the demo accounts (`demo`)
  still sign in. OpenAPI refrozen (the field's description, `minLength` 8 and example).
- **Tests:** `test/unit/password-policy.test.ts` and `test/routes/register.test.ts` (each rule failing alone, a space,
  other alphabets, a good password, the 128 bound, and sign-in with a pre-rule password). Tests that registered with
  passwords now too weak use `Sample-Pass1` (`Sample-Pass2`, `Correct-Horse1`, `Synthetic-Pass1`), including the
  Firebase emulator suites.

## Unreleased: Dokyu and Tulong references read DOK and TUL (owner, 24 Nov 2026)

- **New references.** A new Dokyu request is `DOK-YYYY-####` and a new Tulong request `TUL-YYYY-####` (they were
  `DR-YYYY-####` and `AR-YYYY-####`). Only the printed prefix changed (`DEFAULT_REFERENCE_FORMATS` in
  `src/modules/reference/sequences.ts`): the counter keys stay `DR` and `AR`, so the year's numbers carry on (a store
  that issued `DR-2026-0012` issues `DOK-2026-0013` next), and `REF_FORMAT_DR` / `REF_FORMAT_AR` still override them.
  Requests filed earlier keep their DR-/AR- numbers and are still found by them: nothing reads the prefix (a request is
  looked up by its whole `reference_no`, its kind is the row's `kind`). The `reference_formats` system setting says
  `DOK-YYYY-####` and `TUL-YYYY-####`.
- **Demo seed.** The demo requests are `DOK-0014`..`DOK-0017` and `TUL-0004`..`TUL-0006` (they were `SAMPLE-DOK-` and
  `SAMPLE-TUL-`), with the same ids (`client_uuid`), and the sample chats follow them. A store seeded before reads them
  under the old numbers; the next demo boot renumbers each one (`renumberSeeded`, `src/seed/demo-requests.ts`) with the
  receipt's request number, its payment's `request_ref` and the resident's notices about it, instead of filing it a
  second time (which the (applicant, client_uuid) key would refuse). Payment references (`SAMPLE-PAY-0014`) and the
  sample incident (`SAMPLE-IR-0001`) are unchanged. Tests: `test/routes/demo-seed-be09.test.ts` (a store seeded with
  the old numbers), `test/routes/requests.test.ts` (an older DR-/AR- request is still found and cancelled by its number).

## Unreleased: import QA fixes (owner-approved, 24 Nov 2026)

- **Centre profiles bulk upload** gets a batch route (`POST /staff/centre-imports/{id}/rows`, 50 rows a request), so a
  200-row file is no longer stopped by the 120-writes-a-minute limit. Each row stays its own unit with its own audit
  row; the audit invariant accepts a batch that declares how many units it audited (`req.auditUnits`). Preview
  messages use plain words and the template's column names; `#` lines are notes (the template's instructions).
- **Evacuee lists**: families are all-or-nothing, and a corrected file joins a family an earlier import partly saved.
- **Imports** keep the file's row count (`total_rows`) and what undo removed (`undo_removed`). Details in
  `docs/api-changelog.md`.

## Unreleased: faster, steadier tests; Prettier; unused code removed (wave 2, items 17 and 18, owner, 23 Nov 2026)

- **Faster tests.** Under `NODE_ENV=test` the mock auth provider hashes passwords at scrypt cost 2^10 instead of 2^14.
  Each demo boot hashed 25 demo passwords one after the other (about 2 s of every one of the suite's 300-odd demo
  apps) and every sign-in verified at that cost; a demo boot now takes about 0.4 s. A hash records its cost
  (`scrypt:<N>$...`); an untagged hash is the default cost, so existing dev stores still sign in, and dev and staging
  keep the default. api-freeze and audit-coverage build the OpenAPI document once; the checkout store-fault test copies
  one healthy file store instead of building three. `npm test` runs one file per core, 2 to 4 (`TEST_CONCURRENCY`
  overrides). On a busy 4-core machine the suite went from 40 min (2 workers) to about 10 min (4 workers).
- **Steadier tests on a busy machine.** No assertion depends on wall-clock speed: the storage-outage case counts reads
  instead of timing them, the job-queue cases wait for the handler instead of sleeping, the graceful-shutdown server
  binds port 0 and the test waits for the request in its log, the DR sequence test and the reservation-expiry audit
  case move the app's clock instead of the real one. Child processes that load the app share one 180 s limit
  (`test/timeouts.ts`), only there to stop a hung child. The suite also passes with ids issued in ascending and in
  descending order, so no test leans on how rows with equal timestamps happen to sort.
- **Prettier** (`.prettierrc.json`: print width 140, single quotes) formats the TypeScript and JavaScript; run
  `npm run format`. `prettier --check` is part of `npm run check`. The whole-repo formatting commit is listed in
  `.git-blame-ignore-revs`. Markdown, JSON, YAML, SQL and the three vendored Admin Portal files are left as they are.
- **Unused code.** knip is clean: `src/recovery/build-recovery.ts` is gone, 255 exports only their own file used are no
  longer exported (seven of them were unused and are removed), and twelve schemas read through a namespace import
  carry `@public` with that reason.

## Unreleased: the same centre team again changes nothing on Postgres too (23 Nov 2026)

`PUT /staff/disasters/{id}/teams/{centreId}` compared the stored and the sent members as JSON text. Postgres keeps them
as jsonb, which reorders each member's keys, so the same team again always saved a new version and a history row there
(`test:pg-routes`, `centre-teams.test.ts`). Now `sameTeam` (`disasters/teams.ts`) compares kind, person and role field
by field, leader first, members in their order. Tests: `test/unit/centre-teams-same.test.ts`; `centre-teams.test.ts`
passes on Postgres (it failed before) and in memory.

## Unreleased: evacuee list import skips the form's blank lines (imports QA, 23 Nov 2026)

The LGU Pre-Disaster Profile has numbered rows below the last family, with formulas (Age, the sex and age columns) and a
"Please choose" dropdown. Saved by a program that keeps formulas without their results (the QA file
`evacuees-valid.xlsx`, rows 13 to 36), `xlsx-read.ts` read each empty result as 0, so those rows were not blank and
each failed with "Last name is missing. First name is missing.". An empty cached result now reads empty. And for the
`evacuees` kind (`numberedForm`) a line of nothing but fillers, row numbers and formula results (`isBlankFormLine` in
`fields.ts`) is a blank line: parse leaves it out and counts it (`blank_lines`), check counts it (`summary.blank`), and
rows saves it as skipped. A line with a name or any other real value is a record and still fails without a name; other
kinds keep a 0 as a value. Tests: `test/unit/xlsx-read.test.ts`, `test/routes/imports-sakuna.test.ts` (a form saved
without formula results, with numbering in Family #).

## Unreleased: reads that never wait for writes (round 2, item 7, owner, 23 Nov 2026)

On Postgres every unit of work took the schema's exclusive write lock, including the ~130 GET handlers wrapped in
`store.run`, so reads queued behind writes and a long write unit (the nightly duplicate scan, an import) held up every
page; a typhoon surge was the bad case. New in the data port: `store.read(fn)`, a read-only unit of work. On Postgres it
is a `READ ONLY`, `REPEATABLE READ` transaction with no advisory lock: one consistent snapshot, never waiting for a
writer and never making one wait. Any write inside it throws `ReadOnlyUnitError` (Postgres would refuse it too); inside
a write unit it joins that unit. The memory and file adapters implement it under their existing mutex (same behaviour,
same tests), and so do the two store wrappers (`unit-objects.ts`, `vulnerability-store.ts`). Writes are unchanged:
still serialised by the lock, still all-or-nothing. 103 pure-read GET handlers moved to `store.read`; the 27 that write
(a read audit row, or a record created on first view) stay in `store.run`. Postgres `project()` now returns only the
asked fields from the database instead of whole rows. The nightly duplicate scan reads in one read unit and flags pairs
in write units of 50 (`SCAN_BATCH`), each pair checked again on the accounts as they are then (same pairs, same
gapless references); stuck advisory deliveries are recovered 500 per unit until none is left. Not split, on purpose:
an import's `finish`/`undo` and a SitRep (each must be all-or-nothing); the SitRep's family reads are batched instead.
Tests: repository contract (all adapters) for read units and projection; `postgres-store.test.ts` (read units finish
while a write unit holds the lock, a writer commits while a read unit is open, writes refused in a read unit);
`hot-paths.test.ts` (the batched scan finds exactly the all-pairs result, one read unit and ceil(pairs/7) write units,
gapless references). Docs: `docs/postgres.md` ("Read units").

## Unreleased: no list or figure stops at 500 rows without saying so (round 2, item 8, owner, 23 Nov 2026)

One shared bound (`src/lib/row-limits.ts`): a list, figure or check that must see every record either sees them all or
refuses with `409 TOO_MANY_RECORDS` (`details: {max, what}`). It replaces fourteen module codes
(`ADVISORY_DELIVERY_`, `ADVISORY_SEND_`, `ALERT_AUDIENCE_`, `ALERT_HISTORY_`, `ARRIVAL_`, `CENTRE_`, `CHECKOUT_`,
`CONFIG_`, `COVERAGE_`, `DIRECTORY_`, `EVAC_`, `INTAKE_`, `PLANNING_`, `RULE_LOCAL_LIMIT`, at 409 or 503). The six
codes the Admin Portal reads keep their code and status, thrown through the same helper (`ANALYTICS_`, `REGISTER_`,
`READINESS_`, `OVERVIEW_STOCK_`, `RELIEF_LOCAL_LIMIT`; `COMMAND_ACTIVE_LOCAL_LIMIT` stays a valid reason). Reads that
used to cut silently now page or count in full: `GET /staff/disasters` (every disaster, optional `limit`/`cursor`,
figures counted only for the page), `GET /staff/disasters/{id}/teams` (every centre and every staff account, optional
paging; history and the personnel CSV too), a new SitRep (every centre; every named family, read 500 ids a query; every
evacuee record), the disaster figures (incidents by barangay and phase, relief cycles and evacuee families are grouped
counts in the database), `GET /staff/command-overview` (active incidents and affected barangays as one grouped count:
no 5,000 bound any more), the report context (every role and disaster, not the latest 100), advisory recipients, the
evacuee profiling centre list, the Sakuna export's centre profiles, office matching, and the stuck-delivery recovery.
Analytics that rank or measure (medians, weekly trends, age bands) still read rows and still refuse past 5,000 with
`ANALYTICS_LOCAL_LIMIT`, now reading only the fields they use. Tests: `test/routes/row-limits.test.ts` (530 disasters,
520 centres, 600 incidents, 620 named families, 700 evacuee records, 1,100 stuck deliveries; paging is the same list in
the same order) and `command-overview.test.ts` (5,001 active cases counted). OpenAPI additive (`docs/api-changelog.md`).
README, AGENTS.md and the plan no longer say Postgres, S3 and Semaphore SMS are off `main`.

## Unreleased: personal-data audit trail (owner-approved round 2, item 16, 23 Nov 2026)

Under the Data Privacy Act (RA 10173) the audit trail had three gaps: staff reads of personal data were audited only
for vulnerability, preparedness and coordination; residents' own changes were not audited at all (`audit.ts` covered
staff writes only); and audit snapshots kept personal values in `before`/`after`. Now `src/modules/audit/policy.ts`
lists the staff reads of personal data (`AUDITED_READS`, 65 routes: residents, households, verification, duplicates,
Resident IDs and ID scans, requests and chats, payments, incidents, evacuee and evacuation family records, relief
intakes, privacy requests, problem reports, and more) and the residents' own writes (`AUDITED_WRITES`, 39 routes:
profile, mobile, household and members, verification, uploads with a personal purpose, requests created and withdrawn,
privacy requests, incident reports, account deletion, and more), and `personal.ts` writes one audit row for each
successful one: who, which record, when, the route, a list's filter (free text withheld) or the field names sent;
never content. A staff signed URL for a resident's file is `file.url_issue` (`files/routes.ts`). The row is one insert
before the response leaves; if it fails the request fails, so nothing is disclosed unaudited. A resident is recorded by
user id with actor name "Resident". `appendAudit` now withholds personal values in new rows' `before`/`after` (field
names, ids, statuses and versions stay); existing rows and the erasure policy are unchanged, with the open question for
the DPO in `docs/security.md`. `audit-coverage.test.ts` now fails if a staff GET that returns personal fields, or a
non-staff write, is neither audited nor listed with a reason. Tests: `test/routes/personal-data-audit.test.ts`.

## Unreleased: retention sweep in short batches (owner, 23 Nov 2026)

The daily `retention.sweep` loaded whole tables (incidents, requests, payments, verification submissions, the entire
`audit_log`, every live file) inside one unit of work every day, even with no retention rule set, because the reads ran
before the rule was checked; on Postgres every unit holds the schema's write lock, so a big sweep stalled every request.
Now (`src/modules/retention/sweep.ts`) a record type without a delete rule is not read at all; with one, only finished
rows created on or before the cut-off are read, oldest first, by indexed `find`s (one per finished status), and removed
in batches of 200, each batch its own unit of work. Expired generated files are found by a range read on
`retention_until` and expired in batches too. Same rows go as before (the per-row check is still `retentionDecision`);
retention defaults are unchanged. The run is still recorded once in system setting `retention_sweep` (no `audit_log`
rows, as before); a failed batch rolls back alone, the batches before it stay done and are recorded, the job fails and
the next run carries on. Indexes: `(status, created_at, id)` on incidents, payments and verification submissions,
`(kind, status, created_at, id)` on requests, and `retention_until` on files (Postgres migration 0014). Tests:
`test/routes/retention-sweep.test.ts` (no rule, no reads; exactly the rows the old sweep removed, in batches; partial
failure resumes; files).

## Unreleased: chats follow tab access (owner, 23 Nov 2026)

"make it so that officer accounts that do not have access with sakuna will have no access to sakuna chats too, and do
the same for the dokyu and tulong". Audited every staff chat route for Dokyu, Tulong and incident report chats; the
lists, threads, sends and read markers already followed the request or report (`requestForStaff`, `scoped`). Two leaks
fixed, no new action and no contract change:
- **Chat photos** (`GET /files/{id}/url`): `chat_photo` opened for anyone holding the Dokyu or Tulong tab with the
  photo's barangay in scope, whatever the chat's kind or item (a treasurer or barangay secretary opened Tulong chat
  photos; Tulong staff opened Dokyu ones). Staff now open a chat photo only through its chat: the request
  (`requestForStaff`) or the incident report (Command & response); an unattached one only its sender.
- **Office chat tools** (`/staff/chat-quick-replies`, `/staff/chat-settings`): View on an office's item was enough,
  without the sub function that opens its chats. Now the Dokyu or Tulong queue or pickup list, or Command & response for
  the MDRRMO, is needed too, as for the chat list.
Staff get no inbox notice or badge for chat messages other than `unread_total` of `GET /staff/request-chats`, which
counts only the rows listed. View-as follows the viewed person; the Super Admin is unchanged. Tests:
`test/routes/chat-tab-access.test.ts` (per kind, people without the tab, sub function, item or barangay get nothing
on every route; people with it do; view-as).

## Unreleased: incident report chat (owner, 23 Nov 2026)

- **Sakuna incident reports get the request chat** ("remember the chat mechanic for the tulong? can you also implement
  that for dokyu and reporting in sakuna?"; Dokyu already had it). `src/modules/request-chat/incident.ts` with
  collections `incident_chats` and `incident_chat_messages` (Postgres migration 0013); the limits, closing window,
  text rules and photo shape the two chats share moved to `request-chat/common.ts`. API in `docs/api-changelog.md`.
- Staff read what they can open in Command & response and reply with Respond; the MDRRMO office's quick replies and
  after-hours automatic reply apply (`request-chat/offices.ts` lists the MDRRMO with Command & response). Incident chat
  photos open for staff who can open the report only (`files/service.ts`), not for Dokyu or Tulong staff.
- `command.chat_message` notices through `wiring/domain-handlers.ts` (deep link `milagros://command-reports/<id>/chat`).
  Incident chats stay with their report: command-managed reports are kept on erasure, so nothing is deleted with them.
- Demo seed (SEED_DEMO_ON_BOOT + SEED_DEMO_REQUESTS): one sample report of the demo resident, SAMPLE-IR-0001 (flooded
  road, Submitted, MDRRMO), with a short conversation (the reply under the MDRRMO staff role title, unread), no notice.
- Tests: `test/routes/incident-chat.test.ts`; `request-chat.test.ts` (demo seed lists the sample report) and
  `audit-coverage.test.ts` (the two staff write routes) and `dashboards-main.test.ts` (takes the sample report out, as it takes out the seeded requests) updated.

## Unreleased: MDRRMO damage figures and hotlines (owner, 21 Nov 2026)

- **The MDRRMO head gets Sakuna › Damage & needs** (View, Validate assessment, Consolidate assessments, Export reports;
  no Edit or Submit assessment, which is field work; MDRRMO staff get none of it). Re-vendored `roles.ts` (`headLines`,
  `MDRRMO_HEAD_DAMAGE`) and `people.ts` (the demo MDRRMO Head) from the portal's `access-21nov` branch; client-parity
  snapshot refreshed. Damage reads are limited to the person's damage offices (`damage_office_access`) and an
  assessment is filed under whichever office its author was assigned (the Super Admin picks any), so the new ruling
  `mdrrmo_head_damage_needs` gives holders of the head role the sub function and **every office** for damage
  assessments (new ruling office kind `damage`), once for existing holders, on apply-role and for the demo head. The
  head's disaster figures, Affected people and SitReps (CSV, Excel, PDF) now carry the damage instead of "Not
  available". Consolidate assessments also lets the head see named farmers and fisherfolk, as for every municipal holder.
  Nobody else's access changes; a Super Admin can narrow the offices under Office assignments.
- **Every MDRRMO person can edit the hotlines** ("all of the mdrrmo should be able to edit the hotlines"). The MDRRMO
  roles held the Coordination directory actions but no directory scope, which only a Super Admin assigned, so every
  write was refused (`DIRECTORY_OBJECT_SCOPE`). The new ruling `mdrrmo_directory_scope` (office kind `directory`) gives
  holders of `mdrrmo` and `mdrrmo-staff` a whole-LGU scope (`lgu: true`, no narrower boundary) when they have no scope
  row at all; a scope a Super Admin set, even an empty one, is kept. Also on apply-role and for the demo MDRRMO people.
  No grant changes: Publish and Revoke coordination contacts stay the head's. Audit: `coordination.scope_assign.ruling`
  (`coordination_access`), and `damage.office_access.ruling` for the damage offices.
- Tests: `test/routes/mdrrmo-21nov-access.test.ts` (rulings apply once, the head reads damage figures and Affected
  people, MDRRMO staff create and edit a contact without a Super Admin step and cannot publish, an explicit scope is not
  overwritten); `disaster-affected.test.ts`, `be14-mdrrmo-roles-proposed.test.ts`, `dashboards-sakuna-summary.test.ts`
  (the head's Sakuna summary now has damage) and `office-access-rules.test.ts` (starts from no damage rows) updated.

## Unreleased: BE-27 MDRRMO QA pass (20 Nov 2026)

- The Sakuna summary (`/staff/sakuna-analytics/summary`) also answers Barangay preparedness and Reports & executive
  holders, as the portal already expected (QA-04 L1). Found walking the portal as the sample MDRRMO Head: Sakuna ›
  Reports & executive showed "You do not have access to this" on a page the head opens. Test in
  `test/routes/dashboards-sakuna-summary.test.ts`.
- Residents no longer see an advisory that was withdrawn before it was published: the app listed it as "Withdrawn · do
  not act on this message" although nobody had received it. Found while capturing the MDRRMO walkthrough (an approved
  draft withdrawn by the head). Test in `test/routes/alerts.test.ts`.
- A disaster's Centre teams list shows each centre's reported status from its profile (as Evacuation centres and the
  app do); it showed the older row's "Standby" for a centre reported Open. Test in `test/routes/centre-teams.test.ts`.
- The gate failed on `f0f3741` on 21 Nov: `sakuna-analytics.test.ts` asked for a range ending 20 Nov 2026, so a report
  filed "now" fell outside it the next day (now up to today, Manila); and `imports/disasters.ts` imported
  `disasterKey` from `disasters/routes.ts`, which the module-boundary test refuses (moved to `disasters/key.ts`).

## Unreleased: BE-24 MDRRMO roles approved by the owner (19 Nov 2026)

- The MDRRMO roles (BE-14, portal `a446300`) and the Evacuee monitoring view and print (BE-22, portal FE-29) are
  approved by the owner, 19 Nov 2026. Grants unchanged; the "PROPOSED / owner approval pending" notes in
  `role-rulings.ts` (ruling texts), `admin.ts`, the demo seed, tests, README and the changelogs now say so. Re-vendored
  `roles.ts` and `people.ts` from portal `57a0f48` (comments only); client-parity snapshot refreshed. The MDRRMO office
  those rulings assign stays removable by a Super Admin (Office assignments).

## Unreleased: BE-15 Incident report notices on; closure review is Under Verification (owner, 18 Nov 2026)

- `notifications/case-notice-rulings.ts`: owner rulings that turn case notices on, once per environment at boot (after
  the role rulings) and in `npm run seed`. Ruling `command_phase_notices` adds every `command.*` key to
  `resident_case_notices` (additive, recorded, audited). Relief, evacuation and fee notices stay off.
- `case-notices.ts`: `closure_review` → Under Verification (mirror of mobile `commandPhaseStatus`); command notice
  bodies end with the app's stage line (`COMMAND_PHASE_STEP`, mirror of mobile `commandPhaseStep`). Comments, the
  script and `docs/resident-case-notices.md` say the command notices are on by owner ruling.
- `wiring/domain-handlers.ts`: request, chat and payment notices carry `data.service` (`dokyu`/`tulong`, from the
  request), and so does the fee case notice (its event payload adds `kind`), so the app's Alerts inbox labels Tulong
  notices Tulong. `docs/resident-case-notices.md` no longer mentions the removed adult-PIN boundary. Test:
  `test/routes/be15-request-notice-service.test.ts`.
- Tests: `test/routes/case-notices.test.ts` (ruling: on out of the box, additive, runs once; tests that need the
  notices off now empty the list first), `test/unit/case-notices.test.ts`.

## Unreleased: BE-18 MIO closes problem reports; MSWDO staff approve for now (owner, 18 Nov 2026)

- Re-vendored `roles.ts` and `people.ts` from portal `25198b3` (FE-26, `fe-26-mio-close-mswdo-approve`; `OfficeSpec` gains
  `staffKeeps` / `staffNote`). Client-parity snapshot refreshed (portal `25198b3`, mobile `c768e6b` unchanged).
- `role-rulings.ts`: rulings `mio_close_problem_reports` and `mswdo_staff_approve`, with a `heldItemsOnly` mode that adds
  an action only to items a holder already works. Test: `test/routes/be18-mio-close-mswdo-approve.test.ts`.
- Support: closing a problem report takes a note, notifies the resident (`support.closed`) and reads Completed to them.
- Demo seed: the Dokyu stories' staff steps name MSWDO staff; `SAMPLE-DOK-0017` in Tawad gives MSWDO Staff 2 a request in its
  barangays; the paid `SAMPLE-DOK-0014` gets its payment record (`SAMPLE-PAY-0014`), so Transactions and the request agree.
  `DemoRequest.owner` names a demo resident other than Perlita.

## Unreleased: BE-14 MDRRMO roles cover incident response and advisories (proposed 17 Nov 2026, approved by the owner, 19 Nov 2026)

Its own commit on `be-14-mdrrmo-qa-fixes` (QA-04 H1/H3/H4/H5).
- Re-vendored `roles.ts` and `people.ts` from portal `a446300` (FE-22, `fe-22-mdrrmo-qa-fixes`): the MDRRMO roles gain
  Command & response, the advisory actions, Coordination directory, Centre profiles and Centre readiness (staff without
  the deciding actions); samples `mdrrmo-head` and `mdrrmo1`. `defaults.ts` re-exports `subSlug` for the vendored
  roles.ts; `test/parity.ts` also drops a non-null assertion before `]`. Client-parity snapshot refreshed (portal
  `a446300`, detached worktree; mobile `c768e6b`).
- `role-rulings.ts`: ruling `mdrrmo_incident_response_advisories` adds the access to existing holders once per
  environment and assigns them the MDRRMO office for advisories and Command & response (`offices`); `applyRoleRulings`
  registers the backend Sakuna sub functions first (so `npm run seed` keeps them) and its merge keeps the stored order.
- `POST /staff/users/{id}/apply-role` with an MDRRMO role assigns the same office (`assignRoleRulingOffices`, recorded
  in the `staff_user.role.apply` audit row); the demo seed gives it to the two MDRRMO samples.
- Tests: `test/routes/be14-mdrrmo-roles-proposed.test.ts`; `access-defaults` lets the MDRRMO roles hold Command &
  response; demo staff counts.

## Unreleased: BE-14 Home banner order (branch `be-14-mdrrmo-qa-fixes`)

- App content: publishing a banner applies its edited `sort` as its position (`placeAt`), for the staff list and
  `GET /app-content` alike; `sort` is no longer kept in published data or sent to the app. Found by the MIO app agent.

## Unreleased: BE-14 QA-04 (MDRRMO / Sakuna) fixes (branch `be-14-mdrrmo-qa-fixes`)

Backend findings of QA-04 (MDRRMO / Sakuna, 17 Nov 2026). API details in `docs/api-changelog.md`.
- Older advisories: `POST /staff/advisories/{id}/publish` no longer notifies residents (QA-04 H6). The
  `notify-advisory-audience` handler, the `advisory.published` emit and `notifyAdvisory` are gone; the data stays.
- Advisory office: no assignment answers 403 `ALERT_OFFICE_UNASSIGNED`; the list and context say so in
  `withheld_reason` (QA-04 H2/H3).
- Advisory analytics `summary` counts the S04 advisories the lists show, not older ones (QA-04 M3).
- Centre profile edit receipt adds `public_share_ended` (QA-04 M6); behaviour unchanged (owner decision).

## Unreleased: BE-13 QA-03 (MIO) fixes (branch `be-13-mio-qa-fixes`)

Backend findings of QA-03 (Municipal Information Office, 17 Nov 2026). API details in `docs/api-changelog.md`.
- App content: the poster `tab` enum is the app's own keys (`home`, `balita`, `events`, `dokyu`, `tulong`); a poster
  stored for `services` or `profile` is never served or listed (QA-03 M2). The seeded `bottom_bar` text names the real
  bar, "Home, Tulong, Balita, Events, Menu" (QA-03 H3, seed text only; the portal hides App text & labels in API builds).
- Balita: a post's source defaults as the portal's `officeSource` does (the role's office when the LGU lists it, else
  "Milagros, Masbate LGU"), never the writer's own name; an empty official stays empty; the public post DTO replaces a
  stored staff name with the LGU (QA-03 M4).
- Comments: a resident's own hidden comment comes back `mine: true` (QA-03 L10).
- Directory seed: elected officials cite "LGU website (milagrosmasbate.gov.ph/elected-officials)" (QA-03 L5).
- Demo staff (mock auth only): `mio1` (Municipal Information Officer 1, role `information`) and `miostaff1` (Content
  Editor 2, role `information-staff`) in `seed/demo-staff.ts`.
- Re-vendored `people.ts` from portal `2f77b1b` (FE-21, branch `fe-21-mio-qa-fixes`): sample `editor1` has no
  Publish (QA-03 L3). `nav.ts` and `roles.ts` unchanged. Client-parity snapshot refreshed (portal `2f77b1b`, mobile
  `c768e6b`). Tests that need a Publish holder on Balita or App content now sign in as `mio1`.
- Not changed (owner decision, QA-03 M3): the `information` role has Support › Problem reports View/Reply but not
  Close, so only the Super Admin can close a problem report.

## Unreleased: BE-12 MSWDO works the two Dokyu documents (branch `be-12-mswdo-dokyu`)

Owner decisions, 17 Nov 2026: "Dokyu should only be for birth and death cert" and "it is also part of MSWDO" (MSWDO staff
process those requests; the issuing office stays the Office of the Municipal Civil Registrar). API shapes unchanged.
- Re-vendored the portal's access model from FE-19 (portal `7799c6d`, branch `fe-19-mswdo-dokyu`): `roles.ts`
  (`MSWDO_CIVIL`: the `mswdo` role adds Dokyu `Live Birth copy` and `Death Certificate copy` with View, Process,
  Approve, Release; `mswdo-staff` with View, Process, Release) and `people.ts` (MSWDO Staff 2 now holds those two with
  View, Process, Release on Request queue and Release & pickup, no longer Indigency; new sample `mswdo-head`, MSWDO
  Head, whole LGU). `nav.ts` unchanged. Client-parity snapshot refreshed. The Civil Registrar roles are unchanged.
- Existing holders: giving a role copies its grant, so new `src/modules/access/role-rulings.ts` names the ruling (read
  from the vendored roles) and `applyRoleRulings` runs once per environment at boot (setting
  `access_ruling_mswdo_dokyu_civil_docs`): every staff member whose `role_key` is `mswdo` or `mswdo-staff`, and an
  edited (`customized_at`) role row, get the two items added. Additive; system audit rows `staff_user.grants.ruling`,
  `role.ruling`, `settings.access_ruling_mswdo_dokyu_civil_docs.apply`. `npm run seed` runs it too.
- Request chat: an item lent by such a ruling (`officeToolsStay`) lets the person reply with that office's quick
  replies but not edit its quick replies, hours or automatic reply (`request-chat/offices.ts`).
- Demo seed: SAMPLE-DOK-0014..16 are the live-birth copy (Approved, paid, sample chat now answered by "MSWDO staff"),
  the death certificate (Under Verification, fee to be assessed) and the live-birth copy (Rejected, the app's sample
  reason). Demo staff: `mswdo-head` (from PEOPLE) and a server-side `mcr1` (Civil Registrar Staff 1). An existing local
  data folder keeps its earlier demo requests (skipped by reference): `npm run reset`.

## Unreleased: BE-10 request chat (branch `be-10-request-chat`)

- New module `src/modules/request-chat/` (routes, chat service, office tools) with collections `request_chats`,
  `request_chat_messages`, `chat_quick_replies`, `chat_settings` (Postgres migration 0005) and upload purpose
  `chat_photo`. API in `docs/api-changelog.md`.
- `request.chat_message` notices through `wiring/domain-handlers.ts`; the retention sweep and privacy erasure delete a
  request's chat with the request. A resident's chat read marks their `request.chat_message` notices of that chat read,
  up to the message read (in the same transaction), so the bell does not count messages already read.
- Demo seed (SEED_DEMO_ON_BOOT + SEED_DEMO_REQUESTS): a short sample conversation on SAMPLE-TUL-0004 (MSWDO staff) and
  SAMPLE-DOK-0014 (Barangay Secretary, one reply unread), without inbox notices.

## Unreleased: BE-09 demo seed fixes (branch `be-09-seed-fixes`)

Demo seed only (`SEED_DEMO_ON_BOOT`, `SEED_DEMO_REQUESTS`); production boots are unchanged.
- Sample events: Eye & Hearing Screening, Milagros Fiesta Bazaar and Palit Basura carry sample dates 3, 10 and 17
  days after the seed day, so the app's Events tab (Upcoming) is not empty. The three named dated occasions (Coastal
  Cleanup 2026, the Pagdangan Festival concert and contest) keep their dates. On a later demo boot an ended,
  unedited sample of the first three moves to its next sample dates; nothing is added twice.
- Seeded requests emit the `request.submitted` and `request.status_changed` events a real one does, so Perlita's
  inbox gets the usual notices through the request handlers. Requests seeded earlier (or by `npm run seed`) get them
  on the next demo boot while still as seeded and without a notice.
- BE-09b (owner decision, option b): four sample centre profiles, "Sample Centre: Matanglad / Jamorawon / Tawad /
  Bacolod", saved and shared by the demo Super Admin through the centre-profile service (`modules/centres/demo.ts`),
  so residents see them on `GET /centre-profiles`. No address, capacity, manager, contact or location is given.
  They are marked samples (`sample_origin`, `is_sample`) by a demo-only option of `create` that no route passes and
  that refuses production, non-mock auth or a non-demo actor. Sharing lasts 90 days; a later demo boot shares an
  unedited, unwithdrawn sample again when under 30 days remain. The three staff sample centres stay in
  `GET /evacuation-centres`. New setting `SEED_DEMO_CENTRES` (default `true`; tests and the fixture scripts set it off).

## Unreleased: Sakuna v2 (branch `p2/sakuna-v2`)

- E2E-1 fixes: programme office labels resolve and the rules list stays up (E2E1-04); assistance form messages name the
  field (E2E1-06); readable analytics workbooks (E2E1-14); members share the family address (E2E1-20).
- A Tulong application that is Approved or Mark to Release now refuses a second one with 409
  `TULONG_ACTIVE_APPLICATION` instead of `TULONG_RECEIVED` (kept for Released or Completed). Blocking is unchanged.
- Family profiling compares members against the barangay the family address was built from; analytics workbooks write
  notes and block statuses in words, with the reason code in brackets (E2E1-14/20 QA).
- Staff payments carry `handled_by` (barangay or lgu), the level the cashier rule uses (E2E QA).
- Dokyu end-to-end fixes: the claim code is returned only at Mark to Release (E2E2-06); setting a fee emits the
  `request.fee_assessed` case notice, still off by default (E2E2-07); the dev mock checkout page can be finished in a
  browser (E2E2-10, server part).

- §2 incident register over both incident stores (`src/modules/sakuna-insights/`), the legacy photo read and the
  policy-gated reporter contact. Two new settings, both off: `INCIDENT_REPORTER_CONTACT`, `SAKUNA_EXPORT_PERSONAL`
  (Q-17). See docs/api-changelog.md.
- §3 analytics for incidents, evacuation centres and advisories (`sakuna-insights/analytics.ts`); legacy single reads
  check scope before saying a report is command-managed; register dates must be real calendar dates.
- §4 `.xlsx` and `.pdf` exports of the Sakuna pages (`sakuna-insights/exports.ts`), with a dependency-free SpreadsheetML
  writer (`src/lib/xlsx.ts`) and a pdf-lib table writer (`src/lib/pdf-table.ts`).
- §5 evacuee family profiling (`src/modules/evacuee-profiling/`): the LGU template asset (author and local path
  blanked, hash pinned), filled by XML without changing its structure; `readZip` in `src/lib/zip.ts`.

## Unreleased — Phase 2b production readiness (branch `feature/production-readiness`)

Implemented and tested locally, not production-approved; nothing was deployed or provisioned, and the container image
was not built (Docker is not installed on the build machine). Details: [docs/production.md](docs/production.md).

- **Keys:** `NODE_ENV=production` refuses to start without `FILES_URL_SECRET`, `WALLET_ENC_KEY`,
  `PAYMENTS_WEBHOOK_SECRET` and `ID_SIGNING_KEY` (no generated fallback), or with a short, placeholder, low-variety or
  reused symmetric key; `ID_SIGNING_KEY` must be an Ed25519 key in every environment. One line per setting, never a
  value. Generation commands and the (not implemented) rotation approach are documented.
- **API security:** production refuses `TRUST_PROXY=true` and non-https origins; every `CORS_ORIGINS` entry must be an
  exact origin and `*` is refused; request logs redact query values (signed-link signatures, search terms). Reverse
  proxy guidance (nginx/Caddy sketches, X-Forwarded-For, TLS, upload size).
- **Storage:** S3 timeouts (the SDK only warned on a request timeout and kept waiting), `503 STORAGE_UNAVAILABLE` instead
  of 500, deletes that survive an outage, a Content-Type on each object; presigned URLs weighed and not adopted.
- **Jobs:** a run lost to a stopped worker counts as an attempt, so a job that crashes its worker is dead-lettered
  instead of looping; outcomes are written only while the claim holds; `npm run jobs:status`.
- **Shutdown and container:** the background loop now stops before the database pool closes (Fastify ran the hooks in
  reverse); SIGTERM/SIGINT drain requests with `SHUTDOWN_TIMEOUT_MS`; `Dockerfile.production` and a stricter
  `.dockerignore`.
- **Settings:** `.env.example` and docs/production.md list every setting (required in production, default, secret),
  kept in step by a test; the `REF_FORMAT_*` example values are quoted (unquoted, `#` started a comment and a copied
  `.env.local` failed to start).
- **Audit:** 17 moderate advisories (7 runtime), none fixable without a major upgrade; the `uuid` advisory under
  `firebase-admin` is not reachable. Nothing was upgraded.
- **QA gate fixes (D1, D4 to D10):** object storage is never called inside a unit of work (uploads and generated files
  store the object first and record it after; evidence checks read the object with no unit open and run the unit
  again), so a hanging bucket no longer holds the Postgres write lock; every checked-out Postgres client has an error
  listener, so a connection closed mid-transaction fails that unit instead of crashing the process; one S3 operation
  is bounded at about 20 s (2 attempts, 3 s connect, 7 s inactivity). Shutdown finishes the running job only (a
  backlog stays pending, no attempt counted) and gives a job cut off by the timeout back to the queue. Production
  refuses catch-all `TRUST_PROXY` CIDRs, wildcard CORS hosts and symmetric keys below about 128 bits of estimated
  entropy. Fixed: the Postgres U+0000 check for object filter values, the migration `BEGIN` check rejecting
  `DO $$ BEGIN … $$` blocks, `db:migrate` printing a stack trace for a refused migration, the test helper dropping a
  route-test schema before the app closed, and the test helper accepting `e2e`/`e2e2` for a drop.
- **QA3 fixes (S1, M1 to M6):** a request that needs several stored objects gets its 503 after about one S3 timeout
  during an outage, not one per object (objects are read four at a time and the first storage failure stops the
  reading); a unit of work asks for every object it needs in one run, so a centre review over 10 to 50 required
  originals no longer fails with 500 and command evidence checks run twice instead of once per file; an object that is
  both checked and read (own centre original download) is read once. Production `TRUST_PROXY` addresses are parsed
  (any IPv6 spelling), and ranges wider than /8 (/104 IPv4-mapped), ranges that together cover all of IPv4 or IPv6,
  and hop counts above 5 are refused; an entry that is not an address is refused everywhere. Symmetric keys in which 8
  or more characters repeat, or that walk the keyboard, are refused, and the docs say what the check cannot catch. The
  migration transaction check reads SQL as PostgreSQL lexes it (nested comments, `E''` strings, `$$` in comments). A
  shutdown release applies only to a job still running under its claim, and an outcome that races the release is
  recorded instead of the job running again.

## Unreleased — Phase 2a PostgreSQL readiness (branch `feature/production-readiness`, from `feature/phase1-small-fixes`)

Implemented and tested against a local Postgres 16 only; not deployed and not production-approved. `file` stays the
default data adapter. Details: [docs/postgres.md](docs/postgres.md).

- **Postgres adapter fixes:** a unit of work that failed with sibling statements still queued (`Promise.all`) no longer
  lets them run after the ROLLBACK (they were committed outside the transaction); `update` with a field set to
  `undefined` removes it, and `undefined` in an `in` filter matches rows without the field (the legacy incident list
  and dashboard filter `command_managed: [false, undefined]` returned nothing on Postgres), as in the other adapters; a write that created a table and then failed no longer leaves the
  table marked as created; writing U+0000 in text is a 400 `VALIDATION_FAILED` instead of a 500, and a query value or
  range bound containing it (the delivery log's cursor paging) no longer fails; the write lock is per schema;
  connection (10 s), lock (30 s) and idle-in-transaction (60 s) timeouts.
- **Migrations:** numbered SQL files with a `schema_migrations` table (checksums, one transaction each, advisory lock,
  idempotent), `npm run db:migrate`, `npm run db:migration:new`, and `DATABASE_MIGRATIONS=check|apply|off` (`check` by
  default with `NODE_ENV=production`, where `off` is refused; `off`, the previous on-demand tables, otherwise). A unit
  test fails when `collections.ts` and the migrations disagree.
- **Import:** `npm run db:import -- --from <DATA_DIR> [--dry-run] [--skip-existing]` copies a JSON file store into a
  migrated schema, preserving ids, versions and timestamps, all or nothing.
- **Postgres route suite:** `npm run test:pg-routes` runs the test suite with a fresh Postgres schema per app;
  `test/routes/postgres-persistence.test.ts` covers restart persistence and two instances on one schema over HTTP.
- **Firebase onboarding:** still requires the in-memory store; why, and what a Postgres version needs decided, is in
  docs/postgres.md. No auth or provider setting changed.
- **QA follow-ups:** the readable `VALIDATION_FAILED` message falls back to `Invalid <context>` if it cannot be built
  (never a 500); the "New command reports" card counts only untriaged received cases; the client guide separates
  "branch on the code" from "may display the message as a fallback".

## Unreleased — P1-PRE-02 access model and catalogue re-vendor (branch `p1/lane-b-access-parity`)

Roadmap P1-PRE-02 · gap IG-29 · requirements PLT-13, MSW-15, TUL-27.

- **Portal access model re-vendored** from Admin Portal `1ac6e0f` (was `b1d66a5`): `src/modules/access/portal/nav.ts`,
  `roles.ts` and `people.ts`. What came across:
  - Tulong › Social welfare lists **ERPAT**, so the grants that hold every Tulong item now cover it: `mswdo` (View,
    Process, Approve, Release), `mswdo-staff` (View, Process, Release), and View for `mayor`, `administrator`,
    `auditor` and the sample `viewer`. No other grant changed (checked role by role and person by person).
  - Sakuna lists the portal's 10 sub functions statically (Barangay preparedness, Command & response, Evacuee
    monitoring, Relief & logistics, Damage & needs and Reports & executive were registered at runtime before) and the
    portal's Sakuna actions, which adds `Check in`, `Assist`, `Transfer`, `Receive` and `Check out` to the
    catalogue. Residents lists Household vulnerability statically. The Super Admin's sidebar has the same Sakuna sub
    functions as before, the portal's 10 first.
  - `nav.ts` has the portal's `roleDefaultItems` (a copy of `TAB_ITEMS` taken at load), which `roles.ts` now uses.
  - `people.ts` vendors `itemsOf` and the sample people; the portal's `/staff/me` client helpers that now sit
    between them in `access.ts` are not vendored. The sample people are unchanged apart from a doc comment.
- **Withheld from the defaults (no DRM grant):** the portal's broad defaults (`everyTab` for the Mayor, the Municipal
  Administrator and the View-only auditor, and the sample `viewer`) would give View on the six new Sakuna sub
  functions and on Household vulnerability. The backend never gave them to any built-in role or sample person, and who
  gets them is open (P1-PRE-03; Q-01, Q-02, Q-03, Q-15; portal PENDING.md item 13). So `roles.ts` and `people.ts`
  build their defaults from the new `src/modules/access/portal/defaults.ts`, which leaves them out
  (`WITHHELD_FROM_DEFAULTS`). This is the one behavioural vendoring edit; `test/unit/access-defaults.test.ts` holds it.
  QA follow-up: the withholding applies only to the broad defaults (`everyTab` and the sample `viewer` walk the
  filtered tab list; every explicit role line and sample grant looks its tab up in the portal's own list), so it can
  never take anything from an office role. The test pins the exact list and loads the vendored `roles.ts` and
  `people.ts` a second time with nothing withheld (the portal's grants), then checks that only `mayor`,
  `administrator`, `auditor` and the sample `viewer` differ, and only by the withheld sub functions.
- **Existing data: who gets ERPAT, and when.** New and freshly seeded data has it at once. Existing data:
  - built-in roles in the `roles` collection that nobody edited are updated on the next boot (the reference seed
    updates what drifted unless `customized_at` is set); edited roles keep their edits;
  - staff who already hold `mswdo`, `mswdo-staff` (or `mayor`, `administrator`, `auditor`) keep the grants they
    were given and **do not get ERPAT until the role is applied again** (Access control › Admin users › apply role).
    Nothing changes a staff member's stored access on its own;
  - the seeded sample staff (`viewer` gains ERPAT View) are brought up to date by the demo seed (`SEED_DEMO_ON_BOOT`,
    `npm run seed`) only when nobody has changed them: a demo user whose staff profile is still at version 1, whose
    grant rows were never updated in place, and who holds nothing the sample lacks. The sync only adds. Any edited
    sample is left alone; the Super Admin can put it back with `POST /staff/access/reset` (Reset sample access).
- **`parity:refresh` says what it records:** it prints each clone's commit and branch and warns when HEAD is detached
  or has commits on no remote-tracking branch (as of the last fetch; nothing is fetched or pushed), naming any such
  commit that touches a vendored file. The snapshot records the branch too. The current snapshot's client commits
  (portal `1ac6e0f`, mobile `690df78`) are each 7 commits ahead of their remote-tracking branches on the machine that
  recorded them; none of those 7 touches a vendored file.
- **Test isolation on a shared Postgres:** the repository contract used one fixed `contract_test` schema, so two gates
  running at the same time on one database failed each other's tests. It now uses its own
  `contract_test_<pid>_<random>_<n>` schema and drops it at the end, and every `schemaName()` carries a random
  per-process token as well as the pid. The drop guard still refuses anything that is not a test schema.
- **Mobile catalogue re-vendored** from Milagros-Mobile `690df78` (`scripts/import-mobile-catalog.ts`): the app now
  shows Social Pension as `Free`, matching decision 5. The served catalogue does not change (Tulong was already free).
- **Client parity is in the gate:** `test/unit/portal-parity.test.ts` and `catalog-parity.test.ts` now always check
  each vendored file against `test/fixtures/client-parity.json` (a hash of the normalised copy, recorded with the
  client commit), so a hand edit to a vendored file fails `npm run check` on any machine. With the clones present they
  also compare with the live client files. Clones are found through `MILAGROS_ADMIN_REPO`, `MILAGROS_MOBILE_REPO` or
  `MILAGROS_CLIENTS_DIR` (`scripts/parity-clients.mjs`); without them `npm test` ends with a loud
  `PARITY SKIPPED` banner. After a re-vendor, `npm run parity:refresh` records the snapshot; it refuses unless every
  vendored copy equals its committed client file.

## Unreleased — Phase 1 small fixes (branch `feature/phase1-small-fixes`, from `feature/postgres-adapter`)

- **Validation errors:** `400 VALIDATION_FAILED` has a readable top-level message naming the first failing field; the command triage body has field-specific messages; `TRIAGE_EVIDENCE_REQUIRED` and `DUPLICATE_REVIEW_REQUIRED` list each missing item in `details[]`. Codes and the `details[]` shape are unchanged.
- **Dashboard and work queue:** command cases (app-submitted incidents) appear as `command_received` / `command_active` cards and `command_incident` work items, for staff who may view Command & response only.
- **Docs:** README, AGENTS, plan, ports checklist, client guide, security notes and contract gaps corrected against the code (infrastructure status, hosting undecided, production sign-in blocked).

## Unreleased — Postgres, S3 and several servers (branch `feature/postgres-adapter`, not on `main`)

- `DATA_ADAPTER=postgres` (one jsonb table per collection, advisory-lock transactions) passing the repository contract suite against a local Postgres 16; it refuses to start without fixed secrets.
- `STORAGE=s3` (private bucket, any S3-compatible store) passing the storage contract suite against a local S3-compatible server.
- `TRUST_PROXY`, `BACKGROUND_WORKER`, and leased job claims so several instances never run a job twice.
- `docs/sms-handoff.md`; contract-gap and ports notes updated.
- Not deployed, not production-approved; the hosting provider is undecided.

## On `main` after 1.18.0 (version not bumped)

Recorded from the git history (`b9cf683..f896cbd`), 22 Oct – 7 Nov 2026:
- Command transport admission links and MDRRMO closure review; command operational overview projections.
- Opaque relief QR lookup with physical guards; scoped current disaster report sources; assigned physical stock correction; staff identity required for empty stock batch creation; staff creation refused while viewing as another person.
- QA-approved integrated candidate published (`be0d96e`).
- Firebase Auth staging candidate (`AUTH_PROVIDER=firebase`, staging-only, refused in production) and reported centre services (`8264872`).
- Push through Firebase Cloud Messaging with `NOTIFY=fcm`; a device is dropped when FCM rejects its token (`325dfb4`, `f896cbd`). Mock stays the default.

## 1.18.0 — integrated local candidate (22 Oct 2026)

`b9cf683` merged the accepted backend services into one local integration candidate. Its contents are described per sprint in `docs/api-changelog.md` and the `docs/be-s*-integration.md` / `docs/S0*` notes.

## 1.5.0 – 1.17.0 — not recorded here

Entries for these versions were not written in this file at the time. `docs/api-changelog.md` covers 1.5.0–1.8.1 and the later unreleased contract changes. The version bumps themselves are in git: 1.5.0 `d27526d` (command and response), 1.6.0 `420c44f` (advisories), 1.7.0 `61c43be` (S06 evacuation contracts), 1.8.0 `f631de0` (S07 relief references and drafts), 1.8.1 `ed0ad59` (citizen relief draft edits), 1.9.0 `c5f2b00` (coordination contacts), 1.10.0 `5f4af01` (reported centre profiles), 1.11.0 `d8d55e4` (centre CSV import), 1.12.0 `9574b4f` (centre configuration), 1.13.0 `ccea541` (centre originals), 1.14.0 `4374b56` (synthetic centre review), 1.15.0 `e8ca599` (synthetic evacuation planning), 1.16.0 `6f31cd3` (synthetic arrival), 1.17.0 `b5797bb` (synthetic checkout).

## 1.4.0 — BE-S09 frozen reports and improvements (15 Oct 2026)

Adds scoped immutable disaster report snapshots, current/historical cutoff semantics, safe authenticated CSV/JSON, canonical provenance, guarded comparisons and versioned evidenced after-action plans. Missing historical/source metrics remain explicitly unavailable; no ungated operational sections or production infrastructure are introduced. See docs/be-s09-integration.md.

## 1.3.0 — BE-S08 damage and needs (15 Oct 2026)

Adds isolated disaster-event references, scoped assessment lifecycle, immutable history/original evidence, explicit office/action access and current validated-only consolidation. Canonical identity coverage, unknown counts, exact PHP amounts and pending resource handoffs are explicit. See docs/be-s08-integration.md. Local adapters only; no shared reset, S07 implementation or production deployment.

## 1.2.0 — BE-S02 barangay preparedness (15 Oct 2026)

Adds scoped recorded-category assessments, independent planning checks, explicit current public-risk publication and separate citizen self-checks. Dedicated grants do not expand existing roles. Evidence changes invalidate validation/publication and dependent planning; authoritative profile/S01/public-risk context reopens affected citizen tasks. Local adapters only; no hazard algorithm or operational availability is invented. See docs/be-s02-integration.md.

## 1.1.9 — dedicated vulnerability display identities (15 Oct 2026)

Adds minimal family/head/member display names to the dedicated vulnerability bundle and registry. Dedicated readers can resolve canonical IDs without acquiring generic household access. No grant expansion; permission-negative tests cover this standalone display path.

## 1.1.8 — INT-S01-001 sensitive access correction (15 Oct 2026)

Vulnerability reads/history/registry now require explicit Household vulnerability View and sub-function access. Writes require its Edit; validation and readiness confirmations additionally require its Verify. Generic Households grants cannot access the sensitive APIs. Catalog registration does not expand historical role/sample grants. Includes reproduced-before and negative-after tests, action separation, scope, revocation and view-as coverage.

## 1.1.7 — BE-S01 household vulnerability (15 Oct 2026)

Adds versioned family support assessments, derived assisted status, citizen preferences and separate staff proposals/verification. Existing profile/household/member/contact writes atomically invalidate dependent checks with append-only history; scoped staff reads/actions are audited. Resource/centre/handoff readiness remains unavailable pending verified operational dependencies. Local adapters only. See [integration contract](docs/be-s01-integration.md); integrated QA remains pending.

## 1.1.6 — cashier roles and portal follow-ups (4 Oct 2026, branch `fix/v1.1.6`)

**Contract:** patch (see `docs/api-changelog.md` 1.1.6). 303 operations (+ `GET /staff/roles/:key`). `docs/openapi-v1.1.5.json` is kept as a permanent baseline (the freeze test checks 1.0.0 through 1.1.5). Every commit on the branch typechecks.

- **Portal (affected):**
  - **Fix:** recording counter payments, marking them paid, refunds and walk-in `pay_now` are for the Treasurer roles (`treasurer`, `treasurer-staff`, `barangay-treasurer`) and the Super Admin; everyone else gets `403 CASHIER_ROLE_REQUIRED`. Reconciliation and Tulong payouts are unchanged.
  - `expected_version` / `version` on branding; `GET /staff/roles/:key`; delivery log `cursor` / `next_cursor`; `progress` on the broadcast create reply documented.
- **Mobile:** not affected.
- **Demo:** synthetic `treasurer1` (Municipal Treasurer) and `tawadtreas` (Barangay Treasurer, Tawad) in `src/seed/demo-staff.ts` (people.ts stays vendored verbatim).
- **Lib:** `src/modules/payments/cashier.ts` (`CASHIER_ROLE_KEYS`, `isCashier`, `assertCashierFor`).
- **Tests:** 641 → 653.

## 1.1.5 — M3 mobile asks and portal A5 (4 Oct 2026, branch `fix/v1.1.5`)

**Contract:** patch (see `docs/api-changelog.md` 1.1.5). 302 operations (297 + five single-record GETs). `docs/openapi-v1.1.4.json` is kept as a permanent baseline (the freeze test checks 1.0.0 through 1.1.4).

- **Mobile (affected, rows 24 and 61):**
  - Citizen requests: `fee_assessed`, `fee_centavos`, `amount_due(_centavos)`, `fee_status`, `payment_instructions`.
  - Absolute `checkout_url` (`PUBLIC_BASE_URL` or the request origin).
  - **Fix:** Onsite is receipted only when staff record the counter payment.
  - ERPAT is published (free).
  - Verification respond: message optional with a photo (`MESSAGE_REQUIRED` otherwise).
  - `GET /auth/methods` `dev_accounts` (mock auth, not production).
- **Portal (affected):** **Fix:** request transition conflicts are `409 VERSION_CONFLICT` (`details.legacy_code: "STALE"` until 1.2.0). ERPAT is published under grant item `ERPAT`, which `nav.ts` lacks: until the portal adds it to `TAB_ITEMS`, only the Super Admin (or service-builder grants) can work it. Onsite requests now reach the counter unpaid.
- **Portal A5 (affected):**
  - **Fix:** signed file links (`/files/:id/raw`) load cross-site from `CORS_ORIGINS` (`Cross-Origin-Resource-Policy: cross-origin`, `frame-ancestors` = the portal origins); other origins keep `same-site`. Root cause: the global CORP `same-site` (plus `X-Frame-Options: DENY`) on the signed bytes; also, without `PUBLIC_BASE_URL`, the link host came from the request (internal host/`http` behind a proxy).
  - `expected_version` (`409 VERSION_CONFLICT`, 0 checked) on directory offices, officials, halls, office hours, FAQ, notification templates and retention rules; `version` on each reply.
  - `GET /staff/directory/offices/:id`, `/officials/:id`, `/halls/:id`, `/hours/:schedule`.
  - Broadcast `progress` (per-chunk counters) on the list and the new `GET /staff/broadcasts/:id`; a chunk failing for good is counted and the broadcast completes.
- **Config:** `PUBLIC_BASE_URL` (optional). `.env.example` also lists `IMAGE_ASPECT_TOLERANCE`.
- **Lib:** `src/lib/public-url.ts` (`publicOrigin`, `absoluteUrl`); `feeView` in `src/modules/requests/dto.ts`.
- **Tests:** 621 → 641.

## 1.1.4 — portal follow-ups (4 Oct 2026, branch `fix/v1.1.4`)

**Contract:** patch (see `docs/api-changelog.md` 1.1.4). One new operation, `GET /staff/advisories/audience-count` (297 operations). `docs/openapi-v1.1.3.json` is kept as a permanent baseline (the freeze test checks 1.0.0, 1.1.0, 1.1.1, 1.1.2, 1.1.3). Nothing from 1.1.3 is removed or renamed (`photo {live, draft}` and `welcome_screen` stay).

- **Portal (affected):**
  - **Fix:** `GET /staff/pickup?barangay=` outside scope → `403 OUT_OF_SCOPE` (was an empty list).
  - **Fix:** program window conflicts → `409 VERSION_CONFLICT` (was `STALE`), `details.expected`/`actual`.
  - `id_checked` deprecated in the OpenAPI; removed in 1.2.0.
  - **Fix:** unpublished post media and event images are readable only by Balita staff and the uploader.
  - Upload aspect ratios (`422 IMAGE_ASPECT_RATIO`): banner 16:9, poster 3:4, welcome_screen 9:19.5; `welcome` upload alias; attach-time check for files of another purpose.
  - Advisory audience count for the publish confirm.
- **Mobile:** nothing to change (row 60).
- **Config:** `IMAGE_ASPECT_TOLERANCE` (default `0.03`).
- **Lib:** `checkAspect`, `PURPOSE_ALIASES`, `UPLOAD_PURPOSES`, `canonicalPurpose` in `src/modules/files/purposes.ts`.
- **Tests:** 609 → 621.

## 1.1.3 — portal A4 (4 Oct 2026, branch `fix/v1.1.3-a4`)

**Contract:** patch, additive (see `docs/api-changelog.md` 1.1.3). Nine new single-record GETs (296 operations). Everything else is optional inputs and additive fields. `docs/openapi-v1.1.2.json` is kept as a permanent baseline (the freeze test checks 1.0.0, 1.1.0, 1.1.1, 1.1.2).

- **Portal (affected):**
  - `expected_version` on posts, events, advisories, resident IDs, app content, hotlines and centres; hotlines and centres return `version`.
  - Single-record GETs and opt-in paging on those lists.
  - Lowercase severity/level canonical; any casing accepted on input.
  - Structured release ID check (`id_type` + `last4`; `FULL_ID_NOT_ALLOWED`). **Deprecated:** `id_checked` + remarks (still accepted, screened).
  - App content picture links (`photo.live`/`photo.draft`); purpose `welcome_screen`.
  - **Fix:** unpublished app content pictures are no longer readable by residents.
- **Mobile:** nothing to change (row 59): `POST /citizen/incidents` accepts any `severity` casing, and `/evacuation-centres` items gain `version`.
- **Lib:** `src/lib/http-schemas.ts` (`ExpectedVersion`, `ExpectedVersionQuery`, `PageQuery`, `NextCursor`, `lowercaseBodyFields`). `src/modules/requests/id-check.ts`. `isPubliclyVisible` moved to `src/modules/files/visibility.ts` (re-exported from app content).
- **Data:** `RequestRelease.id_check` (optional). File purpose `welcome_screen`.
- **Tests:** 595 → 609.

## 1.1.2 — portal A3 (4 Oct 2026, branch `fix/v1.1.2-a3`)

**Contract:** patch, additive (see `docs/api-changelog.md` 1.1.2). One new operation (`POST /staff/reconciliation/notes`); everything else is new optional parameters and fields, plus fixes. `docs/openapi-v1.1.1.json` is kept as a permanent baseline, and the freeze test checks the 1.0.0, 1.1.0 and 1.1.1 baselines.

- **Mobile:** not affected.
- **Portal (affected):**
  - Walk-in form: `GET /staff/services/:key` for staff with Process on the item (`access: "walk_in"`).
  - **Fix:** no-op staff edits return `200` with no version bump and no audit row (was `500` on the household member PATCH, and empty audit rows or version bumps elsewhere). Shared helper `src/modules/audit/no-change.ts`; the audit invariant allows zero rows on a marked no-op.
  - **Fix:** `PATCH /staff/directory/officials/:id` no longer resets omitted fields to their defaults.
  - Resident list/detail: `info_requested`, `has_open_duplicate`, `info_request`, `duplicate_status`, `duplicate_id`.
  - `GET /staff/requests?appeal=`.
  - Catalogue writes take `expected_version`; `StaffService.version`, `access`.
  - **Fix:** program window `version: 0` is checked on the first save; a no-op window PUT writes nothing.
  - Payments `barangay` filter and paging; payouts `barangay`/`q`/paging; pickup paging; reconciliation discrepancy notes.
- **Lib:** `optionalPageAfterId` (opt-in cursor paging).
- **Data:** `reconciliations.notes` (optional; one note per discrepancy, keyed by provider_ref, else payment_ref).
- **Tests:** 553 → 595. `audit-coverage.test.ts` now also replays every staff PATCH/PUT with the same body and with `{}` and expects a no-op (no audit row, same `version`) or a `400`.

## 1.1.1 — M2 mobile fixes and portal A2 (4 Oct 2026, branch `fix/v1.1.1-m2`)

**Contract:** patch, additive (see `docs/api-changelog.md` 1.1.1). One **fix** changes a status code: an oversize upload is `413 FILE_TOO_LARGE` (was `422`; wrong type stays `422`). There are eight new operations: five staff household writes, `POST /citizen/verification/respond`, `GET /citizen/verification/files` and `POST /dev/jobs/auth-sessions-sweep`. New optional parameters and fields are additive. `docs/openapi-v1.1.0.json` is kept as a permanent baseline, and the freeze test checks both the 1.0.0 and 1.1.0 baselines.

- **Mobile (affected; `docs/mobile-contract-gaps.md` row 58):**
  - Profile PATCH is documented in snake_case, camelCase is still accepted, and snake_case wins on conflict.
  - Handle `413 FILE_TOO_LARGE`.
  - `Prefer not` is accepted on the profile.
  - New `GET /citizen/verification/files`.
  - An emergency-contact edit bumps `version`, and an ETag is sent.
  - The sign-out body is optional.
  - New request-more-info flow (`can_respond`, `POST /citizen/verification/respond`).
- **Portal (affected):**
  - Duplicates list filters and paging; households paging.
  - Staff household create/edit and member add/edit/link/unlink/remove.
  - `request_info` decision.
  - `latest_verification_id` on the resident detail; `history` in the save reply.
  - Demo residents in Tawad and Bacolod.
- **Casing shim:** body keys are now normalised camelCase → snake_case at nested object levels too, with the same rule as the top level.
- **Auth port:** `pruneRefreshTokens(now, spentBefore)`. **Jobs:** daily `auth.sessions.sweep` (setting `auth_sessions_sweep`).
- **Data:** `verification_submissions.info_request` / `response` (optional). `family_members` gains `household_id` and `linked_account_id` indexes. New notification template `verification.info_requested` (13 templates). `SEX_VALUES` is the shared sex enum.
- **Seed:** eight synthetic portal E2E residents (`MM-RES-2024-91xx`) with two households and two duplicate pairs. Demo counts change: 11 citizens, 7 open verifications.
- **Tests:** 531 → 553.

## 1.1.0 — auth sessions and portal access (4 Oct 2026, branch `feat/v1.1-auth-session`)

**Contract:** additive only (see `docs/api-changelog.md` 1.1.0). There are six new auth/session operations (`/auth/sign-in`, `/auth/otp/start`, `/auth/refresh`, `/auth/sign-out`, `DELETE /devices`, `GET /auth/methods`) and three role operations (`POST/PATCH/DELETE /staff/roles`). There are also new optional fields and parameters (`refresh_token`/`session_id` on token responses, `?include=access`, `expected_version`). `docs/openapi-v1.0.0.json` stays as the permanent 1.0.0 baseline, and the freeze test now also guards 2xx response fields.

- **Mobile:** adopt `/auth/sign-in`, store and rotate the refresh token, call `/auth/sign-out` and `DELETE /devices` on sign-out (details in `docs/mobile-contract-gaps.md` row 57).
- **Portal:** `?include=access` replaces the per-user calls, roles can be created, edited and deleted, and `X-View-As` passes CORS.
- **Auth port:** `refresh`, `sessionOfRefreshToken` and `revokeSession`. `VerifiedToken.sessionId/tokenId` and `IssuedToken.refreshToken/sessionId`.
- **Data:** new collections `auth_revocations` (session denylist) and `mock_refresh_tokens` (hashed). `devices.session_id`, `roles.built_in/customized_at`.
- **Config:** `AUTH_REFRESH_TTL_S` (30 days), `RATE_LIMIT_AUTH_IP_PER_MIN` (120). `RATE_LIMIT_AUTH_PER_MIN` now applies per identifier.
- **Tests:** 503 → 531.

## 1.0.1 — v1 review sweep (4 Oct 2026, branch `refactor/v1-review-sweep`)

**Contract:** none. `docs/openapi-v1.json` regenerates identical and the v1 freeze test passes. Mobile app: not
affected. Admin Portal: no shape change; staff-visible behaviour notes are listed in `docs/api-changelog.md` 1.0.1
(chunked broadcast send that can be cancelled part-way, advisory/opt-in notices written by jobs, delivery-log
barangay recorded at push time and newest-id tie order, register-time duplicate check on indexed candidates).

**Data layer and hot paths**
- Indexed memory/file engine: per-unit-of-work row deltas, lazily built hash and sorted indexes, O(1) unique checks,
  revision counters. New port methods `find`, `countBy`, `project`, `DataStore.revision`; indexes declared on 34
  collections. Contract suite extended (indexed vs unindexed parity, unique keys inside a unit of work, revisions).
- Dashboard, work queue, CSV export, delivery log and broadcast stats read through indexes with the staff scope
  pushed down (`scopeIn`) instead of scanning whole collections; `/staff/search` caches its index per scope by revision.
- Broadcast fan-out and opt-in/advisory notices run as `broadcast.chunk` / `notify.fanout` jobs of ≤ 200 recipients.
- Duplicate scan uses blocking keys (normalised name + birthdate, mobile, email) instead of all pairs.
- `bench/hot-paths.ts` (`npm run bench`) with before/after results in `bench/results/`.

**Cleanup**
- Dead code removed (unused constants, helpers, barrel re-exports); ~200 internal-only symbols no longer exported;
  `knip.json` for `npx -y knip@5`.
- Boundaries: cross-module event handlers moved to `src/wiring/`; payment simulation via an optional port capability
  instead of `instanceof` on the mock adapter; shared schemas moved to their owning module;
  `test/unit/architecture.test.ts` enforces the rules.
- Shared helpers: `lib/pagination`, `lib/objects.definedOnly`, `lib/time`, `lib/casing`, `rethrowAuthError`,
  `assertAudienceInScope`.
- Errors: no swallowed errors (household lookup, replay races, CSV export failures), each 5xx logged once.

**Tests:** 477 → 503.
