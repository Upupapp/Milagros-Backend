# Milagros Backend API changelog

The contract is `docs/openapi-v1.json` (OpenAPI 3.1, generated from the zod route schemas). `test/routes/api-freeze.test.ts` fails if a v1 operation is removed or renamed, a documented status code disappears, or an optional input becomes required. Additive changes are allowed: run `npm run openapi:freeze`, then add a line here.

## Unreleased: "Prefer not to say", 4Ps member since, and names in the Households files (2 Jan 2027)

- **Sex.** Staff can save `Prefer not` (shown as "Prefer not to say"), as the app does: `POST` and `PATCH /staff/residents`, the
  household member addresses, `GET /staff/registry/people?sex=Prefer not` and the residents import. `not_recorded` is only for an
  empty one. Births, the list of the dead, injured and missing, and the official request forms still take Male or Female.
- **Changed:** tables by sex have one column "Not stated" for both, never counted as female, with a line that says who is in it
  ("Not stated: 5 not recorded yet, 2 prefer not to say."). `GET /staff/resident-analytics` gives that line as
  `demographics.data.not_stated` (new, null when nobody is in the column); it has numbers only where small counts may be shown.
- `GET /staff/evacuee-profiling/centres/:id/summary`: `not_classified.prefer_not_to_say` (new) is how many of `unknown_sex` chose it.
- **4Ps member since:** `four_ps_since` (new, optional) on `PATCH /citizen/profile` (in `personal`), `POST` and
  `PATCH /staff/residents` and every household member address. Answers carry it as `fourPsSince` where the other fields are in
  camelCase (the app, one resident), else as `four_ps_since`. "YYYY" or "YYYY-MM", from 2008 to this month, else 400
  `VALIDATION_FAILED` ("4Ps started in 2008. Check the year.", "This month has not come yet."). It is kept only while the 4Ps
  mark is on, and cleared with it.
- `GET /staff/registry/exports/people` ends with the new column "4Ps member since". The residents import has it right after
  "4Ps", a field of the new kind `month`.
- `GET /staff/registry/exports/households` names everyone who lives there, as many as "Members": the CSV in a new last column
  "Names of members", the PDF in "Who lives there" beside the household. Water, toilet, electricity, internet and income are
  in the CSV only.
- The residents import takes a date under "4Ps member since" as Yes where "4Ps" is empty or not in the file (a "No" is still asked
  about), and asks about a whole day of this year, such as 2027-03-19: Excel makes that of "Mar 19", typed for March 2019.
- **Names in any order, also without the middle name or with a comma** ("Quiambao, Perlita"), now in these searches too: the
  verification list, resident IDs, Release & pickup, payouts, relief requests, who sent an incident report, `q` of
  `GET /staff/payments` (its `unpaid_requests` too) and `GET /staff/delivery-log`, and `GET /staff/privacy-requests/residents`.
- **Changed: somebody listed in another household is counted there only.** Everybody staff add, or who opens the household page in
  the app, has a household of their own. While it is empty (no members, no other family) and its owner is linked as a member of
  another household in the same barangay, these leave it out: `GET /staff/households`, `households` of
  `GET /staff/resident-analytics`, and the Households files. `GET /staff/registry/people` gives the household they live in and
  their relationship there, and `householdId` of `GET /staff/residents/:id` is that household. The number of people is the same.
  `GET /staff/disasters/:id/affected` counts one family where a report names both. Nothing is stored: unlinked, or with somebody
  listed in it, their own household is in the lists again.

## Unreleased: combine two households into one (2 Jan 2027)

- `GET /staff/households?q=` also finds a household by any member who lives there (name or resident number); `found_member` names
  that member, null when the family name or the head matched.
- `StaffHousehold`: `head.uses_app` and `members[].uses_app` say whether that person signs in to the app.
- **New:** `GET /staff/households/:id/combine?with=<household id>&head=<account id, optional>` says what it would do and changes
  nothing: both households, who joins (and who is listed in both), the families listed by name only, everything that stops it
  (`blocks`), what staff should know (`warnings`), and `seen`. It is written in the audit log as `household.combine_view`.
- **New:** `POST /staff/households/:id/combine` with `{ other_id, head_account_id, seen, people, remove_named }`. The household of
  the chosen head stays and is the answer, so its id can differ from the one in the address. Everybody of the other one moves in
  with the id they have, and its head joins as a member linked to their own account. Both heads get a notice in the app. Needs
  Edit on Households, for both. The same save sent again by the same person answers 200 and writes nothing.
- **New codes (409)**, each with a sentence that says what has to happen first: `COMBINE_SAME_HOUSEHOLD`, `COMBINE_OTHER_BARANGAY`,
  `COMBINE_HEAD_UNAVAILABLE`, `COMBINE_HEAD_LEAVING`, `COMBINE_DUPLICATE`, `COMBINE_INSIDE_CENTER`, `COMBINE_RELIEF_OPEN`,
  `COMBINE_RELIEF_LIST` (either family), `COMBINE_UPDATE_WAITING`, and `OTHER_FAMILIES_LIMIT`. Known ones are used too:
  `ALREADY_LINKED`, `MEMBER_LIMIT`, `MEMBER_EXISTS`, `VERSION_CONFLICT`.
- A head whose account was closed at their own request can't be the head (`available` and `uses_app` are false), but their household
  can be the one that closes. Who still waits for that answer can't be chosen as the head: `COMBINE_HEAD_LEAVING`.
- **The household that closes** keeps its records, and leaves every list, count, picker and export. `GET /staff/households/:id` opens
  the one that stays, with `combined` (new, only when there are any): `{ household_id, family_name, head_name, head_account_id, at }`.
  It opens again by itself when its former head is removed from, or unlinked in, the household that stays.
- **New code `HOUSEHOLD_COMBINED` (409)**, with `{ household_id, family_id }` of the one that stays in `details`, for every change of a
  closed household or its family: the staff and the citizen household addresses, care needs, check-in, relief lists and requests.
  Saving changed house details or the family name too (`PUT /citizen/household`, `PATCH /citizen/profile`); the same details sent back
  as they were shown, and all personal information, still save.
- **Relief in the app, for the former head:** `GET /citizen/relief-intake-context` gives the reasons `HOUSEHOLD_COMBINED` and then
  `INTAKE_FAMILY_UNAVAILABLE`, and `GET /citizen/relief-eligibility` no programs. Sending a request stays 409 `INTAKE_FAMILY_UNAVAILABLE`,
  now with `details.reason` `HOUSEHOLD_COMBINED`.
- **Help in a center:** the former head who is inside with the other family asks from there and reads only their own requests
  (`/citizen/own-evacuation/assistance` and `/assistance-requests`).
- A relief list made from damage reports takes the family that the people of a combined one are in now, once.
- **Duplicate accounts:** "Same person" follows a combined household. The second account's line there goes to the account that is kept,
  whose own empty household is then combined into the same one. New code `KEPT_HOUSEHOLD_FIRST` (409, `details.household_id`) says what
  has to be done first when that household isn't empty, or the person is listed in two households.
- `GET /citizen/household` for the former head: their own household, without members, and the other family as one line in
  `otherFamilies`. Their own evacuation status also finds the stay they have with the other family.
- `GET /staff/households` has `purok` (new) on each row: purok or sitio, empty when not recorded.

## Unreleased: the People and Sakuna overview files read as reports (30 Dec 2026)

The same addresses and rights. One figure is counted another way, and one filter takes one more value.

- **Changed:** `GET /staff/sakuna-analytics/summary` with `barangay_id`: `relief` counts what the families of that barangay
  were given, from any warehouse the caller may see. It counted only warehouses standing in the barangay, so a barangay served
  from the municipal warehouse read 0. `pending_review` counts that barangay's waiting requests instead of null
  `NOT_BY_BARANGAY`. `stock` is still by the warehouse's own barangay. The overview file follows.
- `GET /staff/overview-exports/sakuna` takes `event_id=none`, as the page's own addresses do.
- `GET /staff/overview-exports/sakuna` and `/residents` wrote every stored field, with ids, codes and one row per day. The PDF
  and the Word file now print short tables (Summary, Active incidents, Evacuation centers, Relief handed out by barangay and so
  on). The spreadsheet has the same tables, and all other figures in words on one last sheet, "Every figure".
- What a reader has to know stands in the header as "Please note: …": which figures each chosen filter reaches (a barangay does
  not narrow the advisories, a disaster not the centers and the stock), and that stock counts are not final until the LGU
  confirms them. A list that stops at its limit says "(first 20 of 23)".
- Relief files say "hand-outs" for `releases`, as the pages do. Why a center's places are not counted is said in words.
- Sample rows are marked in the Sakuna files only while `TEST_DATA_LABELS` is `shown`.

## Unreleased: who can take the next step (28 Dec 2026)

- **New:** `GET /staff/who-can/:step/:id` and `GET /staff/who-can`: the staff who can take the step a record waits for, and who has
  which right on a page ([client-guide.md](client-guide.md), "Who can take the next step").
- **New staff notices:** a barangay update that was sent (`system`), a reviewed advisory (`advisories`) and a proposed incident closure
  (`sakuna`), each to whoever can approve it.
- The message of 403 `MISSING_ACTION` on a barangay update's decision names the Municipal Civil Registrar's Office for moves too.

- Who can handle, correct or hand out stock now names only people with a warehouse of their own, and who can decide a family's
  request only people with a relief program: without one the step is refused, for a Super Admin too.

## Unreleased: pages open faster on the file store (29 Dec 2026)

No change to the API. Every look at people's data is written in the audit log, and the file store (staging) wrote the whole log again
each time: 0.5 to 1 second for one read. New lines now go to `audit_log.added.ndjson`, and into `audit_log.json` when the server closes.
**Back up the whole data folder**, not only `*.json`: while the server runs, the newest lines are in the second file.

## Unreleased: names are found by any of their words (28 Dec 2026)

Searches by a person's or family's name (registry, residents, families, evacuees and the check-in, duplicates, barangay updates,
communities of an advisory, requests) take the words in any order and without the middle name: `q=Keith Rosero` finds
"Keith Santiago Rosero Jr", and so does `q=Rosero, Keith`. Accents no longer matter. What was found before is still found.

## Unreleased: a picture of a video (28 Dec 2026)

- **New:** `GET /public-files/:id/poster`, no token: a JPEG of a published video. 404 when none can be made, 503 while the server
  cannot make one now. `media` and `gallery` of a post carry its path as `poster` (new, optional, videos only).

## Unreleased: withdrawing an approval, and file size limits by type (28 Dec 2026)

- **Withdraw approval:** on a request that is Approved or Mark to Release, the step to `Rejected` is labelled `Withdraw approval`
  instead of `Reject`. The transition, the rights, the reason and the appeal are the same, and the status stays `Rejected`. That it
  had been approved is read from the history: the last `Rejected` follows `Approved` or `Mark to Release`. The resident's notice
  (still `request.rejected`) is titled "Approval withdrawn", and the staff notice of its appeal "Appeal on an approval you withdrew".
- **Limits by type:** a video can be 25 MB (`post_media` was 50, `command_citizen_evidence` and `command_staff_evidence` were 10).
  `id_scan`, `selfie`, `wallet_front` and `wallet_back` (were 8) and `profile_photo` (was 5) can be 10 MB, and so can a picture in
  `post_media` (was 50). PDF and Word are unchanged. `details.max_bytes` of 413 `FILE_TOO_LARGE` is the limit of the file's own type.
- **Command media policy:** new `video.per_file_bytes`; `total_bytes` is 75 MB for a resident and 125 MB for staff (were 30 and 50).

## Unreleased: virus scan of uploads, and a notice about an appeal (28 Dec 2026)

- **Uploads:** with a scanner set up (`FILE_SCAN`, off by default; [file-scan.md](file-scan.md)) `POST /files`, a center original's
  transfer and `POST /staff/imports/:kind/parse` can answer 422 `FILE_INFECTED`, 422 `FILE_NOT_CHECKED` or 503
  `FILE_SCAN_UNAVAILABLE`. Nothing is stored then. `scan_status` is `clean` on a scanned file; `malware_scan` in the command
  media policy and `scan_status` in a center original's limits are `metadefender` instead of `skipped`.
- **Staff notices:** new category `requests` (also in `counts`). An appeal on a request tells the person who rejected it, for
  information. Not a Super Admin, who may decide it, and not the person who recorded it at the counter.

## Unreleased: "Prepared by" on registry reports (28 Dec 2026)

`GET /staff/registry/reports/population-summary`: the position under "Prepared by" is the signed-in person's role title,
also for one barangay (it was always "Barangay Secretary"). It is empty when `prepared_by` names someone else, for the
Super Admin and for an account without a role. "Records Officer" is no longer filled in.

## Unreleased: advisories go out first, the follow-up after (28 Dec 2026)

Owner, 28 Dec 2026: a warning no longer waits for the follow-up form.

- **`POST /staff/alert-advisories/{id}/publish`** no longer answers 409 `COVERAGE_FOLLOWUP_REQUIRED`. Every other check stays: the review,
  another person's approval, the audience's source list, the issue and expiry times.
- **`followup_needed`** (new, in every advisory bundle): `[{ community_id, residents }]`, the communities the advisory doesn't fully reach that
  have no current follow-up (for this wording, open, not overdue, with an owner who can see it). Before publishing it is what will still be to
  do. Once published it is what is still to do: it stays until `POST …/followup` is sent for that community. Empty when the advisory is
  withdrawn, replaced or expired. A client can tell by this field that the server publishes first.
- `advisory.publication.followup_needed` (new, optional) keeps the same list on the record, so lists of advisories have it too. The publish line
  of the history names the communities.
- `audience.communities[].not_reached` (new): the residents a follow-up there is for, each once.

## Unreleased: relief wording (28 Dec 2026)

- **`allowance_text`** (`GET /citizen/relief-eligibility`, and `allowance` of `GET /staff/relief-operations/:id/decision`) says the days that
  count for that family now. While it stays in an evacuation center and the rule has a shorter period there, the resident reads "Your
  family gets 1 pack of Family food pack every 3 days while you stay in an evacuation center", and staff "This family gets … every 3 days
  while it stays in an evacuation center (every 7 days elsewhere)". Everybody else reads "Each family gets … every 7 days", as before.
  No field changed: `period_days` and `in_evacuation_centre` mean what they did.
- An amount of 1 reads "1 pack", also where the office wrote the unit as "packs".

## Unreleased: the last approved readiness counts until the next one is approved (28 Dec 2026)

Sending the readiness of an open center again refused every next family at the door (409 `ARRIVAL_APPROVAL_REQUIRED`) until another
person approved it.

- **The last approval stays in force** while a newer version of the readiness is a draft, waits for approval or was returned: check-in,
  moves into the center, the dashboards and the reports go on. The next approval takes its place. A center that was never approved
  stays closed.
- **The newest version can only make it stricter**, also when it was returned: the lowest limits and the earliest `expires` count, a room
  it leaves out or says isn't ready takes nobody new, and help it says a room doesn't give isn't promised (a room that isn't accessible
  isn't for people who need help either). A room with more people than such a lowered limit takes nobody new; the other rooms go on.
- **It still ends** when the profile or the setup changes (`ARRIVAL_SOURCE_CHANGED`, as before), with its dates (`SOURCE_ENDED`), when
  its evidence runs out (`EVIDENCE_NOT_CURRENT`), and once any newer version said the center isn't ready (`ready: no`,
  `CENTRE_FACTS_UNKNOWN_OR_NOT_READY`). Sending that version again or returning it doesn't bring it back; only a new approval does.
- **`GET /staff/centre-readiness/{id}`:** `in_force` (new, optional) holds that approval with its numbers as they count now; null when
  there is none or without "View readiness private". `newer_reasons` (new, optional) says what the newer version still lacks.
  `applicability.reasons` is only about whether anyone can be checked in.
- **Staff without "View readiness private"** now also get `EXPLICIT_MDRRMO_APPROVAL_REQUIRED` at a center whose approval has ended (its
  date passed, its setup changed). Until now they got it only while a version was not approved.
- **`POST …/submit`** no longer refuses a draft because somebody was checked in or out since it was saved. A changed profile or setup
  still answers 409 `READINESS_BASIS_CHANGED`.
- **`POST …/material`** answers 422 `READINESS_ROOM_NOT_ACCESSIBLE` for a room that is ready for people who need help (`assisted: yes`)
  but not accessible. What was saved before stays as it is.
- The approver's notice says that check-in goes on until they decide.

## Unreleased: relief by list (27 Dec 2026)

In a disaster, families on a list that is approved once get their pack at a counter, without a request in the app.

- **New:** `GET` and `POST /staff/relief-cycles/:id/lists` (a draft from the families inside a center now, those named in an approved
  damage report of the disaster, or empty), `GET /staff/relief-lists/:id`, `POST …/approve`, `…/discard`, `…/families`,
  `…/find-by-id-card`; `GET /staff/relief-list-families/:id` (what the family can get now), `POST …/hand-out`, `…/remove`; and
  `POST /staff/relief-list-handouts/:id/undo`, on the same day only.
- **Rights, all of them existing ones on Relief & logistics:** Request relief or Approve relief makes a draft; Approve relief, for that
  program and for the whole municipality, approves it; Distribute relief hands out, from a batch in one's own warehouses.
- The operation must belong to a disaster that has not ended and be open. A list takes over the program's published allowance; when
  staff stop that allowance, nothing more is handed out from the list (409 `RELIEF_LIST_STOPPED`).
- A hand-out is written down as a received pack, so every other check counts it: the same family gets no second pack by request, and a
  family with an approved pack waiting gets that one (409 `RELIEF_LIST_NOT_NOW`). `by_list` (new, optional) marks such a pack in a
  family's past packs. A family waits on one list per program and operation at a time.
- A list holds up to 1,000 families and keeps no names.
- An operation's plan (`GET …/plan`) counts packs handed out by list for the family's barangay; `served_family_ids` names the families
  that got one, so they can be counted together with those served by request.

## Unreleased: the dead, injured and missing people of a disaster (27 Dec 2026)

- **New:** `GET` and `POST /staff/disasters/:id/casualties`, `PATCH /staff/casualties/:id`, `POST …/check` (`confirm` or `return` with a
  reason), `POST …/take-off` (`found_alive` or `mistake`), `GET …/history`, and `POST /staff/disasters/:id/casualty-lists`, which freezes
  the checked people as a numbered list. The body names the three totals the approver saw (else 409 `CASUALTY_LIST_CHANGED`).
- **Rights on Reports & executive:** Record casualties, Approve casualty list and View casualty names (MDRRMO; approving is the head's),
  Check dead and injured (Municipal Health Officer), Certify missing people (MSWDO head). Ruling `casualty_list` gives them to today's
  holders at the next start. Nobody checks a person they recorded or changed last (403 `CASUALTY_SELF_CHECK`).
- Everybody who opens a disaster sees the counts; names, ages and what happened only with one of these rights, and barangay staff only
  their own barangay's people.
- `figures.casualties` (new, nullable) on a disaster, and `casualties` (new, optional) in a SitRep's content and files: the numbers of the
  list approved last, and how many entries still wait.

## Unreleased: people a team took may be at several places (27 Dec 2026)

- **`POST /staff/command-incidents/:id/closure`: `closure.arrival_places`** (new, optional; 1 to 20 lines of `place` and `people`) takes the
  place of `expected_admission_revision` when people were taken in more than one trip, to several places, or to a place that checks nobody
  in. The closure then needs no center's check-in.
- **`POST /staff/command-incidents/:id/review`:** approving such a closure needs `arrival_places_attested: true` (else 409
  `ARRIVAL_PLACES_REVIEW_REQUIRED`) and, as before, another person with an MDRRMO assignment.
- `by_places` (new) on `GET …/admission` is true from this version on. The resident's own report no longer waits for a check-in once such a
  closure is approved.

## Unreleased: the barangay sends the first damage report (27 Dec 2026)

- **Roles:** the Punong Barangay and the Barangay Secretary get View, Edit assessment and Submit assessment on Damage & needs, in their
  own barangay (ruling `barangay_first_damage_report`; holders are brought up to it at the next start). Staff limited to a barangay need
  no office: without one they work with the reports of their barangays, and `GET /staff/damage-context` offers the MDRRMO only.
- **A report given by phone or radio needs no photo** ("Phone or radio call" ticked in `method`, no visit ticked) to be sent, approved and
  counted. Any other report still answers 409 `SUBMISSION_EVIDENCE_REQUIRED` without one.
- `photo_optional_by_phone` (new) on `GET /staff/damage-context` is true from this version on.
- **Notices:** a sent report tells whoever can approve it; a returned or approved one tells whoever sent it.

## Unreleased: help that was given stays on record (27 Dec 2026)

- **Data retention, assistance applications:** the daily clean-up no longer deletes an application whose help was given (Released or
  Completed). What the resident wrote and uploaded, its chat and the remarks go; who got which help and when stays, so the same help
  still answers 409 `TULONG_RECEIVED` and past years go on counting it. Rejected and cancelled ones are deleted as before. A resident
  whose account is deleted takes these records along too.
- `cleared_at` (new, optional) on a request says when that happened.

## Unreleased: a family is checked in without its head's date of birth (27 Dec 2026)

- **`POST /staff/residents`: `birthdate` may be null or left out by the check-in desk** (Register evacuees, Manage evacuation and View
  evacuee needs). The record has no date until staff add it, and the same name in that barangay answers 409 `ALREADY_IN_REGISTRY`.
  For everyone else it stays required (400 `VALIDATION_FAILED`, `/birthdate`).

## Unreleased: approved relief stands when the program changes (27 Dec 2026)

No new field.

- **A program's other slots, dates or conditions, and a new version of it, leave approved packs as they are.** They can be held,
  released and handed out, and the relief QR stays usable; before, each step answered `APPROVED_SOURCE_CHANGED` for good. Revoking the
  rule ("Stop giving relief now"), pausing or archiving the program stop them as before, and so does another office, item or unit.
  Requests that aren't approved yet still need the rule published again. A relief QR made before this version goes out of date once
  when the terms change; the family's app makes a new one.

## Unreleased: a new program reaches whoever has all of them (27 Dec 2026)

No new field.

- **`POST /staff/services/{key}/publish`, a program's first time:** staff and roles that hold every assistance program of the
  portal's own list get the new one by themselves, with the actions they have on all of them (MSWDO; the Mayor and the Auditor to
  look). Before, only its author did, with View and Approve. The audit entry's `access_given` names each of them, `roles_given` the
  roles. A later version gives nothing, so what the Super Admin took off stays off.

## Unreleased: who manages whose access, and viewing the portal as someone else is to look only (26 Dec 2026)

- **Viewing as someone else (`X-View-As`) is to look only.** Any request that is not a GET answers 403 `VIEW_AS_READ_ONLY`, except
  `POST /staff/view-as/{id}` (going on to another person). Before, a save went through and was logged under the real person.
- **The right to change access comes from the Super Admin only.** Whoever may Grant on Permissions still gives everything else they
  could give; adding Grant or Revoke on Permissions for someone who doesn't have it answers 403 `ACCESS_RIGHT_SUPER_ADMIN_ONLY`.
  Whoever holds it already keeps it when something else of theirs is changed. The same for a role that would hold it.
- **Staff limited to some barangays manage only the staff of these barangays.** Another person, or barangays beyond their own, answers
  403 `STAFF_OUT_OF_SCOPE`. An account they make without naming barangays is for their own barangays, no longer for the whole LGU. They give
  roles, and change none: a role is for the whole municipality (the same code).
- **A Super Admin may turn another Super Admin's account off and on** (`PATCH /staff/users/{id}` with only `disabled`). Never their
  own, and nothing else of it: that stays 403 `SUPER_ADMIN_IMMUTABLE`.
- `AdminUser.last_in_at` (new, optional): when they were last in the portal, kept at sign-in and with every new access token. Only for
  whoever may Grant or Revoke on Permissions; null means not since this is recorded.

## Unreleased: a reminder date stops nothing, and a corrected phone number keeps a center open (26 Dec 2026)

No new field.

- **Relief: `provenance.expires_at` ("Check again by") of an item, a warehouse or an operation is a reminder.** A request can be
  matched, approved, held and handed out after that day; before, each step answered `RELIEF_SOURCE_NOT_CURRENT`,
  `MAPPING_OR_PUBLICATION_CHANGED` or `APPROVED_SOURCE_CHANGED`. Saving a record still needs a later day (422
  `RELIEF_SOURCE_NOT_CURRENT`). The operation's own dates, and the expiry date of the goods, stop as they did.
- **`PATCH /staff/centre-profiles/{id}` keeps `content_revision`** when only the name, `manager`, `contact`, `source_evidence` or the
  map pin changes, so the setup stays linked and the readiness approval stays in force. Another barangay, address, number of people,
  status or help offered raises it as before. Sharing with residents still ends with every edit.

## Unreleased: a forgotten password, and the first password of a staff member (26 Dec 2026)

Off by default with Firebase: nothing changes until `FIREBASE_PASSWORD_RESET=on` (`docs/production.md`).

- **`GET /auth/methods`** gains `password_reset` (a resident can change a forgotten password with a code) and `staff_password_link`
  (staff can get a link by email; it needs a mail provider and `PORTAL_URL`). Offer each only when it is `true`.
- **A resident who forgot the password** proves the mobile number or the email on the account, as at sign-up:
  - by text: a phone session, then `POST /auth/password-reset/phone`. 404 `NO_ACCOUNT_FOR_NUMBER` when no account has verified it.
  - by email: `POST /auth/password-reset/email-code`, then `/email-code/verify`. It answers the same whether or not an account has
    the address.
  Each gives a `reset_token` for 15 minutes; `POST /auth/password-reset` sets the new password with it and ends every session.
  A token works once: 400 `RESET_USED`, `RESET_EXPIRED` or `RESET_INVALID`. Staff accounts get no code of their own.
- **New staff, or staff who forgot theirs**, ask the Super Admin (never for their own account):
  - `POST /staff/users/{id}/password-link` emails a link that works once, for 24 hours. 409 `NO_MAILBOX`, 503 `MAIL_UNAVAILABLE`.
  - `POST /staff/users/{id}/one-time-password` answers a password to read out, shown once, for 24 hours. Not for another Super
    Admin: 409 `SUPER_ADMIN_LINK_ONLY`.
- **403 `PASSWORD_CHANGE_REQUIRED`** on every staff call of somebody who signed in with a one-time password, until
  `POST /staff/me/password` has set their own. After 24 hours that call answers `ONE_TIME_PASSWORD_EXPIRED`.
- Both are in the audit log, without the password, the link or the code.

## Unreleased: relief with one role, a family's needs at a center, and new families at the door (26 Dec 2026)

Answers only get one new field, and nothing an older portal or app sends is refused.

- **Relief from the approval to the hand-out** no longer asks for View and Approve on the program in Tulong. "Approve relief" or
  "Release relief", the assignment to the program, its office and the warehouse are what count. So a ready-made MDRRMO role can
  do all of it. Publishing and changing a program's allowance still needs View and Approve on that program.
- **What one person inside needs no longer stops a whole center.** `PERSON_SUPPORT_UNAVAILABLE` and `PERSON_NEEDS_UNKNOWN` left
  `applicability.blockers` and are in the new `applicability.attention`. Whoever arrives or is moved is still checked against
  their own room: that check-in answers what it did before.
- **Families that are not on record yet.** Whoever checks families in (Evacuee monitoring with View, View evacuee needs, Register
  evacuees and Manage evacuation) may use `POST /staff/residents`; `GET /staff/households/{id}` and its `POST …/members` for a
  family that staff added in the last 24 hours and that has no sign-in (no linked members); and `GET` and `PATCH
  /staff/families/{id}/vulnerability`, of which they write only `members`. Their barangays count as everywhere else, and none of it
  works while looking at the portal as someone else.

## Unreleased: an Official Receipt number is used once (27 Dec 2026)

409 `OR_NUMBER_USED` now also answers when the other payment is the same resident's, and `OR 1234567`, `1234-567` and `1234567`
count as one number. A barangay's own receipts stay a series of their own. Payments already recorded are not changed.

## Unreleased: a Super Admin may decide any appeal (27 Dec 2026)

No new field or call. For a Super Admin, `steps[].blocked` of an open appeal is empty and the decision is accepted, also when they
rejected the request themselves. Everyone else still gets 409 `STEP_BLOCKED`, and so does a Super Admin viewing as them.

## Unreleased: Year / Grade Level is a choice (27 Dec 2026)

The question `year_or_grade_level` of `tulong_educational` is `select` with 17 options (Grade 1 to 12, 1st to 5th Year College).
`POST /citizen/requests` answers 400 `FORM_INVALID` to any other text. An older app shows the choices, as it draws the form it is
sent. Requests already filed keep what was written.

## Unreleased: the Civil Registrar approves moves, no planning office roles (27 Dec 2026)

No new field, call or migration. `POST /staff/barangay-updates/{id}/decision` still needs Approve moves for a move; the roles
`civil-registrar` and `civil-registrar-staff` hold it now. `GET /staff/roles` no longer lists `mpdc` and `mpdc-staff`, unless
somebody still holds one: it then stays until that person has another role. The office stays in the lists of offices.

## Unreleased: Balita replies, LGU comments, shares, videos and documents (26 Dec 2026)

Only new fields and new calls; what an older app or portal sends still works.

- **A comment takes as many replies as staff write.** `POST /staff/comments/{id}/replies`, `PUT` and `DELETE
  /staff/comments/{id}/replies/{replyId}`. Comments answer `replies[]`, oldest first, to residents and to staff. `reply`
  stays and is the first one; `PUT` and `DELETE /staff/comments/{id}/reply` still work, on the first one.
- **The LGU comments on a post itself.** `POST /staff/posts/{id}/comments`, and `PUT` and `DELETE /staff/comments/{id}` for
  those comments only (409 `NOT_LGU_COMMENT` for a resident's). Residents see them with `official: true`, from the post's
  source; staff see `by_lgu`, `edited_by` and `edited_at`.
- **Replies count as comments** in `commentTotal`, `comment_count`, the Balita summary and the export.
- **Shares are counted.** `POST /posts/{id}/share` for a signed-in resident; `shares` is the real number and staff posts have
  `share_count`.
- **Posts take videos (MP4) and documents (PDF, Word .docx)**, up to 50 MB each and 10 files in all with the photos. Documents
  are in `documents[]`, never in `media` or `gallery`. `GET /public-files/{id}` answers `Range` with 206 (or 416), so a
  video can be played before all of it is there.

## Unreleased: duplicate accounts, what goes over to the account that is kept (26 Dec 2026)

No new field and no migration. `POST /staff/duplicates/{id}/resolve` takes and answers what it did before.

- **A record that staff made (nobody signs in with it) hands over its past Tulong records** when it is settled as `same`, each with its
  payout, also without `merge_requests`. The kept account then answers 409 `TULONG_RECEIVED` to the same program. A past record
  keeps its barangay. Requests that a second sign-up sent itself still move only with `merge_requests`.
- **Everything goes to the account that is really kept.** When the first account was itself settled as somebody's second one, that
  is the first account of the other pair; the history names it. New 409 `FIRST_PAIR_OPEN` (`details.ref`) while a pair that asks
  whether the first account is a second one is still open. `FIRST_ACCOUNT_DELETED` also when the account kept there was deleted
  at the resident's request. New 409 `SECOND_ACCOUNT_KEPT` when the second account is the one that is kept already.
- **Family members listed on both records** keep the sector marks, numbers and other details of both, and the link to their own
  account (not while they are inside a center). A note under "Not sure" in the care needs is no longer lost.
- **Care needs** are copied only when the name and the birth date of both records are the same. If they are not, the history says
  so. The other families of the house come over once.
- **`reopen` takes nothing back, and the history says so**; it was silent. With `different` or `reopen`, a block that another pair
  set stays on the second account, and the history names that pair.
- **The resident import and `POST /staff/residents`** no longer stop at a record that was settled as a copy: the household joins the
  account that was kept, and `ALREADY_IN_REGISTRY` names its number.
- **`GET /staff/settings/barangays`** counts somebody whose two accounts were settled as `same` once, in `residents` and in
  `residents_in_app`, as `GET /staff/registry/people` does.

## Unreleased: data retention deletes safely, and can be counted and stopped (26 Dec 2026)

Answers only get new fields, and what an older portal sends still works.

- **What a `delete` rule takes, and when.** The period runs from the day a record was finished (released, cancelled, rejected,
  decided, settled, closed), no longer from the day it was filed. A rejected request stays until its last day to appeal is
  over. A payment stays while money is owed back, while it is not matched with the bank and while its request is open. A
  request stays as long as a payment for it is kept, because who paid, the receipt, its number and a refund are read through
  the request. A past record that staff imported counts from the day it came in. A day that can't be read never counts as
  over. A record's uploads go with it, also the replaced ones, unless another record or the resident's own documents use them.
- **Deletion requests** go by the same decision. What had to stay is looked at again in every daily clean-up: `erasure.kept`
  gets shorter, `erasure.erased` goes up, `history` gets a line by `System`, and once nothing holds the profile back any more
  it is cleared and `erasure.profile_anonymised` turns true. `erasure.kept` also counts relief requests made in the app (in
  `relief_accountability`) and payouts of assistance (new, `payout_accountability`). The person record of a cleared profile
  is blanked ("Deleted Resident"), no longer deleted: the household still points at it.
- **`erasure.kept` names what no rule covers.** Four new lines, each with its count: `family_records` (the family, its members,
  the household and their care needs), `problem_reports`, `profile_changes` and `resident_id`. They were never deleted, and
  nothing said so. They don't hold the profile back, so they stay on the list after it is cleared. A request that was completed
  before gets them at the next daily clean-up, without a line in `history`; one whose profile was cleared before does not.
- **One family with a missing part** no longer stops `GET /staff/evacuation-family-identities` (it is counted in `unavailable`)
  and `GET /staff/household-vulnerabilities` (`head_display_name` "No longer on record").
- **The clean-up runs** once per day at midnight in Manila, or right after a start when that day's run is missing. Before, it
  first ran 24 hours after a start, so a server that was restarted every day never cleaned up. It works 20 seconds at a
  stretch at most. Then the other background work goes first, such as messages to phones, and it goes on 5 seconds later
  with the same numbers: `last_sweep.finished` is false until the night is done. A night in which something was deleted leaves
  one entry in the audit log (`retention.sweep`): how many of each kind, for how long that kind is kept and since when. No names.
- **`GET /staff/settings/retention`** also gives `safe_delete`: true when the server does all of the above. A portal offers
  `delete` only then. Each rule also gives `min_days`, `starts_at`, `previous` (see the next line), `total` and `oldest_at` (how
  many of these records there are today and when the oldest was filed; `total` is null for the audit log, which is not
  counted). `last_sweep` also gives `finished`, `kept_back`, `papers_deleted`, `papers_without_record` and `profiles_cleared`.
- **`PUT /staff/settings/retention/{record}`:** a new or shorter `delete` rule starts 7 days after it is saved (`starts_at`), and
  until then the rule in `previous` counts. 400 `RETENTION_PERIOD_TOO_SHORT` (with `details.min_days`) below 365 days, or 30 for
  `verification_documents`. `delete` on `audit_log` answers 400 `RETENTION_NOT_DELETED` (it was `VALIDATION_FAILED`). `archive`
  never did anything: it is still accepted, and saved and answered as `keep`. Two rules saved in the same moment are both
  kept. The audit entry is about that one rule, with its old and its new value: `entity_id` is `retention:<record>` (it was
  `retention`).
- **New `GET /staff/settings/retention/{record}/due?keep_days=`** (Edit, changes nothing): what the first clean-up after the
  start would take if this period were saved now, by the clean-up's own decision: `count`, `oldest_at` (the day the oldest of
  them was finished), `kept_back` (old enough, but staying for now), `kept_for_payment` (of these, the requests that stay
  only because their payment is still kept) and `starts_at`.
- **New `POST /staff/settings/retention/{record}/stop`** `{expected_version}` (Edit): takes back a rule that has not started, and
  the rule in `previous` is what it was. 409 `RETENTION_ALREADY_STARTED` when nothing waits.
- **Staff notices about a `delete` rule that is going to start** (category `system`, link `/settings/data-retention`): the Super
  Admins and everyone with Edit on Data retention get one when it is saved (not the person who saved it) or gets its day at
  the first clean-up, and one the day before it starts. Each says which records, how many as of that day, and from when.
- **A fee that was given back** goes on reading `refunded` on its request (`refund`) after the payment itself was deleted under
  its rule. It would have read as `due` again.
- **`attempt` of an ID check** is the highest number so far plus one (it was how many there are, plus one), because the first
  ones can be deleted now.
- **A rule saved by an older server** goes on: `archive` reads as `keep`, and a period below the smallest one counts as the
  smallest one. A `delete` rule, however old, starts 7 days after the first clean-up of this server, which runs right after its
  first start. Until then nothing is deleted under it, its number can be seen, and it can be stopped.
- **`GET /staff/settings/barangays`:** `scoped_staff` counts only staff who can sign in and whose work is limited to barangays;
  the others are counted once in the new `whole_lgu_staff`. Each barangay also gives `residents_in_app` (of its `residents`,
  the ones who can sign in to the app) and `evacuation_centers`.

## Unreleased: staff accounts, roles and access (26 Dec 2026)

One new route (`POST /staff/roles/{key}/reset`) and a few new fields. No migration, no new setting, nothing removed.

- **Programs the LGU made can be given to staff.** `GET /staff/access/catalog`: `item_groups` also list the programs and
  documents that were published here, each in its group, and `item_labels` has the name one has now (an archived one ends in
  "(archived)"). `PUT /staff/users/{id}/grants` and the role routes take them. Whoever publishes a new one gets View and
  Approve on it with the same save (audit `service.publish`, `after.access_given`), so read `GET /staff/me` again after
  publishing; anybody else has it only when somebody gives it. Publishing a new one needs what adding one needs, Approve on
  something in that section, also from the author of the draft: 403 `MISSING_ACTION`, and `can_publish` is false. Deleting it
  takes it off the people and roles that had it (audit `before.access`); its relief reviewers (`before.relief_reviewers`) and
  its application dates go with it, so one made later under the same name starts without them. One that has families' relief
  requests can't be deleted either: 409 `HAS_REQUESTS`.
- **Access to something that no longer exists** (a deleted program, a page that went) can't stop a change any more: it comes
  off with the next save of that person or role, without Revoke and without a notice.
- **Requests go back to the list** when whoever started them is turned off or deleted, or can't work on them any more (their
  access, role or barangays changed, or the staff step of the service): `claimed_by_user_id` and `claimed_by_name` are null
  again, and each request has a `request.unclaim` in the audit log with `after.because`: `account_off` or `access_changed`. What
  was left over from before goes back once, at the start of the server.
- **Somebody who left no longer blocks a colleague.** `POST /staff/centre-readiness/{id}/submit` tells the approvers who are
  still here (before: 404 when one was deleted). When nobody who was chosen can approve it (the account is off, the access
  changed, or they sent it themselves), the Super Admins get a notice to choose somebody else; whoever they choose hears that
  it waits. Who follows up a need is checked when a damage report is written or sent (an account that is turned off no longer
  counts), not when it is approved; 400 `INVALID_DAMAGE_CONTENT` then has `details: { field: "needs", need }`, its place in the
  list from 0. Approving a report with a need whose person has left since gives the people who write damage reports for its
  office a notice (nobody there: the Super Admins).
- **One title for one role,** whatever its capitals, accents and spaces. Creating, renaming and putting back answer 409
  `DUPLICATE` with `details: { field: "title" | "key", role: { key, title, deleted } }`; `POST /staff/roles/{key}/restore` can
  answer 409 now. Two long titles with the same first 60 letters get two keys.
- **A new title reaches the people who hold the role** (`role` of a staff account), at once, and at the start of the server for
  roles renamed earlier. What they can do stays, and so does a title of their own that the role never had.
- **Back to the built-in role.** New `POST /staff/roles/{key}/reset` `{expected_version?}`: a built-in role that was changed here
  goes back to how it came, which `shipped` on a role shows (null: not changed, or made here). Needs Grant, and Revoke when
  something comes off. The people who hold it keep what they can do. Deleting a built-in role and putting it back no longer
  marks it as changed (`customized_at`).
- **The same role once more** (`POST /staff/users/{id}/apply-role`) saves nothing and sends no notice.
- **Improvement plans.** `GET /staff/disaster-report-context` no longer offers deleted roles. A plan whose role was deleted or
  moved to another office since can still be saved and closed. Choosing a role that isn't in the list any more is 400
  `INVALID_ACCOUNTABLE_ROLE` (before: 404, or accepted).
- **Create staff account.** `GET /auth/methods` has `staff_accounts`: whether `POST /staff/users` can make a sign-in on this
  server (false with Firebase: 501 `NOT_SUPPORTED`). For a used email the 409 `DUPLICATE` has `details: { field: "email",
  account }`: `staff` (also one that is turned off), `deleted` (a staff account that was deleted) or `resident`. Names are kept
  and compared with one space between the words.
- **An account that is turned off** hears so on a server with Firebase too: 401 `ACCOUNT_DISABLED` instead of
  `INVALID_CREDENTIALS`, after the right password and in a session that was still open. A wrong password stays
  `INVALID_CREDENTIALS`.
- **Notices about access** name the pages and what changed ("You can now open Payments › Transactions. …"). Wording only.
- **Audit log.** A look at a person's emergency contacts (`GET /staff/coordination-access/{id}`) leaves no line any more; a
  change does.

## Unreleased: the test payment page on staging (26 Dec 2026)

- **`GET /dev/payment-checkouts/{providerRef}` and its `/complete`** are served outside production wherever `PAYMENTS=mock` and
  people can sign in, so staging with Firebase sign-in has them too. Before, "Open GCash/Maya" led to a 404 there, and a fee set after filing
  could only be paid in cash. The page says TEST PAYMENT ONLY and that no real money is charged. The other `/dev` routes,
  `POST /dev/payments/{id}/simulate` included, stay for local copies with demo sign-in only.
- **Document PDF:** the office is printed once, and a purpose that ends in a full stop gets no second one.

## Unreleased: the server's day on the portal (26 Dec 2026)

- **`Access-Control-Expose-Headers`** also names `Date`, on every answer. The portal goes by it for the day a disaster starts
  or ends, so a computer whose clock is wrong no longer offers a day the server refuses.

## Unreleased: the audit log answers who changed what, when (26 Dec 2026)

Everything below adds to `GET /staff/audit-log`; what was asked before gets the same entries in the same order, and old page
marks go on working. No migration, no setting, and nothing runs over the entries that are there already.

- **Days:** `from` and `to` (whole days in Manila, both included). 400 `VALIDATION_FAILED` on `to` when it is before `from`.
- **`kind`:** `looks` are entries that only say that somebody opened, listed or searched something, `changes` are all others.
  **`actor`:** `resident` (what residents did in the app) or `system` (what the system did by itself).
- **`entity`** takes several kinds with commas (at most 40).
- **One record, one history:** `related=1` with one `entity` and its `entity_id` (an id or a number) also gives what is filed
  under what belongs to it: for a resident the household, verifications, IDs and files, for a request its chat, payments and
  files. 400 on `entity_id` without them. **`number`** does the same for the record with that number, typed in any case: a
  resident, request, payment, incident, double account, privacy request, problem report, import or relief lot. No such number:
  no entries and `about` null.
- **The answer** has `filters`, the questions this server understands (an older one leaves it out), and `about`, the record that
  was asked for. **Each entry** has `record` (`entity`, `id`, `label`, `exists`, for a request `tab`), `resident` (`id`,
  `number`), `changed` (names of the fields that differ, on entries from now on) and `actor_role`. `label` is a number or a
  public name, never a resident's name. `ip` is always null now, and a resident's `actor_name` is always "Resident".
- **Short pages:** with `kind` or `actor=resident` one request looks through at most 5,000 entries, so a page can be short or
  empty while `next_cursor` is set. Only `next_cursor` null is the end.
- **Speed:** a page reads its own entries from the database. Until now every page read the whole log.
- **Private data:** on a record about a resident only what is named as harmless keeps its value (numbers, statuses, dates,
  amounts, LGU names), also in entries saved earlier: they are cleaned when they are sent. What staff wrote in their own words
  about a resident (a reason, remarks) goes only to people who may read every resident's record.
- **Filed under the record:** what residents change themselves (photo, signature, household, family members, needs,
  verification) and a record opened by its number now have the record's id in `entity_id`. A family member's change is filed
  under the household, with `member_id` in `after`. `program.window` is filed under the program's key.
- **New `service.window_close`** by the system when a program closes because its last day has passed, with `{to}` in `after`.
- **`GET /staff/request-chats?count_only=1`:** only `unread_total`, `items` is empty; leaves no line in the audit log.

## Unreleased: step 2 of a relief request can name an allowance that has to be published again (26 Dec 2026)

- **`GET /staff/relief-operations/{id}`:** each entry of `programs` also gives `eligibility`, the program as it is now.
  When its `service_version` or `window_version` differs from the publication's (`publication.material.eligibility`), the
  program changed after its allowance was published, and `POST …/mapping` answers 409 until the allowance is published again.
- **`POST /staff/relief-operations/{id}/mapping`** also takes a relief operation that is past its closing time and that nobody
  has closed yet, whatever its "check again by" day: only then can a request that was left over be declined. Nothing can be
  approved from it.

## Unreleased: a relief program archived or paused meanwhile is named (26 Dec 2026)

Codes only; what is allowed stays the same.

- **`GET /staff/relief-operations/{id}/decision`:** `evaluation.reasons` says `RELIEF_PROGRAM_ARCHIVED` or
  `RELIEF_PROGRAM_PAUSED` in place of `MAPPING_OR_PUBLICATION_CHANGED` when that is why nothing can be approved.
- **`GET /staff/relief-operations/{id}/physical`:** `approved.reasons` says `APPROVED_PROGRAM_ARCHIVED` or
  `APPROVED_PROGRAM_PAUSED` in place of `APPROVED_SOURCE_CHANGED`. An archived program's approval can still be cancelled.

## Unreleased: help asked in the app by a family in a center (25 Dec 2026)

One new route; nothing else changes, and nothing in the app.

- **New `GET /staff/evacuation-assistance-requests`.** What a family asks for on the app's evacuation screen
  (`POST /citizen/own-evacuation/assistance-requests`) showed only on that one family's page, so no one was told. This
  lists the requests that are still open, oldest first: `id`, `aggregate_id` (the family's evacuation record),
  `family_name`, `centre_names` (where its members are checked in now; empty when nobody is), `request` and `created_at`.
- **Open** means that the family was given no help in or after the minute it asked. No field is stored for it: recording
  assistance (`POST /staff/evacuation-families/{id}/assistance`) answers every request sent up to the time the help was
  given (`occurred_at`). Help given before a request is no answer to it, however late it is typed in, and neither is help
  that was already on record when the request was sent.
- **A family that went home** stays listed for 3 days after its last check-out, so somebody can still call it. After that,
  what it asked before that check-out is no longer listed, until someone of the family is inside a center or on the way to
  one again. Nothing is closed or changed: the family's page and the app go on showing its requests.
- **Who sees what:** whoever can open the family's page (View on Evacuee monitoring, its barangays, office and centers).
  A family whose page is refused, also because its household record has to be corrected first, is not listed.
- **Paging** as in the family list: `limit` 1 to 50 (default 25) and `cursor`. One call reads at most 2,000 requests, the
  answered ones too, so a page can be short or empty with `next_cursor` set: follow it until it is null.

## Unreleased: descriptions, comment replies, own password, privacy officer (26 Dec 2026)

- **Service descriptions.** The description of a Dokyu or Tulong service is filled in once with the text the app showed, where
  it was empty or still the seeded sample. What staff wrote, or emptied, stays. No change to the calls.
- **Reply to a comment.** New `PUT /staff/comments/{id}/reply` `{body, expected_version}` and
  `DELETE /staff/comments/{id}/reply?expected_version=` (Publish on Balita posts): one reply per comment. 409 `COMMENT_HIDDEN`,
  `POST_NOT_PUBLISHED`, `NO_REPLY` or `VERSION_CONFLICT`. Comments in the app have `reply` (`author` is the post's source, never a
  staff name) or null; staff comments have `version` and `reply` with who wrote and edited it. The writer of the comment gets one
  notice, `post.comment_replied`. The Balita summary has the replies.
- **Change my own password.** New `POST /staff/me/password` `{current_password, new_password}`: this session stays, the other ones
  are signed out (`sessions_ended`, `session_kept`). 400 `CURRENT_PASSWORD_WRONG` or `PASSWORD_SAME`; 403 `VIEW_AS_FORBIDDEN`; 501
  where the sign-in service cannot do it. `GET /auth/methods` has `password_change`. Migration `0022_password_sessions`.
- **Privacy officer.** New `GET` and `PUT /staff/privacy-settings` (Super Admin to change) and the public `GET /privacy-contact`:
  the Data Protection Officer's name, e-mail and phone, and whether the app takes requests. Off and empty until the LGU fills
  it in; 400 `OFFICER_DETAILS_REQUIRED` when it is turned on without all three. The resident calls work as before either way.
- **Privacy requests recorded by staff.** New `GET /staff/privacy-requests/residents?q=` and `POST /staff/privacy-requests`
  `{resident_id, type, details, received_via: email or counter}` (Reply). 409 `PRIVACY_REQUEST_OPEN` (with `ref` and `id`) or
  `ACCOUNT_CLOSED`. Requests have `received_via` (`app`, `email`, `counter`), and for staff `recorded_by`.
- **Copy of my data.** The zip has two more files: `chats.json` (the chats about the resident's requests and incident reports)
  and `payouts.json` (what was handed over for their applications). `profile.json` has two more parts: `family_members` and
  `care_needs`. They say that the office wrote or gave something, never who, and not which account a family member has.
- **Two help answers** (`GET /faq`) named statuses that no request has. "How do I know the status of my request?" now lists the
  real ones, and "What do Pending, Approved and Rejected mean?" became "What do Under Review, Approved and Rejected mean?".
  Where the first text is still stored it is replaced at the next start; an answer that staff changed stays as it is.

## Unreleased: fixes from the test of the other modules (25 Dec 2026)

- **My work queue.** `GET /staff/work-queue` takes `sort=newest`. Items have `waiting_for`: staff, or resident for a
  flagged request. New kinds, only for people who may decide them: `barangay_update` and `advisory_approval`. Blocked and
  closed accounts are left out (also of the verification queue's open list, its dashboard count and the Residents overview). `since` of a privacy
  request is its present step. The dashboard card "Waiting on staff" no longer counts requests waiting for the resident, and
  the older-app incident cards are left out at 0 for someone who can't view app incident reports.
- **Who has it.** The Municipal Information Officer, the Content editor and the Data Protection Officer get My work queue
  (ruling `support_work_queue`, once per environment). Whoever sent a barangay update gets a staff notice of the decision.
- **`GET /staff/search`** also finds payments, by payment, Official Receipt or request number, and incidents, by number,
  title or type. An incident's `link` is its own page (`/sakuna/command-and-response/incident/{id}`, or
  `/sakuna/incident-reports/{id}` for a report from an older app) and its `open` is null.
- **Work queue place.** `barangay` of an `advisory_approval` item is "Whole LGU" when the advisory is for the whole
  municipality. The `ref` of a `payment` item is its payment number, as before.
- **Mayor and Vice Mayor.** `GET /directory` and `/staff/directory/offices` read the head, head title and subtitle of the
  Mayor's and the Vice Mayor's offices from the official who is shown, so one change in Elected officials reaches both.
- **Resident record.** `GET /staff/residents/{id}` has `closed_at_request`: when a completed deletion request closed the
  account, else null.
- **Balita summary PDF.** The numbers beside a post have words: "2 comments · 1 like · 5 views".
- **Problem reports.** New `POST /citizen/problem-reports/{id}/messages` `{message}`: the resident writes back on a replied
  or closed report, which is New again; 409 `REPORT_WAITING` while it already waits. Reports have `messages[]` (from: you or
  office) and `can_write_back`; `replies[]` stays the staff replies only. Staff reports have `version`, and a reply takes
  `expected_version` (409 `VERSION_CONFLICT` when someone else answered first).
- **Privacy requests.** Decline also from Pending Review. The note on how identity was checked no longer goes to the resident,
  nor into their data copy. `counts` has one number per status. What a deletion kept has plain labels and reasons, and a
  verification still waiting is closed with the account.
- **FAQ.** 409 `DUPLICATE_QUESTION` for a question that already exists. A section that differs only in capitals joins the
  existing one. `counts` has Published and Draft. The two answers about files say JPG, PNG or PDF; staff edits are kept.
- **Directory.** `key` is optional when adding an office: it is made from the name. The hours text lists only the open days,
  as in "Mon, Tue, Thu · 7:00 AM – 6:00 PM".
- **Events.** `date_label` (staff) and `date` (app) are always made from `starts_on` and `ends_on`, also for stored events; a
  `date_label` sent is ignored. `GET /staff/events` takes `q` (title or venue). Residents marked Interested get one alert
  per save when a published, not finished event changes date, time or venue (`event.changed`) or is archived
  (`event.removed`), both linked `milagros://events/<id>`. The "New event" alert also says when and where.
- **Comments.** The active staff who can hide comments get a staff notice "New comments on <post title>", linked to the post,
  at most one unread per post.
- **Balita posts.** `sort=created` orders by the date each row shows: published date, else last change.
- **Categories.** Renaming to a name in use is 409 `DUPLICATE`, as adding is.
- **Refusals that name the field.** A wrong end date, a changed poster tab or welcome screen number, and a category name with
  no letters or numbers have `details: [{ path, message }]`, as other validation errors do.
- **Home banners.** `link` is an https address or an app screen: `milagros://` home, tulong, dokyu, balita, events,
  advisories or support (balita and events also with `/<id>`). Empty or null: nothing. Anything else is 400.
- **Audit log.** App content lines have `name` before and after, and an edit's `before` holds the words it started from.
  Publishing, scheduling and archiving a post or event has `title`; hiding a comment has `post_title`.
- **Message templates.** Each has `placeholders` (codes without braces) and `example` (the standard wording with sample
  values). Saving an unknown code is 400 `UNKNOWN_PLACEHOLDER`, naming it and the allowed ones.
- **Delivery log.** `total` counts every matching row. Items have `person` and `reference` (the request number), null
  unless the caller may open the resident registry; `q` finds a name or a whole request number, for the same staff (403
  otherwise), among the residents of their own barangays. Reading it leaves an audit row.

## Unreleased: last round of the full test (25 Dec 2026)

- **`other_refund`** in the request JSON (resident and staff), same fields as `refund`: the fee is paid, and another payment
  of the request is owed back or was given back. Null otherwise. `refund` is unchanged.
- **Waiting time in whole hours.** The sentences of the overviews and their files count true whole hours (3 h 45 min is
  3 hours) and whole days, as Release & pickup does. New: `hours_waiting` beside every `days_waiting`, and
  `oldest_waiting_hours` beside `oldest_waiting_days` (dashboard cards, Residents overview). The day fields are unchanged.
- **Double payments refunded before 25 Dec 2026.** An open request without a receipt reads paid when one of its payments is
  paid, not refunded, and exactly the current fee. Paying it again is 409 `ALREADY_PAID`. The receipt is stored at the
  next step staff take, or when that payment is refunded; the leftover pending payment then ends.

## Unreleased: round three of the full test (25 Dec 2026)

- **What cleared a flag.** `flaggedRequirements[]` has `cleared_by`: replacement (the resident sent or brought the
  correction), appeal (a granted appeal cleared it, nothing was replaced), or null while it is open. Older requests have it too.
- **Steps the office does itself** (an interview, a case study, a case assessment) have `answer`: office in
  `requirements[]` and `flaggedRequirements[]`. Flagging one is 400 `OFFICE_REQUIREMENT`. One flagged earlier no longer
  holds back the resident's resubmit, which clears it.
- **`GET /citizen/payments`** items have `refund_due`: true while that payment is owed back, also when another payment paid
  the request.
- **`refund` is read from the payments.** A refund made before the field existed reads as refunded, and money paid for a
  fee that was corrected reads as due while the current fee is unpaid, also when part of it was given back. While a receipt
  stands on a request that is not Rejected or Cancelled, `refund` speaks only of that receipt's payment.
- **Overview files (Dokyu, Tulong, Payments).** No "Not stored:" lines, and the summary says "ready for pickup". The figure
  sheets use plain names and no longer repeat lists of records, which have their own tables. "Started, not yet paid" is one
  table, one row per payment, with Official Receipt no. and Request.

## Unreleased: Dokyu and Tulong fixes from the full test (25 Dec 2026)

New fields and one new route; older portals and apps carry on, except for the refusals named here.

- **Amount released (Tulong).** Requests return `amount_released_centavos`, `amount_released` ("₱4,500.00") and
  `released_as` (Cash, Goods or Service), null until released.
- **Contact details from the form.** `form_fields` may hold applicantFullName, applicantBarangay, applicantPurok,
  applicantContact and applicantEmail (before: 400 FORM_INVALID). Staff read them as `contact` on the request, null when
  none were sent. A mobile number that is not a PH mobile is 400 FORM_INVALID, naming the field.
- **Typed requirements.** `requirements[]` (staff) and `flaggedRequirements[]` have `answer`: file or text. New
  `PUT /citizen/requests/{id}/details` `{requirement, purpose}` corrects what the resident typed while it is flagged.
- **Form answers.** A number below 0, and an average grade that is not 0 to 100, are 400 FORM_INVALID on that question.
- **Work queue.** `since` of a request is when its current step started. A request with an open appeal has the action
  "Decide the appeal", and is listed only for someone who may decide it. The dashboard card
  "Waiting on staff" counts the same. In the overviews, a note (a fee being set) no longer ends a stay in `days_in_stage`.
- **Services.** `closed_reason` in the catalog is worded for residents, with dates as "30 Dec 2026"; staff keep their
  wording. The fee text and `payment.amount` always agree, and "155" is saved as "₱155.00"; a fee that is no amount,
  Free or office-assessed is 400 `FEE_INVALID`. A window with 0 slots is 400 `WINDOW_INVALID`.
- **Walk-ins.** 400 `RECORD_DETAILS_REQUIRED` without `purpose` for a birth or death certificate; 409 `FEE_NOT_SET` for
  `pay_now` on a fee that is not set yet (before, the payment was dropped without a word).
- **Overviews.** `awaiting_release.items[]` has `amount_approved_centavos` (Tulong) and the payment rows have
  `or_number`. The Dokyu, Tulong and Payments files are in pesos and Manila time, with names and staff status words. Their
  PDF and Word files print short tables, and the spreadsheet has those tables and every figure row. The Payments file has
  one row per payment with its Official Receipt number (the newest 2,000).
- **Phone numbers in forms.** A question that asks for a contact, mobile, phone or landline number takes a complete PH mobile
  or landline; anything else is 400 FORM_INVALID on that question.
- **A replaced file** (`POST /citizen/requests/{id}/requirements/{flagId}/replace`) is also the resident's copy in
  `GET /citizen/master-file`, in place of the refused one.
- **Unpaid requests found by the cashier.** `GET /staff/payments` with `q` returns `unpaid_requests`: open requests with a fee
  to pay and no payment waiting (GCash or Maya chosen but never started). Record the cash with
  `POST /staff/requests/{id}/payment`, which also ends any open checkout. Empty without `q`.
- **Unpaid walk-ins** filed before the counter payment existed read as Onsite, with `payment_instructions`.
- **Late online payments.** Money for a fee the office has since corrected does not pay the request: the payment reads
  `refund_due`, the request's `refund` is `due`, and the current fee stays to be paid. Money that arrives after a request
  closed also shows as `refund` `due`; if an appeal reopens the request first, that payment pays it and nothing is asked twice.
  `POST /staff/requests/{id}/fee` on a closed request is 409 `REQUEST_CLOSED`.
- **CSV exports.** Requests print "Ready for pickup"; payments have `or_number` as the last column. The audit entry of a
  refund has the payment `ref`.

## Unreleased: refunds, counter payments and receipts (25 Dec 2026)

Additive only.

- **Requests say when money is due back.** Requests return `refund` (null, or `state` due, partial or refunded, with
  `amount_centavos`, `amount`, `reference`, `office` and `at`). A second payment of the same request is due back too.
- **`GET /staff/payments`** takes `q` and `refund_due`, and returns `paid_centavos`, the total of the whole filtered list.
  Payments due back are in the cashier's work queue with the action Refund.
- **One pending counter payment, at the current fee.** It is made at filing, when the fee is set or corrected, for an
  unpaid walk-in, after a refund and when an appeal reopens a request. The one with an old amount expires.
- **The fee may have centavos** (up to 2 decimals), and a walk-in paid in cash takes optional `or_number`.
- **New refusals.** 409 `OR_NUMBER_USED` when another payment at the same office level has that receipt number. A request
  whose fee was refunded cannot be released.
- Payment instructions name the Treasurer's Office, which records the payment, instead of the office of the document.

## Unreleased: a refunded counter payment can be taken again (25 Dec 2026)

`POST /staff/payments/{id}/refund` in full, for money taken at the counter on a request that is still open, now opens a new
`pending` counter payment with its own `ref`, as filing does. It is in `GET /staff/payments?status=pending` and in the
cashier's work queue, and is recorded with `mark-paid`. No field changes. A closed request, a partial refund and an online
payment (which the resident starts again in the app) open nothing.

## Unreleased: the server's time where a damage report or a report begins (25 Dec 2026)

`GET /staff/damage-context` and `GET /staff/disaster-report-context` also return `server_time`. The portal fills in "now" by
it, so a computer whose clock runs fast no longer has its new damage reports and reports refused as later than now.
`GET /staff/me` has no time on purpose: the portal compares two of its answers whole to see whether the access changed.

## Unreleased: relief, the second round of fixes (25 Dec 2026)

- **An edit of a relief item no longer stops approved packs (R2).** Published rules, step 2, counted records, approvals,
  holds, releases and QR codes were bound to the item's `version`, so even a new low-stock level stopped every pack already
  approved (`APPROVED_SOURCE_CHANGED`). They now compare the item, its unit and its decimal places. Approvals and codes made
  before this server hold again by themselves. A closed item (`active: false`) still stops them. A stock batch and a
  reservation show `unit` exactly as approved while it is the same unit, and `POST …/reservations` takes the approved unit's
  `item_version` as `expected_item_version`, as the portal sends it, besides the item's own `version`. The `unit` sent with a
  hold, release, delivery, receipt or paper record needs the right `unit_code` and `precision`; its `item_version` no longer
  decides, and what is saved for a pack keeps the unit as approved.
- **An appeal can always be answered (R3).** A family that changed its household record after a decline and appealed could be
  neither approved nor declined: both need the program chosen again, and step 2 was closed during an appeal. Now the decline
  of an appeal is always taken (`capabilities.decline.allowed`), and `GET`/`POST /staff/relief-operations/{id}` and `…/mapping`
  work during an appeal, with `intake.stage` `under_review` as the page of step 2 expects. The same two calls and the check of
  past relief work for a waiting request once its next pack date has come. A request declined by refusing its make-up pack can be
  approved on appeal (it answered 409 `DUPLICATE`): its claim is used again.
- **The same when the program was archived meanwhile.** Every page of a request matched to an archived program was 404
  `RULE_PROGRAM_UNAVAILABLE`, so an appeal stayed under review for good and the family could not send a new request. The reads
  now open, the request or appeal can be declined (`capabilities.decline.allowed`), and step 2 lets staff match it to another
  program. An archived program still gives nothing: an approval is 409 `DECISION_CONFIGURATION_CHANGED`, `allowance` is null,
  and the waiting list stays 404. The second approval of a make-up pack is the new 409 `RELIEF_PROGRAM_ARCHIVED`; its message
  says to refuse the pack with a reason, which works, or to restore the program first.
- **The Super Admin reviews the relief of families in a center.** Reading or deciding such a request was 403
  `COVERAGE_EVAC_OFFICE_SCOPE` for a Super Admin with no evacuation office of their own, though Evacuee monitoring shows them
  every office's families. Other staff still need the office that registered the family.
- **A newborn no longer stops an approved pack (R3).** Any edit of the household record after the approval made it
  `changed` (`APPROVED_SOURCE_CHANGED`) and the family's QR code stale. The pack and its code now hold while the head is the
  same person with the same name, everyone counted at the approval is still in the household record and the account is
  verified. Someone added since is not a possible recipient; if they have a pack or a paper record of their own in the
  program, the approval still stops. Approvals made before this server hold too, unless the head's own record was changed
  after them.
- **Center help that was no pack can be matched (R1).** `POST …/coverage-entries` and a correction take `quantity` `"0"` for
  a record of help given in a center (its `external_record_key` or `assistance_key`): clothes or medicine, none of the
  program's item. It ends `ASSISTANCE_RECONCILIATION_REQUIRED`, so the past relief can be confirmed as `reconciled_records`,
  and counts for nothing. Anything else typed with 0 is still 400 `RELIEF_QUANTITY`. A page that reads the entries must
  accept `0` in a `current` one; the portal before 25 Dec 2026 neither sends nor reads it.
- **The waiting date follows the family (NS-1).** For a rule with a shorter period in an evacuation center, a waiting
  request's `eligible_from` (own and staff reads, the queue, `relief-eligibility` and the Sakuna summary) is the day that
  holds now: the earlier one while a member stays in a center, the later one once the family has left. The request comes
  back to review on that day; approving still checks the allowance. Requests put on the list by an older server keep
  their one date until they are taken off the list and put on it again.
- **A make-up pack says nothing until it is approved (NS-2).** While it waits for the second person, the resident's reads
  (`S07-OWN-RELIEF-1` and `-2`) give no `decision`, `item`, `approved_quantity` or `assessment`, `relief-eligibility` no
  longer says `RELIEF_PENDING_PACK` for it, also when the family has a newer request open for another program, and no
  hand-out code can be made (`RELIEF_QR_APPROVAL_REQUIRED`). Staff reads are unchanged.
- **Changing the plan of a started operation.** The stock check of `PATCH /staff/relief-cycles/{id}` takes off, for each
  site, what is on hold for its families and what already left a warehouse for it (released and handed out), as in `GET
  …/plan`; never below 0. A pack on hold is already off `giveable`, so it was counted twice, and a plan could not be changed
  while packs waited to be handed out. In 409 `RELIEF_SITE_SHORT`, `planned` is then what still needs free stock. A new
  operation, a draft and a draft being started are checked for the whole plan, as before. `GET …/plan` adds
  `held_quantity` to each site (optional: older servers don't send it): of `approved_waiting`, the quantity on hold.

## Unreleased: Official Receipt number and approved amount (25 Dec 2026)

Additive only: no field is required, so older portals and apps carry on unchanged.

- **Official Receipt number.** `POST /staff/payments/{id}/mark-paid` and `POST /staff/requests/{id}/payment` take optional
  `or_number` (3 to 40 characters, trimmed): the number on the paper receipt the cashier hands over. Payments and the
  staff request's `payment` return `or_number`; the resident's `receipt` and `GET /citizen/receipts/{id}` return
  `officialReceiptNumber`. Null when none was recorded. It is in the audit log.
- **Amount approved (Tulong).** `POST /staff/requests/{id}/transition` takes optional `amount_approved_centavos` on the move
  to Approved; 400 `AMOUNT_NOT_ALLOWED` on any other move and for Dokyu. Requests return `amount_approved_centavos` and
  `amount_approved` ("₱5,000.00") while the approval stands. What was actually given is still the payout, on the release.

## Unreleased: families in centers after a change in the household or the account (25 Dec 2026)

Nothing is removed, renamed or newly required; today's portal and app read every answer as before.

- **Someone who left a center and was then removed from the household no longer stops the others.** Until now the family
  could never be opened again for a check-in, a check-out or a move (409 `ARRIVAL_IDENTITY_CHANGED` or
  `CHECKOUT_RECONCILIATION_REQUIRED`, or 403 for whoever had saved a step naming that person). `GET
  /staff/normal-arrival/aggregates/{id}`, `/staff/normal-checkout/families/{id}` and `/staff/normal-transfer/families/{id}`
  now open it, and `aggregate.state` (and `transfers`) leaves out that person's ended stays and finished moves, which the
  record keeps. An unused draft of the reader's that names them is in `draft_conflicts`; a used one is left out.
  `identity_current` of `/staff/evacuation-families` stays true, and a report's `admission` keeps its movement. Someone
  still inside or on the way who isn't in the family is refused as before.
- **One family no longer closes a center's receiving list.** `GET /staff/normal-transfer/receiving-inbox` reads only the
  families on their way there. One whose household record can't be read is counted in `restricted_incoming`.
- **A family inside whose account was closed no longer stops its center.** Whoever is inside is counted whatever became of
  their account (a pair settled as the same person, the resident's own "Yes, this is me", a completed deletion request), so
  the center's readiness, the other families' check-ins, check-outs and moves, and the lists of centers at every desk keep
  working. That family's own steps are refused as before (403 `EVAC_ACCOUNT_BLOCKED`).
- **A room added to a center in use no longer holds people inside.** Saving another active room in the setup made the
  center's saved count differ from a fresh one, so every check-out and move out of it was refused
  (`POPULATION_RECONCILIATION_REQUIRED`) until the next approval. On the way out the count now uses the rooms of the saved
  count. Check-ins still wait for the approval (`ARRIVAL_SOURCE_CHANGED`), which adds the room to the count.
- **An approval can be finished while people keep leaving.** `POST /staff/centre-readiness/{id}/decisions` with `approved`
  compares what was sent with the center's profile, setup and own facts; until now it also compared who was inside, their
  needs and the count, so one check-out meant saving and sending everything again (409 `READINESS_BASIS_CHANGED`). Limits,
  rooms, needs and the count are checked on whoever is inside at the approval, as before, and `expected_basis_hash` must
  still be the one just read. New optional `submission_current` on the center's readiness: true or false while it waits for
  approval (false: its profile or setup changed, send it again), null otherwise.
- **The people in a center that is left out of the town's count are said.** Each entry of `managed.excluded` in
  `GET /staff/sakuna-analytics/evacuation-centres` has optional `present` and `present_families` (null when they can't be
  read): a center whose approval ended or whose setup changed can still have people inside. The totals and `by_centre` stay
  as they are.
- **Same person waits until the second account's family has left.** `POST /staff/duplicates/{id}/resolve` with `same`
  answers 409 `DUPLICATE_STILL_INSIDE` while anyone of that family is inside a center or on the way to one; nothing is
  changed. The resident's own answer in the app and `reopen` are not held back.

## Unreleased: an evidence file whose upload was cut off (25 Dec 2026)

- **A lost line during an evidence upload no longer blocks that person for good.** An upload that was cut off stayed open,
  and `POST /staff/centre-configurations/{id}/evidence/{evidence_id}/originals/intents` refused that person every new one,
  at every center (409 `ORIGINAL_CONFLICT`). The next start now closes that person's own older upload once nothing has
  touched it for 5 minutes (a transfer is stopped after 60 seconds); a late one still can't be published. A younger one is
  refused as before, and nobody else's upload is touched.

## Unreleased: what a resident is told about their report (25 Dec 2026)

No contract change; only the words, in the notice and in the report's progress.

- **A dispatch cancelled before the team started.** "The team assigned to your report was called back, so no team is on the
  way now. The MDRRMO is looking at your report again." (the notice was "The MDRRMO has checked your report and is
  reviewing it.", the progress line "Dispatch cancelled; response assignment pending").
- **A check that finds the report needs more details.** "Staff need more details about your report. Open the report and
  tell them in the chat." (the progress line was "Staff need more details about your report. Please check your messages
  from the office."). It is now also a notice (`command.update_posted`): the report stays Submitted, so none went out. Once
  per check; the same answer saved again sends nothing. A validated report put back for this carries the same line under
  its Submitted notice.

## Unreleased: lists of people from a file (25 Dec 2026)

No contract change; `POST /staff/imports/{kind}/check` and `/staff/imports/{id}/rows` answer other rows as errors or
duplicates than before.

- **An undo keeps every family with an evacuation center record.** `POST /staff/imports/{id}/undo` of a resident list answered
  409 `EVAC_ACTIVE_IDENTITY` while anyone on it was inside an evacuation center or on the way to one. Once they were checked
  out it deleted the family, though the center's saved readiness goes on naming it, and nobody could be checked in there any
  more. Such a family now stays as a whole, inside or not, with its imported members: each row is in `undo_kept` with "The
  family has an evacuation center record." The rest of the list is undone at once, and nobody has to be checked out first.
- **Resident lists: two barangays that use the same household numbers are no longer mixed.** Rows were put together by
  household number alone, so when two barangays both started at 1, the second one's spouse and children were saved in the
  first one's family. A row whose barangay isn't the head's is now an error that says what to do: give each household its
  own number, or import one barangay at a time. People who were already saved this way stay as they are; undo that import,
  or correct the families by hand.
- **Past evacuee lists: a father and his son "Jr." are two people when the list has no birth dates.** Without a birth date
  the name extension now counts too (Jr., Sr., II, III, …), compared with the one saved with each record, so a list sent
  again still adds nobody twice; the son who was left out before is added to his family. Two rows with the same name, no
  birth date and no different extension stay one person, and the message now says how to keep both: add their birth dates.

## Unreleased: server items from the live tests (25 Dec 2026)

**Deploy order: this server goes live only after the new portal.** `GET /staff/relief-intakes?stage=approved` now also
lists released packs, and the portal before 25 Dec 2026 refuses to show an Approved list with a released pack in it. The
new portal reads both servers. See "Relief requests: approved until received" at the end of this section.

Otherwise new query parameters, refusals and additive fields only; nothing removed or renamed, no request field made
required.

- **Incident queue: open reports first, or alone** (live test S2.33). `GET /staff/command-incidents` gains optional
  `order` (`received`, the default and unchanged: oldest first; `open_first`: every open report, then the closed ones,
  each part oldest first) and `open_only=true` (leaves out `closed` and `legacy_closed`; combines with `phase` and
  `event_id`). A cursor belongs to the order it came from: the other order answers it with 400 `INVALID_CURSOR`. A report
  that closes between two pages can come again in the closed part, so match rows by id. One reopened between two pages can
  be in neither part of the pages left: read the first page again after the last one to catch it. One page is one read,
  so it never holds a report twice. An older server ignores both parameters and answers oldest first.
- **Disaster dates: which box, and a wrong start date can be corrected.** A damage report's date refusals keep 400
  `INVALID_DAMAGE_CONTENT` and gain `details`: `{ field: 'observed_at', reason: 'IN_FUTURE' }` or `{ field:
  'observed_at', reason: 'BEFORE_DISASTER_STARTED', started_on }`. `PATCH /staff/disasters/{id}` takes optional
  `started_on` (same access, `expected_version` and audit entry as its other changes). Refused: 400
  `INVALID_EVENT_DATE` in the future (`details.reason: 'IN_FUTURE'`), 400 `INVALID_END_DATE` after its end date, 409
  `EVENT_ALREADY_EXISTS` when another disaster has that name and day, and the new 409 `RECORDS_BEFORE_START` when it
  already has records from before the new day: `details: { field: 'started_on', earliest, records: { damage_reports,
  sitreps, reports, improvements } }`, by a damage report's date, a SitRep's cut-off, the end of a filed report's period
  and an improvement's date. Linked incidents are not counted (an incident may be linked whatever day it came in). The
  other date refusals of the two disaster routes name their box in `details.field` (`started_on` or `ended_on`).
  Reports and SitReps already saved keep the start date they were made with.
- **Advisories: which one a new advisory replaces** (live test S2.75). `POST /staff/alert-advisories` and `PATCH
  /staff/alert-advisories/{id}` take optional `replaces_id`: a published advisory of the same office that the person can
  open (left out on an edit: no change; null: none). An advisory row carries it (`replaces_id`), and every answer with
  one advisory gains optional `replaces` and `replaced_by`: `[{ id, version, title, state, published_at, expires_at,
  replaced }]`, the links written on drafts and the ones made by `POST …/supersede`, old ones too. `replaced` is true
  once the supersede step was done between the two; `version` is what that step needs as `expected_version`. `title` and
  `expires_at` are null for an advisory outside the reader's offices or barangays, and one there that was never published
  is left out. The link is a note: publishing the new
  advisory ends nothing, and the old one still ends with its own supersede or withdraw step. Changing only the link keeps
  a review or approval, counts as writing the advisory (that person can't approve it), and is refused once it was
  published (409 `ADVISORY_CONTENT_LOCKED`). Refused with 400 `INVALID_REPLACED_ADVISORY` (`details: { field:
  'replaces_id', reason }`, reason `SAME_ADVISORY`, `OTHER_OFFICE` or `NEVER_PUBLISHED`). Two new indexes (migration
  0020).
- **Stock: a batch whose expiry is not known yet takes deliveries, and its expiry can be recorded later.** `POST
  /staff/relief-lots/{id}/receive` no longer refuses such a batch (its `receive.reasons` no longer has
  `EXPIRY_UNKNOWN`). None of its stock can be held, given or moved, and it counts for no distribution site, until the
  expiry is recorded with the new `POST /staff/relief-lots/{id}/expiry` (`recordReliefLotExpiry`): `{ client_uuid,
  expected_version, expiry_kind: 'known' | 'not_applicable', expires_on, reason }`, with Adjust stock and the explicit
  office and warehouse assignment, as a count correction. Once only: 409 `RELIEF_EXPIRY_ALREADY_RECORDED` after that.
  422 `RELIEF_EXPIRY_REQUIRED` when the date does not fit the kind. A date already past leaves the batch expired. The
  answer is the usual stock outcome with `original.kind: 'stock_expiry'`; the audit log keeps it (`relief.stock_expiry`)
  and the ledger gains no row, as no quantity moves. Each batch gains optional `record_expiry: { allowed, reasons }`.
  Receiving into an expired batch is still refused, now with `details.reason: 'EXPIRED'` (`'CONDITION'` for damaged or
  unusable stock).
- **Stock expires at midnight in Milagros.** The checks on holding, giving, receiving and moving stock compared the
  expiry date with the UTC day, so an expired batch could still go out until 8 AM the next morning. They now use the
  Manila day, as the distribution sites and the portal already did.
- **Birth dates and ages follow the Milagros day** (edge test J12). Between midnight and 8 AM the server still used the
  day before (UTC): a baby born that day was refused with 400 `INVALID_BIRTHDATE` when added to a household by staff or
  in the app, on a profile and at sign-up, and an age (`age` on a profile and a member, the age rule of a service, an
  aid program or a form) turned over at 8 AM. Both now change at midnight. No new code or field.
- **Reports count the same places as the Evacuation centers page** (live test F4.4). The center figures of a disaster
  report (`centre_readiness`: `approved_capacity_people`, `evaluated_centres` and the rest) and of `GET
  /staff/command-overview` (`centres`) counted only the centers assigned to the person reading, so a Super Admin's
  report said 85 places where the page said 125. Staff with LGU-wide Sakuna scope and "View readiness private" now get
  every managed center, as on the dashboards since 1 Dec 2026; staff limited to barangays still get only the centers
  assigned to them. LGU-wide staff also keep a saved report after losing an assignment; taking away the action still
  closes it. A center that can't be read, or whose counter doesn't fit its limit, is counted in `unknown_centres` with
  its reason and no longer stops the report. The name `assigned_centres` stays. Reports already saved do not change.
- **Teams and SitReps count the centers on the Evacuation centers page** (live test F5.9: "1 of 6" where the page lists
  three). `GET /staff/disasters/{id}/teams`, its export and a new SitRep's `teams` count the centers with a managed
  profile; an older center without one only while it has a team for that disaster, or where no center has a profile yet.
  SitReps already made do not change.
- **An improvement's history names who made each change** (live test F4.20). `GET /staff/report-improvements/{id}/history`
  gains `by_name` on every entry, old ones too: the staff member's name, `Super Admin (viewing as …)` for a change made
  while viewing as someone, `Unknown staff` when the account is gone. Same access as the history; names stay out of
  reports and their exports.
- **Room names with the head counts on check-out** (live test D6.8). `GET /staff/normal-checkout/families/{id}` takes
  optional `room_names=true`: each current entry of `counter_reads` then has `room_names: [{ room_id, name }]`, one for
  every room in `result.counts.rooms`, whether or not the family is in it. Without the parameter nothing changes, as the
  portal refuses a count with a key it doesn't know. An older server answers the parameter with 400 `VALIDATION_FAILED`:
  read again without it.
- **Family profiling export: every person has a name, and a missing sex says so** (live tests FI-25, D10.5). Family
  members are stored under one full name, and their LAST NAME and FIRST NAME cells were left blank; the file now splits
  the name as the resident registry does ("Juan Miguel R. dela Cruz Jr." → dela Cruz, Juan Miguel, R, Jr.). A name of
  one word goes in FIRST NAME. The SEX cell reads `NOT RECORDED` for a person with no sex on record. The LGU's template
  itself is unchanged: it has only Male and Female age columns, so it still counts such a person in none of them.
  The evacuee import reads `NOT RECORDED` and `Please Choose` in an optional choice as blank, so the file can come back in.
  `GET
  /staff/evacuee-profiling/centres/{id}/summary` gains `names_split` (members whose name was split: look them over before
  sending the file), and `data_gaps.member_name_unplaced` now counts only names of one word or none.
- **Opening one resident no longer reads the whole registry.** `GET /staff/residents/{id}`, where residents sign up
  through Firebase, read every resident of the barangays the staff member sees, so town-wide staff waited for the whole
  municipality each time ("Add and check in"). It now reads that resident's record only; the first opening after a server
  start still reads them all once. Same answers, same access. The list, `GET /staff/residents`, is unchanged.
- **Disasters: the end date survives reopening, and can't cut off records** (edge test L3). `PATCH /staff/disasters/{id}`
  still takes `ended_on` when completing, or alone on a completed disaster (today when a disaster is completed without
  one). A disaster gains optional `previous_ended_on`: reopening sets `ended_on` to null and keeps the date it had there,
  until the disaster is saved with that date again, so a page can offer it (null or left out: nothing to put back). The
  audit entry keeps the row before and after, as before. New refusal, 409 `RECORDS_AFTER_END`, when the end date is
  before a damage report's date or before the cut-off of a SitRep made while the disaster was still going on:
  `details: { field: 'ended_on', latest, records: { damage_reports, sitreps } }`. SitReps made after it was completed
  (the final one), filed reports and improvements are not counted; center check-ins name no disaster, so they can't be.
  The date in `previous_ended_on` is never refused this way: a disaster reopened to add damage seen after its end can be
  completed again with its own end date.
- **A lost answer no longer makes a second record** (edge tests X2, X3, X4). The three creates already take
  `client_uuid`; no new id. Keep it, and the whole body (`provenance.checked_at` too), until an answer comes, and send
  the same request again:
  - `POST /staff/relief-cycles` was refused when the same id came again. Now the same person sending the same body gets
    200 with the operation it made, as it is now (its current `version`, also when it was changed since); no second row
    and no audit entry. The id is also the operation's `id`.
  - `POST /staff/alert-communities` did this already: 201 with the audience as it was made.
  - `POST /staff/disasters/{id}/sitreps` did this already: 201 with the SitRep it made. New optional `last_number`, the
    disaster's `sitrep.count` the page shows: when another SitRep or situation report was filed since (a second tab,
    another person), 409 `SITREP_ALREADY_MADE` and none is made, with `details: { count, latest: { id, number, by_name,
    cutoff_at } | null }` (`latest` is the disaster's own newest one, null when it was a report from the library). Left
    out, one is always made, as before. An older server answers `last_number` with 400 `VALIDATION_FAILED`.
  - The same id with another body (or, for a SitRep, another disaster) is 409 `IDEMPOTENCY_CONFLICT`.
- **Reports from current figures: a batch with no known expiry keeps the stock figures partial.** The relief stock source
  of a current-figures report says `EXPIRY_UNKNOWN`, `status: 'partial'` and `complete: false` while a counted batch has
  no recorded expiry, as before such a batch could take deliveries, and as `GET /staff/command-overview` does.
- **Disasters: when one was completed.** A disaster gains `completed_at` (date and time): set when it is marked completed,
  kept when its dates are corrected later (`updated_at` moves then), null while it is not completed and set
  anew when it is completed again. Null when not known: completed before this version, or added by an import. A SitRep
  whose `cutoff_at` is at or after it is the final one.
- **Incident reports: a report already reviewed as a duplicate or not actionable is not awaiting validation.** Each row of
  `GET /staff/incident-register` gains `decision` (`validate`, `needs_information`, `duplicate`, `not_actionable`; null
  before a review, after its details changed, and for older-app reports). On `GET /staff/incident-register/summary` and `GET
  /staff/sakuna-analytics/incidents`, `by_phase.received` now leaves out reports decided `duplicate` or `not_actionable`:
  they are in the new `received_decided: { duplicate, not_actionable }`, and the two together add up to `total`. The
  overview's `active` list gains `awaiting_validation` (counted over every active report, also past the 200 listed) and
  `decision` on each item. On `GET /staff/dashboard`, `incidents.oldest_unvalidated`, `newest_unvalidated` and the
  "has not been validated yet" line leave them out too. They stay active (`active_now`, `resolution.active`), and
  `phase=received` still lists them.
- **Relief requests: approved until received. Server live after the new portal** (see the top of this section). A family
  has its pack only when it is recorded as received. `GET /staff/relief-intakes`: `stage=approved` covers `approved`,
  `reserved`, `released` and `delivery_recorded` (was the first two), and `stage=given_out` covers `received` alone (was
  `released`, `delivery_recorded` and `received`). The other groups, each request's own `stage` and every citizen read
  are unchanged. The counts beside the list mean the same:
  - `GET /staff/relief-cycles/{id}/plan`: `approved_waiting` counts the approved group and `handed_out` and
    `handed_out_quantity` the received requests. New `released_waiting` and `released_waiting_quantity`: those of
    `approved_waiting` whose pack already left the warehouse, so they need no more stock.
  - `GET /staff/relief-cycles/{id}/close-impact`: `approved` counts the approved group (released packs were in no figure
    before). New `released`: those of `approved` whose pack already left the warehouse.
  - `GET /staff/relief-programs/{program_key}/rules/revoke-impact`: `under_review` now includes appeals (they were in no
    figure) and make-up packs waiting for their second approval (they were in `approved`), as `close-impact` and the
    request list's To review do. `approved` and `released` stay two separate figures there.
  - Unchanged, because they already name what they count: `releases_in_range` and the relief distribution report
    count packs released, whether or not they were received.
- **Relief requests: the list says which stages it covers.** The reply of `GET /staff/relief-intakes` gains `stages`, the
  request stages behind the `stage` asked for (or behind the default, `open`), for example `["approved", "reserved",
  "released", "delivery_recorded"]`. A client can tell from it whether a released pack is still in the approved list;
  an older server sends no `stages`.
- **A version conflict says which record changed.** `details` of 409 `VERSION_CONFLICT` keep `expected` and `actual` and
  can gain `record: { type, id, name }`, each part only when it is known. `type` is `incident`, `resource` (a team or
  other unit), `handoff`, `advisory`, `advisory_followup`, `disaster`, `damage_report`, `evacuation_family`,
  `evacuation_draft`, `relief_request`, `relief_operation` or `stock_batch`; any other record has none. `id` is there only
  when the request itself named that record. `name` is there only where the server had already checked that the person may
  see the record: a unit in `POST /staff/command-incidents/{id}/dispatch` and `/cancel` (so a refused dispatch can name
  the team), and the incident's reference in every incident action. Where a refusal carries a `rejection`, this is under
  `details.reason`, as before. The relief review, relief coverage and relief hand-out writes keep their own `details`.
- **Disasters: a completed one keeps its kind and signal level.** `PATCH /staff/disasters/{id}` answers 409
  `DISASTER_COMPLETED` with `details: { field: 'hazard' | 'level' }` to a different `hazard` or `level` on a completed
  disaster, and changes nothing. Its start and end dates can still be corrected, the values it has can be sent back, and
  the change that completes it, or that makes it active or monitoring again, can still carry new ones. To correct a
  completed one: make it active, correct it, and complete it again with its earlier end date (`previous_ended_on`).
  Imports only add completed disasters and never change one, so none depends on this.
- **Sakuna report files in plain words** (edge checks P1 and P4). The files of `GET /staff/sakuna-exports/{dataset}`
  (Excel and PDF; there is no CSV) print no id and no code. The parameters and the rows a file holds are unchanged.
  - The header: a chosen disaster has a line of its own with its name and dates (`Disaster: Typhoon Sample (22–25 Sep
    2026)`, `(since 22 Sep 2026)` while it goes on, or `reports not linked to a disaster`), and the other filters read
    as on the page (`Filters: Barangay: Tawad; Phase: Closure review; Open reports only. Dates: all`). A disaster the
    person cannot open, or that does not exist, is not named. A search is mentioned, never quoted.
  - The rows: types, urgency, severity, phase, outcome, staff channel, advisory level, state and audience, and the reasons
    a figure is missing. A received report already reviewed reads `Duplicate` or `Not actionable`, as its row on the page.
  - Two columns of `incident-register` are renamed in place because they now hold words, not codes; the order is the same:
    `Store` is `Kept in` (`Command & response` or `Older app`) and `Event` is `Disaster` (name and dates). Nothing
    reads these files back. The audit row keeps the exact filters.
- **A disaster can't start before the year 2000** (edge check J2). `POST /staff/disasters`, `PATCH /staff/disasters/{id}`
  when it changes `started_on`, and `POST /staff/damage-events` answer 400 `DISASTER_START_TOO_EARLY` with
  `details: { field: "started_on", earliest: "2000-01-01" }`: a year typed as "26" was saved as the year 0026. The
  old-records import takes any past day as before, and a disaster already saved with an older day keeps it while its
  other details are changed.
- **Overview files say their filters by name.** `GET /staff/overview-exports/{page}` printed the barangay, disaster and
  office as ids, and only on the About sheet of the .xlsx. Every format now has a `Filters: …` line in names and words
  and, for one disaster, a `Disaster: name (dates)` line. A disaster the person can't open is not named, as in the Sakuna
  report files. The audit log keeps the filters as they were sent.
- **A fast phone clock no longer loses a report or SOS.** `POST /citizen/command-reports` answered 400
  `LOCATION_FUTURE`, so nothing was saved, when the position's `observed_at` was even a second ahead of the server. The
  report is now saved with its position and accuracy as sent, and `observed_at` is the time the server received it when
  the phone's time was ahead. Sending the same report again still finds the first one. A position time staff type is
  checked as before.
- **The notice for a released pack says what the app says.** `relief.release` read "supplies sent out … leaving the
  warehouse". It now reads "pack being handed out" and "Staff are handing out your pack. It is not yet recorded as
  collected. Open your request to see the quantity." Same kind, link and data.
- **A resident's report or SOS is never refused over the phone's position.** App versions before 25 Dec 2026 send whatever
  the phone gives, and an accuracy of 0 or over 100 km, a coordinate out of range, one coordinate alone or a position
  without its time answered 400, so nothing was saved. On `POST /citizen/command-reports` now:
  - an accuracy that is not one is left out (`accuracy_m: null`) and the position kept. Clients must accept
    `mode: "device_approximate"` with `accuracy_m: null`; staff can send it back when they correct that report;
  - a position without both coordinates and a time is left out and the report saved with `mode: "unavailable"` and its
    typed place. Staff read it as phone location unavailable, and the report's history `source` says the phone sent a
    position that could not be used;
  - when that position was the only place given (the app's own "Resident-confirmed device location" or "Phone's
    location"), a report other than an SOS is asked for one: 400 `REPORT_PLACE_REQUIRED`, details
    `{ field: "location", reason: "PHONE_POSITION_UNUSABLE" }`. An SOS is always saved, with "Exact place not known";
  - coordinates or an accuracy sent with a typed place or a refused permission that don't belong there are left out.

  `POST /citizen/incidents` (older apps) also saves the report without a lone or out-of-range `lat`/`lng`. What staff send
  is still checked: 400 `LOCATION_COORDINATE_PAIR`, `DEVICE_LOCATION_EVIDENCE`, `MANUAL_LOCATION_NOT_GPS`,
  `LOCATION_STATE_MISMATCH`.
- **Staff get the time the resident's app shows as "Seen by the MDRRMO".** New optional `incident.seen_at` on
  `GET /staff/command-incidents/:id` and on the replies of the actions on an incident: the same value as on
  `/citizen/command-reports`, null when nobody opened the report while it was Submitted. Only on a report a resident sent
  from the app; absent on one staff wrote down or imported. What marks a report as seen has not changed: the first
  opening of a Submitted report, never while viewing as someone else.

## Unreleased: rules from the Part S real-use scenarios (25 Dec 2026)

New routes, refusals and additive fields only; nothing removed or renamed, no request field made required.

- **Transport closure: the arrivals to pick** (live test S3.18). New `GET
  /staff/command-incidents/{id}/admission/sources` (`listCommandAdmissionSources`), Respond on the incident, signed in
  as yourself (view-as: 403 `ADMISSION_ACTUAL_RECORDER_REQUIRED`). For an incident with one recorded transport it lists
  the caller's own completed arrivals (`S06-ARRIVAL-1`) and transfer receipts (`S06-TRANSFER-1`) recorded
  from the transport time up to now, newest first, leaving out any family outside the caller's barangays (the evacuation
  record's, the family's or the selection's): `{ contract: 'S03-TRANSPORT-ADMISSION-1',
  checked_at, transport: { history_id, people, occurred_at } | null, items, complete }`. Each item: `contract`, `kind`
  (`arrive` or `receive`), `original_command_uuid`, `reference` (`ARRIVAL:<uuid>` or `TRANSFER:<uuid>`, what the
  confirm body takes), `recorded_at`, `centre_label`, `room_label`, `family_reference`, `selected_count`, `usable`,
  `reason` (`LINKED_TO_ANOTHER_TRIP`; `RECORDER_CHECK_FAILED` when the confirmation's checks on the recorder refuse it
  now: permissions, evacuation office or receiving center, the family's members or past barangays;
  `FEWER_THAN_TRANSPORTED`; or null) and `linked_here`. At most 50 arrivals and 50 receipts (`complete` false past
  either). No transport, or more than one: `transport` null and no items. The confirm route still checks everything. A
  stored command that no longer reads as an original is left out. No new index: a recorder's commands are found through
  the unique key's index.
- **Transport closure: who may approve, said up front** (S3.19). `GET /staff/command-incidents/{id}/admission` gains
  optional `authority.review`: `{ allowed, reasons, mdrrmo_assignment: { held, office_id, can_assign } }`, or null when
  the incident has no transport (approving it then needs only Close, scope and someone other than the proposer).
  `reasons`, in the order the approval checks them: `MISSING_ACTION`, `COMMAND_SCOPE_REQUIRED`,
  `CLOSURE_PROPOSAL_REQUIRED` (no closure proposal waiting), `INDEPENDENT_CLOSURE_REVIEW_REQUIRED` (they proposed it),
  `CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE` (no confirmed admission, or not the one the closure names),
  `ADMISSION_REVIEW_REQUIRED` (the admission needs correcting or confirming again), `ACTUAL_MDRRMO_REVIEWER_REQUIRED`
  (viewing as someone else), `MDRRMO_ASSIGNMENT_REQUIRED`, `MDRRMO_ASSIGNMENT_SUPER_ADMIN` (a Super Admin can't be
  given the MDRRMO assignment, so can't approve; question for the owner), `INDEPENDENT_ADMISSION_REVIEW_REQUIRED` (they
  recorded the admission). `allowed` covers who may approve and whether the closure and admission are ready; what the
  approval body attests (evidence, originals, response revision, handoff) is still checked when it is sent.
  `can_assign` is true when the caller may give the assignment (Access › Permissions Grant and Revoke, through `PUT
  /staff/command-office-access/{personId}`). The review rules themselves are unchanged.
- **Dispatch outside a team's barangays** (S2.39). `POST /staff/command-incidents/{id}/dispatch`: an allocation gains
  optional `outside_area_reason` (1 to 500 characters). A team or resource that does not serve the incident's barangay
  is no longer refused outright: without a reason, 409 `RESOURCE_NOT_AVAILABLE` (`details.reason: 'outside_area'`, the
  message asks for the reason); with one, it is sent and the reason is kept on the assignment (`outside_area: [{
  resource_id, reason }]`) and in the incident history ("Sent outside its usual barangays: …"). Busy and readiness
  checks are unchanged. `GET /staff/command-resources` gains optional `area=other` (with `barangay_id`): the resources
  in the caller's offices that do not serve that barangay (for barangay staff, only those serving one of their
  barangays); `area=serving` or no `area` lists as before.
- **Next relief round: move a program in one step** (S7.11, S7.13). New `POST
  /staff/relief-programs/{program_key}/rules/move` (`moveReliefProgramRule`), body as save's without
  `draft_form` (`contract`, `client_uuid`, `attempt_id`, `expected_record_version`, `expected_draft_version`,
  `expected_active_revision`) plus `cycle_id`, with the same access as saving and publishing (a program or overall
  relief assignment, else 403 `RULE_ASSIGNMENT_REQUIRED`; View and Approve on the program): points the program's
  published allowance at the new operation, saving and publishing together (one audit row; nothing is kept if either
  step fails), with the same checks as save and publish. Its refusals carry, like save and publish,
  `details.rejection` (the no-commit proof) and `details.reason` (the refusal's own details): 409
  `RELIEF_ALLOWANCE_DRAFT_PENDING` (`details.reason: { program_key, label }`) when the saved draft holds other
  unpublished changes (publish or put them back first), 409 `RULE_NOT_ACTIVE` when the program gives no relief yet, 409
  `RELIEF_OPERATION_DRAFT` for a draft operation. A program already in the operation answers with no change. The rule
  context gains optional `draft_pending` (`{ draft_version, saved_at, cycle_id, moves_operation }` or null): a saved
  draft that differs from the published allowance and was never published, so a move left half done shows.
- **Closing a round with an unpublished allowance change** (S7.13). `GET /staff/relief-cycles/{id}/close-impact`:
  each program gains optional `draft_pending` and `draft_cycle_id`, and the answer gains optional `incoming` (programs
  whose saved draft points at this operation but is not published). `POST /staff/relief-cycles/{id}/close` refuses
  409 `RELIEF_ALLOWANCE_DRAFT_PENDING` (`details.programs: [{ key, label, draft_cycle_id }]`) while a program giving in
  this operation has a saved, unpublished allowance change.
- **SitReps count check-ins** (S2.51). The SitRep `content` gains `evacuees_checked_in`: `{ inside_now: { people,
  families, centres }, since_start: { people, families } | null }` from the check-in records (people inside a center at
  the cut-off; those checked in from the day the disaster started, each person once; `since_start` null past 5000
  check-ins). A check-in names no disaster, so both are for the whole municipality; test centers are left out. Null
  without the imported-lists access, and on SitReps saved before. The CSV and Excel summary gain five "Checked in at
  evacuation centers" rows; the PDF's section 6 is now "Evacuees" and starts with the check-ins. The imported-list
  figures are unchanged.
- **Evacuation report counts who came** (S2.84). The current evacuation report (`kind: 'evacuation'`,
  `source_basis: 'current_scoped'`) gains two `Flow` metrics from the center source: `people_checked_in_in_period` and
  `families_checked_in_in_period`, the check-ins at the report's centers from `from` through `through`, each person and
  family once, whoever has left since; a transfer received into those centers from another center counts as coming to
  them (null and the source partial, reason `CHECK_INS_TOO_MANY_TO_COUNT`, past 5000).
- **Damage & needs report carries the needs** (S7-DATA-2). The legacy damage report (`kind: 'damage'`) gains one metric
  per need and unit on the chosen assessments: `metric` `need:<the need's words, in lower case>`, `label` "Need: <words>", `unit` the
  need's unit, `value` the sum of the known quantities (null when none is known; `unknown` counts the needs with no
  quantity). Only the same words (any case or spacing) in the same unit add up.
- **Damage needs: households** (S1/S7 data note). A damage assessment need's `unit` also takes `households`.

## Unreleased: lists that stopped as records grew, and uploads by barangay (edge checks, 25 Dec 2026)

Optional query parameters, additive fields and refusals only; nothing removed or renamed, no request field made required.

- **Registered evacuee families, at any size** (edge check X3). `GET /staff/evacuation-families` no longer answers 409
  `TOO_MANY_RECORDS` once more than 500 families were ever registered. Order (oldest first), default page (25) and cursor
  are as before; `next_cursor` is null only at the true end. New optional filters, all applied before the page:
  `centre_id` (a member is checked in there now), `barangay` or `barangay_id` (the barangay it was registered from; 403
  `OUT_OF_SCOPE` outside the person's barangays, 400 for an unknown one), `status` (`inside`, `transit`, `left`, `none`)
  and `q` (at least 2 letters: the family name, its head's or any member's). One request reads at most 2,000 families, so
  with a filter that few families match a page can be short or empty with `next_cursor` set: follow it. Keep the filters
  the same while following a cursor. One family whose household record can't be read (its parts disagree, one is missing,
  or the account is blocked) made the whole list fail; it is now listed with optional `family_check: { code, message }`,
  no members named, `private_needs` null and `identity_current` false, to a person who covers every barangay that record
  names (as in the relief request list). Opening that family is still refused, with the same reason.
- **Relief requests, at any size** (edge check X4). `GET /staff/relief-intakes` no longer answers 409 `TOO_MANY_RECORDS`
  once a status group holds more than 500 requests (Handed out and Closed only grow). Order (oldest first), default page
  (10), filters and the cursor's format are as before; the filters (barangay, name, operation, program) now apply before
  the page, and `next_cursor` is null only at the true end. A cursor still belongs to its filters, assignments and access
  (400 `INVALID_CURSOR` with others), but goes on from its place when the request it names has moved to another list in the
  meantime (it answered 400). One request reads at most 10,000 requests: past that a page can be short or empty with
  `next_cursor` set.
- **A relief request whose family record needs checking** (edge check X5). One such request (the parts of the household
  record disagree, one is missing, or the family now belongs to another account) made `GET /staff/relief-intakes` fail
  for every reviewer. It is now listed with optional `family_check: { code, message }`, `family.family_name` "Family
  record needs checking", no members, `family.barangay` the one the request was sent from, and `start_assessment` not
  allowed; staff limited to some barangays see it only when every barangay that record names is theirs. Opening the
  request answers 409 with the same reason, as before. A request whose resident account is blocked still leaves the list.
- **Imports are for staff who cover the whole municipality** (edge check X1, privacy). A person limited to some barangays,
  with an import action, could open every past upload of that kind (`GET /staff/imports`, `/:id`, `/:id/rows`,
  `/:id/rows.csv`), whose rows keep the file's own names and birth dates. Those four, and every step of an upload
  (template, parse, check, start, rows, finish, undo), now answer 403 `NO_ACCESS` with `details.tab`. No role gives a
  barangay an import action; only one granted by hand is affected.
- **Family profiling leaves out a family that moved away** (edge check X2, privacy). The centers list, the summary and the
  export looked only at the barangay a family was registered from. They now also ask for the barangay it lives in today,
  as the evacuee screens do: otherwise the family counts in `withheld_families` and is not in the file. Same response.
- **A relief program past 500 approvals.** Once a program had more than 500 approvals in its life, approving for it
  (the `/decision` route), `GET /staff/programs` (the whole list), its window, and a resident applying to it were refused (409
  `TOO_MANY_RECORDS`, 503 `PROGRAMME_CLAIM_LIMIT`). Its approvals are now counted by state in the database, and only the
  family's own earlier approvals are read. The answers are the same: cancelled approvals hold no slot, and the
  once-per-period rule, the allowance and the check at the moment of approving are unchanged.
  `GET /staff/relief-programs/{key}/rules/revoke-impact` counts approvals the same way.
- **Advisories for the whole town, at any size.** Past 5,000 registered accounts, reviewing, approving and publishing an
  advisory answered 409, and so did every read of one, by staff (`GET /staff/alert-advisories/{id}`) and by residents and
  guests (`/citizen/alert-advisories`, `/public/alert-advisories`). None of them has that limit now, and reading a
  published advisory no longer reads its audience. Publishing writes the first 200 inbox notices with the publication and
  queues the rest, 200 to a job: they arrive within moments, not in the same answer. `recipient_count` is the full number
  at once. `POST /staff/alert-advisories/{id}/send` no longer refuses more than 500 messages, or an advisory with more
  than 1,000 attempts in its life: it answers how many it queued (below), and a job sends them in batches of 10. A message
  is claimed before the provider is called, so a retried job never sends one twice. Semaphore's limit of 120 calls a
  minute is kept to (17 in each 10 seconds). Withdrawing cancels up to 500 waiting messages at once and the job cancels
  the rest. Shapes, codes, the daily SMS cap and the 100 attempts of one retry are as they were.
- **The current executive report, at any size.** `POST /staff/disaster-reports` with `source_basis: current_scoped` gave
  a source as `unavailable` (`CURRENT_REPORT_SOURCE_LIMIT`) past 500 incidents, 500 families or 500 batches in one
  warehouse. It counts them all now, and the code is no longer given. Figures, digests and `record_count` are made as
  before. A saved report made from more than 10,000 records keeps beside it, privately, only the ones that opening it
  later checks again (incidents, families, centers, warehouses, batches, items); those checks are the same.
- **Previews and the waiting count, past 500 open relief requests.** `GET /staff/relief-cycles/{id}/close-impact` and
  `GET /staff/relief-programs/{key}/rules/revoke-impact` answered 409 `TOO_MANY_RECORDS`, and `relief.data.pending_review`
  of `GET /staff/sakuna-analytics/summary` was null (`ANALYTICS_LOCAL_LIMIT`), once more than 500 requests were open in the
  whole municipality. They count them all now.
- **Advisory lists of any size.** Past 500 advisories, expired ones included, `GET /citizen/alert-feed`, `GET /public/alert-feed`, `GET /staff/alert-advisories` and `GET /staff/alert-legacy-advisories` answered 409 `ALERT_LOCAL_SCAN_LIMIT`: nobody could list an advisory in the app, and the dashboard's advisory figures, the advisory export and the command overview were unavailable. All of them now read every advisory in batches, so every one in effect now is always on the resident's list. Same order (oldest first), same cursors, same shapes, same rules on who sees what. A page may come short, or empty, with a `next_cursor`: read until it is null, as the app does. `ALERT_LOCAL_SCAN_LIMIT` is no longer given.
- **An operation's site plan and the command overview's stock, at any size.** `GET /staff/relief-cycles/{id}/plan` answered 409 `TOO_MANY_RECORDS` once the plan's barangays had more than 2,000 approved or given-out requests, and the stock card of `GET /staff/command-overview` was unavailable (`OVERVIEW_STOCK_LOCAL_LIMIT`) past 500 stock batches. Both now count every record, read in batches. Same shapes; the portal may keep reading `OVERVIEW_STOCK_LOCAL_LIMIT`, which is no longer given.
- **Searches ignore accents, capitals and extra spaces.** `q` on `GET /staff/incident-register` (and its export) and `GET /staff/relief-intakes`, and `search` on `GET /staff/coordination-contacts` and `GET /coordination-contacts`: "nino" finds "Niño", "  santo  NINO" finds "Santo Niño". The evacuee family search already did. Nothing else about the lists changes; no migration.
- **A report period says which date is wrong.** `POST /staff/disaster-reports` refused every bad period with one 400 `INVALID_REPORT_PERIOD` and no field. A period that ends before it starts is now 400 `REPORT_PERIOD_REVERSED` (`details.field: through`), and one that starts or ends in the future 400 `REPORT_PERIOD_IN_FUTURE` (`from` or `through`). `INVALID_REPORT_PERIOD` stays for the rest (longer than 366 days, after the cut-off, a cut-off in the future, ended before the disaster started), each with its own message and `details.field`. What is refused does not change.
- **Maximums on people counts, and clearer sharing dates.** What staff send for a center's capacity (typed or imported), a center configuration's rooms and evidence limit, the readiness figures (center and room limits, people still present or reserved) and a preparedness assessment's exposed households and capacity can be at most 10,000,000, as in damage reports: 400 `VALIDATION_FAILED` naming the field, "Enter a whole number up to 10,000,000" (a larger one saved before still reads). `POST /staff/centre-profiles/{id}/share` answered every wrong date with one 422 `CENTRE_SHARING_WINDOW`, saying that the source had expired. Now: 422 `CENTRE_SHARING_CHECKED_IN_FUTURE` (`details.field: checked_at`), `CENTRE_SHARING_ENDED` (`expires_at`: "Share until" has passed) and the new `CENTRE_SHARING_TOO_LONG` (`expires_at`: more than 366 days from now, given as `details.max_days`). `CENTRE_SHARING_WINDOW` is no longer given.
- **A program's slots are counted one way everywhere.** Approving relief counted imported past records against the slots, and `GET /catalog` counted them too but left out relief approvals; both now count as filing and `GET /staff/programs` do (past records take no slot, a standing relief approval takes one). Approving one family no longer sends back a decision that is open for another.
- **Pushes of a mass notice go out in groups.** A published advisory (with advisory push on), a broadcast, a published balita or event and the event reminder queued one push job per resident; they now queue one per 200, and a retry sends only to the phones that missed it. Nothing changes for the app.
- **Sending advisories: what goes first, what is left, and how many.**
  - `POST /staff/alert-advisories/{id}/send` and `/retry` answer two new counts: `queued_count` (every message queued) and `over_daily_limit_count` (how many of those texts the daily SMS limit is expected to stop today; 0 without a limit). `deliveries` now names the first 200 at most, so count with `queued_count`; `GET …/deliveries` lists them all. The first 200 attempts are written with the command and the rest 200 to a job, so other saves no longer wait for a whole town's. Repeating an older command still gives its saved answer, with the counts filled in.
  - `GET /staff/alert-advisories/{id}/audience` adds `sms: { texts_needed, texts_left_today, daily_limit, parts_per_text }`: the texts a send would queue now (one a phone number, only those not sent yet), against how many texts of this length the limit still allows today (after the waiting ones that go before it) and in a day. The two limits are null when there is none. The `audience` inside `GET /staff/alert-advisories/{id}` does not have `sms`.
  - A new send takes up the messages that never went: those the daily limit stopped (`SMS_DAILY_CAP_REACHED`), and those cancelled before they went, as when the sender lost access partway. Not a withdrawn or replaced advisory's. A resident left out for a shared phone (`SHARED_PHONE`) is taken up only when the one chosen for that phone was never sent the text (they left the audience first, for example) and no one else with the number is; the record of who was chosen is kept but is in no reply. One text a phone, never two.
  - Danger-level advisories are sent before the others that wait, then the oldest advisory. Messages left waiting by a sending job that failed are sent within a minute.
  - Migration `0021_alert_deliveries_waiting` adds an index on `alert_deliveries`.
- **An application no longer puts a program's relief rule out of date.** In a program with limited slots, every application (from the first one, in the app or at the counter) changed the version the published rule is compared with. Until the rule was published again, requests could not be mapped, approved or declined, and packs approved before could not be held, released or scanned at all, even after publishing again. The comparison now uses the program's own terms: its published version, the dates, the slots offered and who qualifies.
  - `window_version` in the rule and mapping contracts is the version of those terms (0 while staff never set any), so a rule reviewed before an application can still be published after it; `source_hash` follows the same terms. `version` of `GET`/`PUT /staff/programs/{key}/window` is unchanged.
  - Whether the program is full, closed or past its dates is checked at the moment of each approval (`PROGRAMME_WINDOW_CLOSED`), in the same unit that saves it, so the last slot goes once. Closing applications stops new approvals, not the hand-out of packs already approved; "Stop giving relief now" still stops both.
  - Changing the dates, the slots offered or who qualifies still needs the rule published again. Codes made before this change go on working while the program's window is as it was.

## Unreleased: rules from the portal's Sakuna live tests (24 Dec 2026)

New refusals and additive fields only; nothing removed or renamed, no request field made required.

- **Damage: a second person decides** (live test C1.7, C1.7.r). `POST /staff/damage-assessments/{id}/validate`, and
  `/correction` while the report waits for a decision (`submitted`), refuse the person who sent it: 403
  `DAMAGE_SELF_REVIEW`, "You sent this damage report, so another person must validate it or return it." The sender is
  the last `submit` in the report's history (highest snapshot version, as the portal reads it), matched by acting person
  or by signed-in account. A Super Admin too: the S08 docs give no exemption. Reopening a report someone else validated
  stays open to the sender.
- **Damage: an ended disaster** (I31). Creating a report, saving, sending and returning one for correction on a disaster
  whose `state` is `completed` answer 409 `EVENT_ENDED` (`details.event_id`); validating a report already sent still
  works, so none is left waiting. Marked active again, its reports open again. Disasters without a state are not ended.
- **Advisories: the writer doesn't approve** (B5.12, B5.19, F2.5). `POST /staff/alert-advisories/{id}/approve` refuses
  whoever created (or adopted) the advisory or made the edit that gave its current wording: 403
  `ADVISORY_SELF_APPROVAL`, "You wrote this advisory, so another person must approve it. You can still review it." A
  Super Admin too. The writer may still review it. Review and approval by one other person in one go stays allowed
  (owner, 14 Dec 2026; be-s04 sets no reviewer/approver split). The advisory bundle gains optional `written_by_me`
  (true for the writer), so the portal can offer Approve only to someone else.
- **Centre readiness: no one decides their own submission** (data review, centre-readiness/service.ts decide).
  `POST /staff/centre-readiness/{id}/decisions` refuses the person who sent the center for approval (the submission's
  `preparer_person_id` or `preparer_user_id`), for `approved` and `changes_requested` alike: 403
  `READINESS_SELF_DECISION`. Another assigned approver decides; the preparer can still save a new revision. This
  replaces S05-READINESS-1's "a duly designated preparer may also approve their own submission" (doc updated).
- **Relief: requests and appeals of an ended operation** (G2.8; staging request ac29321f, data not touched). An operation
  has ended when its status reads closed or archived (closed, archived, or out of draft and made inactive or past
  `closes_at`). Its requests can no longer be approved (the mapping is not current, as before), but
  `POST /staff/relief-operations/{id}/decision` now takes a `decline` for them while Under review, and "Keep the decline"
  for an appeal, instead of 409 `DECISION_CONFIGURATION_CHANGED`; `capabilities.decline.allowed` says so, and the
  decision context's `operation` gains optional `ended`. So no appeal stays open for good and the family can send a new
  request. An appeal is still taken within the owner's 30 days after the operation has ended (owner ruling, 3 Oct
  2026; stopping it is the owner's call). The resident's `appeal` gains `operation_ended`.
- **Relief: take a request off the waiting list** (G1.7). New `POST
  /staff/relief-operations/{intake_id}/waiting-list/back-to-review`, body as the waiting list's (`contract`
  `S07-RELIEF-DECISION-1`, `client_uuid`, `attempt_id`, `expected_intake_version`, `note`), Approve relief, answers
  `{ contract, intake_id, intake_version, stage: 'under_review', recorded_at }`. The request goes back to review now
  (`eligible_from` cleared) and is decided as any other: approved (a make-up pack while the allowance says not yet) or
  declined. 409 `DECISION_STAGE_REQUIRED` when it is not on the list, `DECISION_CHANGED` on a stale version; one audit
  row `relief_decision.waiting_list_removed` and a history line. No resident notice: the app reads Under review again.
- **Relief: the decision context says when a request can come off the waiting list** (G1.7, no dead button). `GET
  /staff/relief-operations/{intake_id}/decision` (and the `current` of a decision outcome) adds
  `capabilities.back_to_review`, shaped as `approve` and `decline` (`{ allowed, reasons[] }`): allowed when the request
  is on the waiting list and the person has Approve relief, the same checks as the back-to-review route. Otherwise
  `reasons` gives `DECISION_STAGE_REQUIRED` (not on the waiting list) and/or `MISSING_ACTION` (Approve relief). A client
  that finds no `back_to_review` is on an older server and should not offer the action. Added field only.
- **Contacts: no "Working" without a phone** (E6.4). `POST /staff/coordination-contacts/{id}/availability` with
  `reported_available` for a contact whose `phone` is empty answers 422 `DIRECTORY_AVAILABILITY_NO_PHONE`, "This
  contact has no phone number, so its line can’t be marked working. Add a phone number first." Not working and Unknown
  still save; an edit already clears the line status.
- **Handoffs name the sender** (E2.38, brief E item 4). New handoffs store `sender_user_id`, `sender_person_id` and
  `sender_office_id` (the incident's office when it was sent). `GET /staff/command-incidents/{id}/handoff` and the
  receiving inbox `GET /staff/command-receiving` items add `sender_name`, `sender_office_name` and
  `destination_office_name` (the `reference` was already there). A handoff sent before this reads its sender from the
  incident's "handoff requested" history; null when that can't be told. All optional; nothing renamed.
- **Disaster lists say open or completed** (F4.1, FI-39). Items of `GET /staff/command-events` and the `events` of
  `GET /staff/disaster-report-context` add `state` (`active`, `monitoring` or `completed`; a disaster saved without one
  reads `active`), `open` (false once completed) and `ended_on`. All optional; nothing renamed.
- **Relief requests by barangay** (M11). `GET /staff/relief-intakes` takes `barangay` (name) or `barangay_id`, as the
  other lists do: only that barangay's families' requests; a barangay outside the person's barangays is refused with
  403 `OUT_OF_SCOPE`, an unknown one with 400 `VALIDATION_FAILED`. Each row's and the detail's `family` adds `barangay`
  and `barangay_id`. The list already left out requests outside the person's barangays. Added fields only.

## Unreleased: the resident's tracking lines in plain words (23 Dec 2026)

No contract change; only the default tracking messages, used when staff write none:
- A review that finds the report not actionable: "Staff reviewed your report. The office will not send a team for it."
  (was "Staff reviewed the report: not actionable"). A duplicate: "Staff reviewed your report. It is the same as another
  report, which the office is handling."
- A review that needs more information: "Staff need more details about your report. Please check your messages from the
  office." (was "Staff review pending").
- A closure sent back: "The office is still working on your report." (was "Response update recorded").

## Unreleased: archive relief operations; the operation each relief request is in (22 Dec 2026)

OpenAPI refrozen. Additive: two new routes, two new optional query parameters, new response fields and one new status
value; nothing removed or renamed, no request field made required. No migration (the new field lives in the
operation's data; an operation without it reads as not archived).

- **Archive an operation.** New `POST /staff/relief-cycles/{id}/archive` and `POST /staff/relief-cycles/{id}/unarchive`,
  body `{ client_uuid, expected_version }` (strict), answer the operation (`CycleView`). Same action (Manage relief
  catalogue), scope, exact retry and `VERSION_CONFLICT` as close; one audit row (`relief.cycle_archived`,
  `relief.cycle_unarchived`). Only a closed operation is archived: `closed_at` set (a closed draft counts) or made
  inactive once started, the close route's own "already closed"; one that reads closed only because `closes_at` has
  passed is closed first. Else 409 `RELIEF_OPERATION_NOT_CLOSED`; already archived 409 `RELIEF_OPERATION_ARCHIVED`.
  Unarchive clears `archived_at` (it reads closed again); not archived 409 `RELIEF_OPERATION_NOT_ARCHIVED`.
- **Answers.** Operations always carry `archived_at` (null when not archived). `status` adds `archived`, worked out
  first. Create and edit take `archived_at` as read-only and ignore it, like `status`, so a client may send back what it
  read; it changes only through archive and unarchive.
- **While archived** the operation is not edited (`PATCH /staff/relief-cycles/{id}`) or closed, and no rule is saved
  (`PUT /staff/relief-programs/{program_key}/rules/draft`) or published for it: 409 `RELIEF_OPERATION_ARCHIVED`
  (`details.cycle_id`). A rule draft that already names it shows the preview issue `RELIEF_OPERATION_ARCHIVED` on
  `cycle_id`. The rule form's `options.cycles` still lists it (inactive, as a closed one).
- **List filter.** `GET /staff/relief-cycles` takes optional `archived`: `include` (the default, as before), `exclude` or
  `only`. The filter is part of the query, so `next_cursor` pages over the filtered operations only. The data port's
  `list` takes the same optional `range` as `find` (memory, file and Postgres adapters; repository contract test).
- **The operation of a relief request.** `GET /staff/relief-intakes` items and `GET /staff/relief-intakes/{id}` (and the
  `current` of a start-assessment answer) carry `operation: { id, code, name } | null`, always present: the operation
  named by the request's current step-2 mapping (the operation of the rule it is mapped to), null before it is mapped.
  Read for the page only: two reads per page. The queue takes optional `cycle_id` (uuid): only requests whose current
  mapping names that operation, filtered before paging (one read for the whole list, which stays bounded at 500);
  a cursor from another filter is refused (400) as before.

## Unreleased: draft relief operations and the distribution plan (relief redesign stage C, 21 Dec 2026)

OpenAPI refrozen. Additive: one new route, new optional request fields, new response fields and one new status value;
nothing removed or renamed, no request field made required. No migration (the new fields live in the operation's data).
Owner's decisions (21 Dec 2026): stock is held for a family on hand-out day, so a plan reserves nothing; it is checked
against stock when saved and shown against stock when read.

- **Draft operations (C1).** `POST /staff/relief-cycles` and `PATCH /staff/relief-cycles/{id}` take optional `draft`
  (absent means false; left out of an edit it stays as it was, and `draft: false` on a started operation is no change).
  Answers always carry `draft`. `status` adds `draft`, worked out first, except that a closed operation (`closed_at`)
  reads `closed`, so closing a draft puts it away. A draft is never open: it is not offered in step 2
  (`GET /staff/relief-operations/{intake_id}`, mapping refuses it as before with `MAPPING_REFERENCE_REQUIRED`), the rule
  form's `options.cycles` leaves it out, the allowance and hand-out holds treat it as not open, `close-impact` reads
  `open: false`, and the older staff and resident relief requests refuse it (409 `RELIEF_OPERATION_DRAFT`). A rule is
  not published for a draft: the rule draft's preview carries the issue `RELIEF_OPERATION_DRAFT` on `cycle_id`, and
  `POST /staff/relief-programs/{program_key}/rules/publish` answers 409 `RELIEF_OPERATION_DRAFT` (`details.cycle_id`).
  Started with an edit `draft: false` (normal `expected_version`); `draft: true` on a started operation is 409
  `RELIEF_OPERATION_NOT_DRAFT`.
- **Distribution sites (C2).** Create and edit take optional `sites` (at most 61; left out of an edit they stay):
  `{ id (uuid, made by the client), barangay_id, warehouse_id, item_id, planned_quantity, starts_at?, ends_at?, note? }`
  (`note` up to 500; the optional ones also take null). Answers always carry `sites` (`[]` when none); each site carries
  `starts_at`, `ends_at` and `note` (null when not set) and `planned_quantity` at the item's decimal places. Checks:
  400 `VALIDATION_FAILED` (`details[0]`: `path` such as `/data/sites/0/planned_quantity`, `field`, `site_id`) for a
  repeated id, a second site for the same barangay and item, an end not after the start, or a quantity that is not above
  zero or has more decimal places than the item; 422 `RELIEF_SITE_BARANGAY` (no such barangay, or not one of the
  operation's `barangay_ids` when set), `RELIEF_SITE_WAREHOUSE` (no such warehouse, archived, another office),
  `RELIEF_SITE_ITEM` (no such item, archived, another office), each with `details` `{ site_id, field, <field>, reason }`
  (`NOT_FOUND`, `NOT_SERVED`, `INACTIVE`, `OTHER_OFFICE`). **Stock check:** for each warehouse and item, the planned
  quantities of the operation's sites together must not be more than the warehouse can give now: the available stock
  (on hand less reserved and set aside) of its counted batches (opening declared) of the item in the item's unit whose
  expiry is known and not past today (Manila) or does not apply. Else 409 `RELIEF_SITE_SHORT` with `details`
  `{ warehouse_id, item_id, planned, giveable, site_ids }`. The stock is checked only when the sites change (sending
  back the sites as read is no change) or a draft is started; the other site checks also run when the barangays served
  or the office change. An unrelated edit of an operation never fails because stock has moved.
- **Plan read (C3).** New `GET /staff/relief-cycles/{id}/plan` (the same read access as the operation): `{ cycle_id,
  sites: [{ id, barangay_id, warehouse_id, item_id, planned_quantity, giveable_now, approved_waiting, handed_out,
  handed_out_quantity, unit_code }], server_time }`. `giveable_now` is the stock check's figure now. A request counts for
  a site when step 2 mapped it to this operation, its barangay is the site's and its item the site's: approved or
  reserved (`approved_waiting`), or released, delivered or received (`handed_out`, and `handed_out_quantity` the
  quantity released). Bounded: it reads the requests in those stages in the plan's barangays touched since the
  operation was made, and over 2000 is 409 `TOO_MANY_RECORDS`, never a partial count.
- **Hand-out warehouse (C4).** `GET /staff/relief-operations/{intake_id}/stock-options` adds `site_warehouse_id`: the
  warehouse the request's operation plans for its barangay and item, null when none. A suggestion for the portal to
  preselect; the choices are not narrowed.

## Unreleased: relief warehouses, items and operations carry more; set aside and transfer stock (relief redesign stage B, 21 Dec 2026)

OpenAPI refrozen. Additive: two new routes, new optional request fields, new response fields and movement kinds; nothing
removed or renamed, no request field made required, no error code changed. No migration (the new fields live in the
records' data).

- **Warehouses (B1).** `POST /staff/relief-warehouses` and `PATCH /staff/relief-warehouses/{id}` take optional `address`
  (up to 300 characters) and `description` (up to 1000), trimmed; `null` clears one, and an edit that leaves one out
  keeps it. Warehouse answers (and `inventory.warehouses` in `GET /staff/relief-context`) always carry both, `null` when
  not set; the context list also carries `active`. Archive stays `active: false`. Opening and receiving into an archived
  warehouse were already refused and still are, with the same 422 `RELIEF_STOCK_RECEIVE_UNSUPPORTED`
  (`details.reason` `REFERENCE_INACTIVE`); `details.inactive` (`warehouse` or `item`) now says which.
- **Item category (B2).** Items take optional `category`: `food`, `water`, `hygiene`, `shelter`, `medical`, `clothing`,
  `other` (`null` clears it). Item answers and `inventory.items` always carry it, `null` when not set.
- **Receipt reference (B3).** `POST /staff/relief-lots/{id}/receive` takes optional `fields.reference` (up to 120
  characters): a delivery receipt or PO number. It is kept on the movement and the original (`original.reference`).
  Ledger rows (`GET /staff/relief-items/{id}/ledger`) always carry `reference`, `null` when none.
- **Set aside and release (B4).** New `POST /staff/relief-lots/{id}/quarantine` with `client_uuid`, `expected_version`
  (the lot's), `quantity`, `reason` (required, up to 500) and `direction` (`set_aside` or `release`). Setting aside moves
  up to the available stock into quarantined; release moves up to the quarantined stock back; on hand never changes.
  The count-correction rules: Adjust stock, the actual staff identity, an explicit office and warehouse assignment
  (Super Admin too), a counted batch (`RELIEF_OPENING_UNKNOWN`), `client_uuid` replay with the same details (else 409
  `IDEMPOTENCY_CONFLICT`). Movement kinds `stock_quarantine` and `stock_unquarantine` with before and after; one audit
  row (`relief.stock_quarantine` / `relief.stock_unquarantine`). Answer: `{ original, current, server_time }` (the
  original adds `direction`, `source`, `reason`). Errors: 409 `RELIEF_QUANTITY` (`details.available` or
  `details.quarantined`), 422 `RELIEF_STOCK_QUARANTINE_UNSUPPORTED` (`REFERENCE_INACTIVE`), 409 `RELIEF_STOCK_UNIT_CHANGED`.
- **Transfer (B5).** New `POST /staff/relief-lots/{id}/transfer` with `client_uuid`, `expected_version` (the source lot's),
  `to_warehouse_id`, `quantity`, optional `reference` (up to 120) and `reason` (up to 500). Up to the available stock of
  a counted, unexpired batch whose expiry is known (or not applicable) moves to another active warehouse of the same
  office in the caller's relief scope, in one transaction: the source loses it on hand and the batch with the same item,
  code and expiry there gains it. A missing destination batch is made (as `POST /staff/relief-lots` makes one) and
  opened at zero. Movements `stock_transfer_out` and `stock_transfer_in` share `transfer_id` and `reference` and name
  `counterpart_warehouse_id` and `counterpart_lot_id`; one audit row (`relief.stock_transfer`). Adjust stock and an
  explicit assignment to the source warehouse, as for a count correction; stock may leave an archived warehouse. Answer:
  `{ original, current, destination, server_time }`; `original` (kind `stock_transfer`) has `transfer_id`, `quantity`,
  `reference`, `reason`, and `from` / `to` (lot, warehouse, movement, versions, before and after; `to.lot_created`).
  Errors: 422 `RELIEF_TRANSFER_SAME_WAREHOUSE`, 409 `RELIEF_TRANSFER_OTHER_OFFICE`, 422 `RELIEF_WAREHOUSE_INACTIVE`,
  422 `RELIEF_TRANSFER_EXPIRY_UNKNOWN`, 422 `RELIEF_TRANSFER_EXPIRED`, 409 `RELIEF_QUANTITY` (`details.available`),
  409 `RELIEF_TRANSFER_LOT_MISMATCH` (same code, other expiry there; `details.lot_id`), 409 `RELIEF_OPENING_UNKNOWN`
  (either batch uncounted; `details.lot_id` for the destination), 422 `RELIEF_STOCK_TRANSFER_UNSUPPORTED` (item inactive).
- **Stock reads.** `GET /staff/relief-stock-commands/{id}` also recovers set-aside, release and transfer commands (a
  transfer adds `destination`). Lots (`StockLot`) add `transfer` (`allowed`, `reasons`: the adjust reasons except an
  archived warehouse, plus `EXPIRY_UNKNOWN`, `EXPIRED`, `NOTHING_AVAILABLE`); setting aside follows `adjust`. The
  inventory context's `capabilities` add `quarantine_stock` and `transfer_stock`.
- **Operations (B6).** Cycle answers add `status`, worked out on every read and never stored: `closed` when closed
  (`closed_at`), inactive, or past `closes_at` (no requests are taken then either); `scheduled` while `opens_at` is
  ahead; `open` otherwise. Create and edit take optional `barangay_ids` (barangay ids, each once, at most 61; 400
  `VALIDATION_FAILED` with field `barangay_ids` for a repeat or unknown barangay); answers always carry it, `[]` when not
  set. A `status` sent back on create or edit is ignored, so a client may return every field it read.

## Unreleased: apply-role sets a barangay role's barangays; audit entries say when their role or account is gone (19 Dec 2026)

OpenAPI refrozen. Additive: one new optional request field and one new optional response field. Approved by Paul.

- `POST /staff/users/{id}/apply-role` takes optional `barangays` (barangay ids from GET /staff/access/catalog; names are
  accepted too). With a barangay role the person's barangays become exactly that list (each once, stored as names), in
  the same write and the same `staff_user.role.apply` audit entry (before/after show it). With a whole-LGU role: 400
  `VALIDATION_FAILED`, `details[0].path` `/barangays`; an unknown barangay the same. Sending it also needs the
  Permissions page (403 `NO_ACCESS`), as PUT /staff/users/{id}/grants does. Without it nothing changes.
- `GET /staff/audit-log` entries for a role or a staff account (`entity` `role` / `staff_user` with an `entity_id`)
  carry `entity_deleted`: true when the role was deleted or removed (built-in, `deleted_at`) or the staff account was
  removed. Left out on other entries. One roles read and one staff profiles read per page.

## Unreleased: roles carry their offices; built-in roles can be deleted and restored (owner, 19 Dec 2026)

OpenAPI refrozen. Additive: one new route, one new query parameter and one new optional field.

- `DELETE /staff/roles/{key}` deletes built-in roles too (still 409 `ROLE_IN_USE` while anyone holds it); `ROLE_BUILT_IN`
  is no longer returned. A built-in role is kept as removed (`deleted_at`), so the next start does not add it back from
  core/roles.ts. Removed roles are left out of `GET /staff/roles` and `GET /staff/roles/{key}` (404) and can't be given.
- **Offices on the role (option A).** Roles read and take `offices`: per Sakuna section (`command`, `alert`, `damage`,
  `report`, `evacuation`, `relief`) a `mode` (`own`: the role's office, `all`, `list` with `office_ids`, `none`). Listed
  offices must exist (400 `VALIDATION_FAILED`, field `offices`); changing it needs Grant. The portal gives it to a person
  with the role.
- `GET /staff/roles?removed=true` lists the removed built-in roles; new `POST /staff/roles/{key}/restore` (Grant) puts
  one back as it was. Audited (`role.restore`). Creating a role whose key a removed built-in role uses says to restore it.
- A role that sets no `offices` reads with the offices the role rulings give its people on apply-role (the MDRRMO roles:
  their own office, and every office for `damage`), so the portal shows what giving the role does. Null when no ruling
  gives any. Same field, no schema change (owner, 19 Dec 2026, Access control alignment).
- `PATCH /staff/users/{id}` with a `role_title` that is not the held role's title (or for a removed role) clears `role_key`:
  they no longer count as one of the role's people. The portal's Put back uses it when the earlier role is not in the list.

## Unreleased: relief appeals, closing an operation and make-up packs (relief plan 4.1, 4.6, 4.8, 4.10; 18 Dec 2026)

OpenAPI refrozen. Additive: four new routes, new optional fields; nothing removed or renamed, no field made required.

- **Appeal (plan 4.8, D7).** New `POST /citizen/relief-intakes/{id}/appeal` (`reason`, at least 10 characters): once per
  decline, within 30 days (Manila, inclusive). The request goes to `appeal_under_review` (the app shows Under Review) and
  back to staff in To review. Errors `RELIEF_APPEAL_ALREADY_USED`, `RELIEF_APPEAL_WINDOW_CLOSED` (`last_day`),
  `DECISION_STAGE_REQUIRED`. The resident's intake adds `appeal` (`allowed`, `last_day`, `sent_at`, `reason`); the staff
  decision read adds `appeal`, and `POST .../decision` decides it again ("Approve on appeal" runs the normal checks,
  "Keep the decline" needs a reason). The decline it answers is kept.
- **Closing an operation (plan 4.1).** Cycles take an optional `kind` (`regular`, `disaster`; a disaster needs its
  `event_id`: 422 `RELIEF_OPERATION_EVENT_REQUIRED`) and read `closed_at`, `closed_by_user_id`, `close_reason`. New
  `GET /staff/relief-cycles/{id}/close-impact` (programs, approved, under review, waiting) and
  `POST /staff/relief-cycles/{id}/close` (Manage relief catalogue; a reason; 409 `RELIEF_OPERATION_CLOSED`). A closed
  operation takes no new requests; packs approved in it stay valid until their hold ends.
- **Make-up packs (plan 4.6, D6).** The decision read adds `make_up_evaluation` (the same checks without the allowance;
  one make-up per period: `RELIEF_MAKEUP_LIMIT`). `POST .../decision` with `make_up` (`reason_code`: `missed_handout`,
  `left_off_list`, `lost_or_damaged`, `large_family`, `other` with a note) and that binding saves the pack as
  `make_up_pending`. New `POST /staff/relief-operations/{intake_id}/make-up-approval` (new action Approve make-up packs;
  403 `RELIEF_MAKEUP_SELF_APPROVAL` for the person who asked) approves it, or refuses it with a reason (the request is
  declined). Ruling `relief_make_up_approver` gives existing MDRRMO head holders the action.
- **Family size (plan 6.2).** `GET /citizen/relief-intake-context` adds `family.members`, the number of people on the
  family record, which the app shows above the request form.
- **Requests waiting (plan 4.10).** The Sakuna summary's `relief.pending_review` counts the families' own requests to
  review in the barangays the person may see, no longer the old staff-draft queue.

## Unreleased: relief allowances, the waiting list and approvals that are not stranded (relief plan, owner's decisions D1–D10, 18 Dec 2026)

OpenAPI refrozen. Additive: new optional fields, new stages, two new staff routes and one resident route; nothing
removed or renamed, no request field made required (`expected_cycle_id` became optional).

- **Approvals are not stranded (plan 4.2).** Publishing a program's rule again (a new relief operation, or a new
  allowance) no longer blocks the hand-out of earlier approvals, their QR codes or requests under review, while the rule
  gives the same item in the same unit and its operation is open (or, once closed, while the pack is held). Revoking
  the rule ("Stop giving relief now") still blocks them. `POST /staff/relief-distribution-references/resolve` takes
  `expected_cycle_id` optionally. New `GET /staff/relief-programs/{program_key}/rules/revoke-impact` counts the
  approved (and reserved), released, under-review and waiting requests before a revoke.
- **Allowance (plan 4.3, D1–D5).** The rule form takes `allowance_period` (`rolling_days`, `calendar_week`,
  `calendar_month`, `once_per_operation`), `allowance_days_raw`, `allowance_evacuation_days_raw`,
  `allowance_count_from` (`received`, default, or `approved`), `allowance_cap_raw`, `large_family_min_raw` and
  `large_family_extra_raw`; published material carries `coverage.allowance`. A rule with an allowance is checked against
  the family's own clock across every operation of the program: `RELIEF_NOT_YET_ELIGIBLE`, `RELIEF_PENDING_PACK`,
  `RELIEF_OPERATION_CAP_REACHED` (and `COVERAGE_ALREADY_ALLOCATED` for once per operation) as evaluation reasons. The
  decision read (`GET /staff/relief-operations/{intake_id}/decision`) adds `allowance` (next pack date, last pack, the
  allowance in words). Rules without an allowance keep their repeat rule.
- **Waiting list (plan 4.5).** New `POST /staff/relief-operations/{intake_id}/waiting-list` (Approve relief) puts a
  request the allowance says "not yet" to on stage `waiting` with `eligible_from` (the next pack date, a Manila day);
  from that day it reads, lists and is decided as `under_review` by itself. The staff queue takes `stage=waiting`;
  To review includes waiting requests whose day has come. The resident is told (notice `relief.waiting`, ruling
  `relief_waiting_notice`).
- **One open request per family (plan 4.5).** `POST /citizen/relief-intakes/{id}/submit` answers 409
  `RELIEF_REQUEST_ALREADY_OPEN` with `existing_intake_id` when the family already has an open request.
- **What the family can get (plan 6.1).** New `GET /citizen/relief-eligibility` (contract `S07-RELIEF-ELIGIBILITY-1`):
  per relief program, whether the family can get a pack now, the next pack date, the last pack date and the allowance
  in words, and the family's open request.
- New request stages `waiting`, `make_up_pending` and `appeal_under_review` (the last two for the make-up pack and
  appeal steps that follow; a resident reads a make-up pack waiting for approval as `under_review`).

## Unreleased: a role keeps which emergency contacts it gives (owner, 18 Dec 2026)

OpenAPI refrozen. One optional field added; nothing removed or renamed, no request field made required.

- `contacts` on `Role` (`GET /staff/roles`, `GET /staff/roles/{key}`) and on `POST /staff/roles` and
  `PATCH /staff/roles/{key}`: `{ lgu, office_ids, barangay_ids }`, or `null` when not set. `lgu: true` is every
  contact; otherwise at least one office, in the listed barangays (none: every barangay). Offices and barangays must
  exist (`VALIDATION_FAILED`, field `contacts`); ids are kept once each, sorted. Changing it needs Grant, like the other
  role fields, and is in the role's audit entry. The portal copies it to a person's contacts area when it gives them the
  role and they have none; the server does not apply it by itself.

## Unreleased: the MDRRMO works all of Sakuna (owner, 15 and 17 Dec 2026)

OpenAPI unchanged. Built-in role access only.

- **Built-in roles** (portal `roles.ts` re-vendored at `fca5d43`; `GET /staff/roles`, `GET /staff/roles/{key}`,
  `POST /staff/users/{id}/apply-role`): `mdrrmo` and `mdrrmo-staff` open every Sakuna sub function except the two sample
  tools. New for both: Barangay preparedness, Relief & logistics, Damage & needs and Reports & executive for the staff,
  Centre configuration, Evacuation planning and Centre administrative review, and the work on evacuee records.
- The head holds every action. The staff hold all but the deciding ones: publishing, closing, approving or sending an
  advisory, approving readiness or relief, validating or consolidating an assessment, managing disasters, closing
  improvements, sharing a centre profile, and deciding or revoking an administrative review. So MDRRMO staff record and
  send damage assessments, and the head does that and validates them.
- Ruling `mdrrmo_full_sakuna` brings existing holders up once, at boot, and the same is given with the role later: the
  MDRRMO office for Reports & executive and for relief, and every office for damage assessments. Relief warehouses and
  centre assignments stay the Super Admin's step.

## Unreleased: who follows up a need is picked by name (Kim, 17 Dec 2026)

OpenAPI refrozen. One operation added; nothing removed or renamed, no request field made required.

- `GET /staff/damage-owners?office_id&barangay_id` (`listDamageNeedOwners`) lists, by name, the staff who can be named as
  accountable for a need in that office and barangay: the same rule the save applies, without turned-off accounts. Same
  access as `GET /staff/damage-owners/{personId}`, which stays.

## Unreleased: a map pin no longer cancels a center's approval (Kim, 16 Dec 2026)

OpenAPI unchanged. One rule relaxed; nothing added, removed or renamed.

- `PATCH /staff/centre-profiles/{id}` keeps the content revision when only `latitude`, `longitude` or `location_source`
  changed. The setup stays linked, an approved readiness stays approved, and check-ins go on. Public sharing still ends,
  as with any edit, so residents see the new pin once the center is shared again. A pin saved together with any other
  change raises the revision as before. The CSV import follows the same rule.

## Unreleased: a center's status on its own, and its manager and approver together (Kim, 16 Dec 2026)

OpenAPI refrozen. Three operations and two response fields added; nothing removed or renamed, no request field made required.

- `POST /staff/centre-profiles/{id}/status` (`setManagedCentreStatus`) changes only the reported status (Standby, Open,
  Full, Closed). Public sharing, the content revision, and with them the readiness approval and setup, stay as they were,
  and residents see the new status at once. The full edit (`PATCH`) still ends sharing, as before. Same access as an
  edit: `Edit centre profiles`.
- `GET /staff/centre-readiness/{id}/team` (`getCentreReadinessTeam`) names who sends the center for approval and who
  approves it; for someone who may assign, also who can be chosen.
- `PUT /staff/centre-readiness/{id}/team` (`setCentreReadinessTeam`) sets both in one save, under the rules of the
  existing assignment route: two different people (`READINESS_SAME_PERSON`), never oneself
  (`READINESS_SELF_ASSIGNMENT`), and only someone whose access already allows it (`READINESS_PERSON_ACCESS`). That
  includes seeing every family recorded at the center (`sees_inside` on each person): without it they could neither send
  nor approve.
- Saving the team also gives the manager `View` on Center configuration and the approver `View` on My work queue (the
  notification bell), when they lack it (`has_access` on each named person). Nothing else they hold changes, the
  save's audit entry lists it (`access_given`), and they are told. Taking the role away leaves that access in place.
- Evacuation family identities (the list, one family, and the Resident ID lookup) add `registration`: null when the
  family isn't registered for evacuation yet, else its `id` (null when an office outside yours registered it) and
  `present_member_ids`, the members checked in now.
- `GET /staff/centre-readiness/{id}` (and each readiness outcome's `current`) adds `families_inside`: the names of the
  families with someone present, how many people each has (`members`), and who can still be checked in
  (`not_checked_in`). It is outside `basis`, so it is not part of what is approved.
- `GET /staff/centre-readiness/{id}` and `GET /staff/centre-readiness-commands/{id}` now leave a read entry in the audit
  log (`centre_readiness.read`, `centre_readiness.command_read`), like the other reads that name evacuees.
- A center's saved count is matched on who is in which room (`placement_hash`, added to `basis` and `counter`, optional),
  no longer on their needs or household details. Saving a need, or correcting a phone number, for someone inside used to
  stop every arrival and check-out at that center until it was sent and approved again. Needs are still checked against
  the rooms on each arrival. A count saved before this is matched as it was, until its next arrival, check-out or approval.
- Staff notices: each newly named person is told, and the approver is told when a center is sent for approval.

## Unreleased: the Super Admin may give themselves a relief review assignment (owner, 15 Dec 2026)

OpenAPI unchanged. One rule relaxed; nothing added, removed or renamed.

- `PUT /staff/relief-intake-assignments/{person}` (and its control read and command recovery) now lets the Super Admin
  give themselves an assignment, usually `tulong_overall`, so they see and act on every submitted relief request. It
  was refused before (`SUPER_ADMIN_IMMUTABLE` / `SELF_EDIT`). It is an ordinary recorded assignment and is revoked the
  same way. Everyone else still cannot edit their own access, and nobody else can edit the Super Admin.

## Unreleased: offices and disaster events by name in the coordination context (designer, 15 Dec 2026)

OpenAPI refrozen. One response field added; nothing removed or renamed, no request field made required.

- `GET /staff/coordination-context` (`getCoordinationContext`) adds `choices: { offices, events }`, each `{ id, name }`
  sorted by name: the offices and disaster events the person may give a contact. Those in their directory access when
  it lists any, else every one (up to 200). Names only; it grants nothing. The portal's contact form and directory
  access page show these as pickers instead of ID boxes.

## Unreleased: sign-up codes for email or mobile (Kim, 15 Dec 2026)

OpenAPI refrozen. Three operations and one optional request field added; nothing removed or renamed, no request field
made required. See [signup-codes.md](signup-codes.md).

- `POST /citizen/register/email-code` (`sendSignupEmailCode`) emails a 6-digit code (5 minutes; one per address per
  60 seconds). `POST /citizen/register/email-code/verify` (`verifySignupEmailCode`) checks it (5 tries, single use).
- `POST /citizen/register/phone-proof` (`exchangeSignupPhoneProof`) takes the Firebase phone sign-in token the app got
  on the device for the mobile number being registered.
- Both answer with a `contact_token` (one hour). `POST /citizen/register` accepts it as `contact_token` and, when the
  server sets `SIGNUP_CONTACT_VERIFICATION=required`, refuses sign-up without one (`400 CONTACT_NOT_VERIFIED`,
  `CONTACT_MISMATCH`, `CONTACT_EXPIRED`). Default `off`: sign-up works as before.

## Unreleased: one-screen advisory review (owner, 14 Dec 2026)

OpenAPI refrozen. Three request fields are no longer required, and one rule moves from the schema into the service;
nothing removed or renamed, no request field made required, no path, operationId or enum changes.

- **Review and approval** (`POST /staff/alert-advisories/{id}/review` and `/approve`): `source` (the evidence source)
  may be left out or sent blank. The portal now asks one confirmation for review and approval and sends the three
  `checks` as before. A review or approval without a source stores `source: null` in `review` / `approval`.
- **Publish** (`POST /staff/alert-advisories/{id}/publish`): `reason` may be left out or sent blank; the history entry
  then has an empty reason. Withdraw and supersede still require `reason`, now worded "Withdrawal/supersession reason
  is required".
- **Edit** (`PATCH /staff/alert-advisories/{id}`): `reason` may be left out while the draft has no review or approval.
  Once one is recorded, an edit that changes the content without a reason is refused with `400 VALIDATION_FAILED`,
  `details[0].path` `/reason`, "Correction reason is required", as before. Adopting a legacy advisory
  (`POST /staff/alert-legacy-advisories/{id}/adopt`) still requires `reason`.

## Unreleased: What to do is optional (owner, 14 Dec 2026)

OpenAPI refrozen. One advisory content field is no longer required; nothing removed or renamed, no request field made
required, no path, operationId or enum changes.

- **Advisory content:** `protective_action` (the app's "What to do" panel) may be left out, sent as null or sent blank,
  like `assistance`, because the message often already says what to do. It is stored as null when left out or blank,
  and the resident's copy (`Public`) returns null for it, which the app already handles by leaving the panel out. As
  before, a filled-in `protective_action` is withheld from residents once the advisory is no longer current. The review
  and approval `checks.action` confirmation is unchanged.

## Unreleased: a shorter advisory form (owner, 13 Dec 2026)

OpenAPI refrozen. Four advisory content fields and the hand-off confirmation note are no longer required; nothing
removed or renamed, no request field made required, no path, operationId or enum changes.

- **Advisory content** (`content` on `POST /staff/alert-advisories`, `PATCH /staff/alert-advisories/{id}` and every
  response carrying it): `authority_source`, `assistance_source` and `source_url` are staff-only and the app never
  showed them, so they may be left out, sent as null or sent blank. `assistance` (the app's "Available assistance"
  panel) may be left out too, since many advisories offer none. Each is stored as null when left out or blank, and the
  resident's copy (`Public`) returns null for it, which the app already handles by leaving the panel out.
  Older clients that still send them are unchanged.
- **Wording:** errors name the fields as the portal form now labels them: `protective_action` reads "What to do" (the
  heading residents see in the app), `push_text` "Push text" and `sms_text` "SMS text".

- **Hand-off confirmation** (`POST /staff/command-receiving/{id}/acknowledge`, owner 13 Dec 2026): `acknowledgement`
  (the portal's "Note for your confirmation") is optional and may be left out or sent blank; it is stored as an empty
  string. Confirming with the receiver's own account is the confirmation. `reference` ("Coordination reference") on
  `POST /staff/command-incidents/{id}/handoff` stays required.

## Unreleased: after the end-to-end test (11 Dec 2026)

OpenAPI refrozen. New response fields on the duplicate pairs and on verification submissions, and one new optional
query parameter; nothing removed or renamed, no request field made required, no path, operationId or enum changes. One
meaning change on an existing field (`decided_at` / `decided_by` of a Revoked verification submission) and new resident
notice wording, below. The items marked 11 Dec 2026 were decided by the team on the owner's behalf.
- **Staff duplicate pairs** (`GET /staff/duplicates`, `GET /staff/duplicates/{id}`, and the pair returned by
  `POST /staff/duplicates/{id}/resolve` and `/reopen`): `match` stays what the matcher found when it flagged the pair (it
  is never re-scored, and a pair is not settled because an account changed). New `match_now` (`{ rule, fields, score }`,
  the same comparison on the two accounts as they are now, or null when they no longer match by any rule) and
  `details_changed` (true when `match_now` is null or has another rule, other fields or another score). A page can then
  say the details changed since the pair was flagged instead of showing "Same name" beside two different names.
- **Resident duplicate alerts** (`GET /citizen/duplicates`, `POST /citizen/duplicates/{id}/resolve`): `matched` stays as
  flagged; new `matched_now` (the details that match now, or null) and `details_changed`, with the same meaning.
- **`GET /staff/command-people/{personId}`**: unchanged contract. Its two reads by person are now indexed on Postgres
  too (migration 0017).
- **`GET /staff/evacuation-family-identities`** (`listScopedEvacuationFamilyIdentities`, 11 Dec 2026): new optional
  `q`, a name search. 2 to 100 characters after trimming (1 character is 400 `VALIDATION_FAILED`; empty means no
  search), ignoring case and accents; a family matches when its family name, its head's name (also as "Last, First") or
  any member's name contains it. One request reads at most 200 of the office's families (in the order of the plain
  picker), so a page can hold fewer than `limit` families, or none, while `next_cursor` is set: follow `next_cursor`
  until it is null to search them all. `unavailable` counts the matching families left out. Cursors are the plain
  picker's, so a client can switch between the two. Without `q`, unchanged.
- **Verification submissions** (`VerificationSubmission`: `GET /citizen/verification` `current`, and the citizen
  submit and respond replies; `GET /staff/verification-queue` rows; `GET /staff/verification/{id}` `submission` and
  `history[]`; the `submission` of `POST /staff/verification/{id}/decision` and
  `POST /staff/residents/{id}/verification/revoke`), 11 Dec 2026: new `revoked_at` and `revoked_by` (the staff name),
  null unless the submission is Revoked. A revocation no longer writes over the approval: for a Revoked submission,
  `decided_at` / `decided_by` are now when and by whom it was **approved** (they were the revocation). `rejection.when`
  stays the revocation time. A submission revoked before 11 Dec 2026 lost its approval: it reads `decided_at` /
  `decided_by` null, and `revoked_at` / `revoked_by` hold what `decided_*` held. Clients that showed `decided_by` as the
  revoker of a Revoked attempt should show `revoked_by`, and can list the approval from `decided_*`.
- **Resident notices for incident reports** (11 Dec 2026):
  - `case.command.closure_review`: the body adds, on a new line, the `public_message` staff sent with
    `POST /staff/command-incidents/{id}/closure` ("Update the resident sees"), as `case.command.responding` already did.
  - `case.command.closed`: for a report closed after a review found it not actionable, "Your report is closed. Staff
    found nothing a response team could act on, so no team was sent. Thank you for reporting."; a duplicate, "Your
    report is closed. Staff found it is about an incident already reported, and it is followed up with that report.
    Thank you for reporting.". Otherwise unchanged.
  - New `case.command.responders_arrived` (`Incident report <ref> · Processing` / "Responders have arrived at the
    reported location.", and the staff's `public_message` on a new line; `data.kind` `arrived`; deep link
    `milagros://command-reports/<id>`), from the new event `command.responders_arrived`: the first
    `POST /staff/command-incidents/{id}/response` with `action: arrived` since the current dispatch, on an SOS or report
    a resident sent. When that is also the first response, it is sent instead of `case.command.responding`. No notice
    for the other response actions. On by the ruling `command_arrival_notice` (setting `resident_case_notices`).
- **Postgres store** and **auth**: no contract change. Reads by a unique key can use its index on Postgres; the
  per-request auth checks read their two independent inputs at once (nothing cached or skipped).

## Unreleased: families without the app can be registered as evacuees (owner decision, 10 Dec 2026)

OpenAPI refrozen. One new response field, and one response field that can now be null; no request, path, operationId or
enum changes.
- **Owner decision.** A family that is in the household records but whose resident account has no app sign-in (added by
  staff at a desk, or imported) can be registered as evacuees and served through arrival, departure, transfer and
  checkout. Staff confirm who they are in person; no app notice goes to them. A blocked account, a turned-off sign-in
  and a household record needing correction are still refused (`EVAC_ACCOUNT_BLOCKED`, `EVAC_IDENTITY_INCONSISTENT`).
  Relief, Resident ID QR and the resident's own screens still need an app sign-in.
- **`GET /staff/evacuation-family-identities`** and **`GET /staff/evacuation-family-identities/{id}`**: such a family is
  listed (it is no longer counted in `unavailable`), with the new `app_sign_in: false` and `identity:
  "manual_confirmation_required"`. `app_sign_in` is true for every other family.
- **Evacuation family records** (`POST /staff/evacuation-families` and every response carrying the registry aggregate):
  `owner_user_id` is null for such a family. Clients that treated it as always set must allow null.

## Unreleased: more fixes from the end-to-end test (10 Dec 2026, evening)

OpenAPI to refreeze. One new operation and new response fields (two on preparedness history, one on citizen command
reports, one optional on tracking updates, two optional on command resource history); a field that was always null now
carries a number; the preparedness history's order and cursor change; one new resident notice. Nothing removed or
renamed, no request field made required.
- **`GET /staff/alert-followup-owners`** (`listAlertFollowupOwners`, new): `?community_id=<uuid>` (required, else 400
  `VALIDATION_FAILED`) answers `{ items: [{ person_id, display_name }] }`, sorted by `display_name`: exactly the people
  `POST /staff/alert-advisories/{id}/followup` accepts as `owner_person_id` for that community (an enabled staff account
  with the community's advisory office, a Super Admin needing none, its barangay in scope, and Advisories & alerts View).
  Same guard as `GET /staff/alert-followup-owners/{personId}`: Manage advisory followup, else 403; 403
  `ALERT_OFFICE_UNASSIGNED` / `ALERT_OFFICE_OUT_OF_SCOPE` / `OUT_OF_SCOPE` for the community's office or barangay; 404 for
  an unknown community.
- **Advisory audience** (`audience.communities[]` in every advisory bundle and `GET /staff/alert-advisories/{id}/audience`):
  `unresolved_registered` is the community's own figure, the residents with the app in its barangay whom none of the
  advisory's communities reaches (communities in one barangay share it). It was always null. The advisory's
  `unresolved_registered` total is unchanged. **`POST /staff/alert-advisories/{id}/publish`**: 409
  `COVERAGE_FOLLOWUP_REQUIRED` now names only the communities where this figure, `missing_phone` or `missing_device` is
  above 0; before, the total made every community need a follow-up.
- **Advisory content** (`POST /staff/alert-advisories`, `PATCH /staff/alert-advisories/{id}`): an empty `body` is
  400 `VALIDATION_FAILED` with "Message text is required" (it said "Authoritative body"), the portal's label for it.
- **`GET /staff/barangays/{id}/preparedness/history`** (`getBarangayPreparednessHistory`): newest first by
  (`created_at`, `id`), with a keyset cursor; a cursor from before reads as 400 `INVALID_CURSOR` (reload the history). Each
  row has `actor_name` and `actor_role`, the staff person who acted and their role title at the time (null on rows recorded
  before and on system rows, never guessed). A validation change with no evidence edit is `reason: "validate:<state>"`
  (`validate:validated`, `validate:pending`, `validate:draft`); it was `edit::reopened:`. Evidence and planning-check
  saves keep `edit:<changed fields>:reopened:<checks reopened>`.
- **`GET /staff/verification-queue`** (and the `submission` in decision results): each row has `latest_attempt` (true on
  the resident's latest attempt) and `latest_verification_status` (as on resident rows). A Rejected attempt with a later
  one is history; the portal no longer lists it as waiting for the resident.
- **`POST /staff/command-incidents/{id}/verify`** (`decision: not_actionable` or `duplicate`): the resident who filed
  the report gets the new notice `command.review_outcome` (`Incident report <ref> · Under Review`; body: "Staff reviewed
  your report and found nothing a response team can act on, so no team will be sent." or "… found it is about an
  incident already reported. It is followed up with that report."; `data.outcome`), from the new event
  `command.review_recorded`, in place of a phase notice and only when the finding is new. It is on by the ruling
  `command_review_outcome_notice` (setting `resident_case_notices`). The tracking line is "Staff reviewed the report: not
  actionable" or "Staff reviewed the report: a duplicate of another report" instead of "Staff review pending".
- **`GET /citizen/command-reports`, `GET /citizen/command-reports/{id}`, `POST /citizen/command-reports`**: new
  `review_outcome` (`not_actionable` | `duplicate` | null) while that review stands (also through closure review and
  closure); null after an edit, a reopening or a validation.
- **`case.command.closure_review` notice**: when closure was proposed straight from Submitted (the not-actionable or
  duplicate path) the body is "Staff reviewed your report and are closing it without sending a response team." instead of
  "The response is finished and is being verified before your report is closed."
- **Tracking updates** (`tracking[]` on citizen command reports, `public_updates[]` on staff incidents): optional `kind`
  on a responder update (`en_route`, `arrived`, `assistance_started`, `evacuees_transported`, `escalation`, `update`, the
  `action` of `POST /staff/command-incidents/{id}/response`). Absent on other updates and on updates recorded before.
- **`GET /staff/command-resources/{id}/history`** (`listCommandResourceHistory`): `allocated:<assignment id>` and
  `released:<assignment id>` rows carry `incident_id` and `incident_ref` (the incident's IR-YYYY-#### reference), null
  when the assignment can no longer be read; absent on other rows.

## Unreleased: fixes from the end-to-end test (10 Dec 2026)

Additive (OpenAPI refrozen: five new response fields and one new error code on an existing 403; nothing removed,
renamed or made required in a request; no path, operationId or enum value changes). One behaviour change on an existing
nullable field: a withdrawn advisory's `title` is no longer null for residents.
- **`GET /staff/evacuation-family-identities`** (`listScopedEvacuationFamilyIdentities`): a family that cannot be
  registered as it stands (`EVAC_ACCOUNT_BLOCKED` or `EVAC_IDENTITY_INCONSISTENT` on the single lookup) no longer turns the
  whole page into that error; it is left out, and the new `unavailable` counts how many on this page were. A page can hold
  fewer than `limit` items while `next_cursor` is set.
- **`PATCH /staff/barangays/{id}/preparedness`** (`patchBarangayPreparedness`): `validation.state: "validated"` by the
  user who recorded the current evidence, or while viewing as someone, is 403 `INDEPENDENT_VALIDATION_REQUIRED` with a
  message the portal can show ("You recorded this assessment, so someone else must validate it…"). The assessment has
  `recorded_by_user_id` (who last changed a field; absent on assessments last changed before this release). Returning
  to pending or draft, planning checks and publication are unchanged.
- **`GET /staff/residents`, `GET /staff/residents/{id}`, `GET /staff/registry/people`**: `latest_verification_status`
  (`Pending Review` | `Resubmitted` | `Approved` | `Rejected` | `Revoked` | null), the latest verification submission's
  status, as `GET /staff/verification-queue` names them. `Revoked` tells a revoked resident from a rejected one; the account
  `status` stays `Rejected` for both (the canonical label). `Rejected` with `info_requested: true` is an open info request.
- **`GET /citizen/alert-advisories/{id}`, `GET /citizen/alert-feed`, `GET /citizen/alert-notifications/{id}`**: a
  `withdrawn` advisory now returns its `title` (it was null), so the app can show "Withdrawn · <title>", as the inbox row
  already reads "Withdrawn: <title>" (BE-05). Body, authority, source, level, dates, audience label and actions stay null.
  A `superseded` advisory is unchanged (`title` null; `replacement_id` when a current replacement is public).
- **`PUT /citizen/household`** (`updateCitizenHousehold`): a stale `expected_version` is 409 `VERSION_CONFLICT` only
  when the save would change something. The same save sent again (the app retrying after a lost reply, with the version
  it read before) answers 200 with the saved household and writes nothing. There is no idempotency key on this route; the
  app needs no change.
- **`POST /staff/verification/{id}/decision`** (`decideVerification`): the same decision again by the same staff member
  (approve on an Approved submission; reject with the same reason and fixes; request_info with the same reason and
  message) answers 200 with the decision already recorded, and records nothing more. A different decision, or the same
  one by someone else, is still 409 `NOT_OPEN`.
- **`GET /staff/command-resources`, `GET /staff/command-resources/{id}`** (`listCommandResources`, `getCommandResource`):
  new `allocated_to` (always present, empty when free): `[{ incident_id, reference, unit_reserved, responder_person_ids }]`,
  each incident the unit is deployed on, or that holds a responder a dispatch of this unit would reserve (a team's roster,
  a vehicle's driver). `reference` is the incident's IR number (null if the incident cannot be read). Such a unit has
  `reason: "allocated_to_incident"` (new value of this free-text field) and `available_quantity: 0`. Other reasons are
  unchanged.
- **`POST /staff/command-incidents/{id}/dispatch`**: `CAPABILITY_SHORTFALL` (409) now says what is missing ("Still
  missing: medical, 1 persons (needs 5, selected 4)") and adds `details.shortfalls` (`capability`, `unit`, `needed`,
  `selected`, `missing`, one per short requirement); `details.capability` and `details.unit` are kept (the first one).
  `RESPONDER_ALREADY_ALLOCATED` (409) names the incident ("…already deployed on IR-2026-0010…") and has `details`
  `{ person_id, incident_id, reference, allocated_to }`. It is checked before readiness, so a team whose crew is out is
  refused as allocated even when its readiness has also expired. A unit itself deployed elsewhere is
  `RESOURCE_NOT_AVAILABLE` naming the incident, with `details.reason: "allocated_to_incident"` and `allocated_to`.
- **`GET /staff/normal-checkout/families/{id}`** and **`…/source-options`**: a counter read that cannot be used says why
  in `reasons[].detail` (code still `POPULATION_RECONCILIATION_REQUIRED`): "This center has no opening count yet…", "The
  center's saved count no longer matches its recorded stays…", or the refusal's own message followed by "Contact the
  coordinator…". It was the same "Contact the coordinator…" line in every case.
  Each `counter_reads[]` entry has a new optional `centre_label` (the center's current name, null if unreadable).
- **`GET /staff/registry/people`** and the registry exports/reports: same answer, read for the accounts in view only.
- Unchanged, for the record: revoking stores and returns the submission as `Revoked`; a "request more info" closes its
  submission as `Rejected` with `info_request` set (v1.1.1), so a history entry with `info_request` is an info request,
  not a rejection.

## Unreleased: contact audit names who acted (owner, 8 Dec 2026)

Additive (OpenAPI refrozen: two new response fields; nothing removed, renamed or made required; no path, operationId,
enum value or error `code` changes).
- **`GET /staff/coordination-contacts/{id}/audit`** (`getCoordinationProtectedAudit`): each item has `actor_name`, the
  signed-in staff person's display name as `GET /staff/audit-log` gives it, and `actor_role`, the role title that person
  held when they acted. Both are nullable: `actor_role` is null on rows recorded before this change (it is stored from
  now on, never guessed from today's role). They go to whoever may read that contact's audit (View coordination audit,
  in scope), as before; `actor_user_id` and `acting_person_id` still need View coordination private. No resident data.

## Unreleased: batch 4 decisions (owner, 8 Dec 2026)

No breaking change (no path, operationId, field, enum value, stored status or error `code` changes; OpenAPI unchanged).
- **Privacy requests.** `status_label` on `GET /citizen/privacy-requests` is now a canonical status label: `Submitted`
  (was "Received"), `Under Verification` (was "Checking your identity"), `Completed` (unchanged) and `Cancelled` (was
  "Declined"). A declined request does not read Rejected, which would promise the request appeal; privacy requests have
  none. The stored `status` values are unchanged (`Pending Review`, `Under Verification`, `Released`, `Rejected`).
- **Catalogue form steps** read in sentence case ("Personal information", was "Personal Information"), copied from the
  app's mock_catalog.dart; a request's stored answers keep the step words they were filed with.

## Unreleased: statuses, reference numbers and export file names (standards batch 4, owner, 6 Dec 2026)

No breaking change (OpenAPI refrozen for one description; nothing removed, renamed or made required; no path,
operationId, field, enum value, status value or error `code` changes). Clients read `error.code`, never the message.
- **Reference numbers.** A duplicate pair flagged from now on is numbered `DUP-YYYY-####` (was `DUP-####`); pairs
  flagged before keep their numbers, and `GET /staff/duplicates/{id}` still takes the id or either form of `ref`. Demo
  data (demo builds only): the seeded requests are `DOK-2026-0014`–`0017` and `TUL-2026-0004`–`0006` (were `DOK-0014`…,
  `TUL-0004`…), the paid one's receipt `PAY-2026-0014` (was `SAMPLE-PAY-0014`), the sample incident report `IR-2026-0001`
  (was `SAMPLE-IR-0001`); a store seeded earlier is renumbered on its next demo boot. Import template sample rows:
  `IR-2024-0001`/`0002`, `DV-2024-0001`, `CN-2024-0002`.
- **Export file names** (`Content-Disposition`; clients that match a name should match the new one): every export,
  report, PDF, template and data copy is `milagros-<what>[-<barangay>]-<YYYY-MM-DD>.<ext>` (Manila day; templates
  `milagros-<what>-template.<ext>`). The old → new list is in CHANGELOG.md. `GET /files/{id}/raw` now names a staff export
  or a data copy by the name it was made with (it was `<file id>.<ext>`); `GET /staff/evacuee-profiling/centres/{id}/export`'s
  description says the partial file's name ends `-partial-<day>.xlsx` (was `-PARTIAL.xlsx`).
- **Status words in text.** Status labels and stored values are unchanged. Texts that change: the overview and Sakuna
  exports name the `legacy_closed` phase "Closed before this system"; refusal messages a resident reads (cancel, replace,
  resubmit, the released document) say "Ready for pickup" where the status is Mark to Release.

## Unreleased: Dokyu Services catalogue and Requirements & forms are one sub function, services-catalogue (owner, 7 Dec 2026)

No breaking change (OpenAPI refrozen for two descriptions; nothing removed, renamed or made required; no path,
operationId, field, enum value or error `code` changes). Clients read `error.code`, never the message.
- **The old slug is still accepted on writes and mapped on reads.** `PUT /staff/users/{id}/grants` (`setStaffGrants`),
  `POST /staff/roles` and `PATCH /staff/roles/{key}` take `requirements-and-forms` (or "Requirements & forms") in a
  Dokyu grant's `subs` and store `services-catalogue` (no 400 `INVALID_GRANT`); sending both stores one. A stored grant
  or role that still names it reads as `services-catalogue` in `GET /staff/me` (`person.tabs`, `sidebar`),
  `GET /staff/users/{id}`, `GET /staff/users?include=access`, `GET /staff/roles` and `GET /staff/roles/{key}`. Whoever
  had either keeps the Services page.
- **Never listed.** `GET /staff/me` (`sidebar`) and `GET /staff/access/catalog` (`tabs[].subs`) no longer list
  `requirements-and-forms`; Dokyu's sub functions are Request queue, Services catalogue, Fees, Release & pickup.
- **Display name.** `GET /staff/access/catalog`: `services-catalogue` has `display_label` "Services" (was "Services
  catalog"); refusals read "No access to Services"; the portal search shows the page and its services under "Services".
- **OpenAPI text.** `listStaffServices` summary "Services / Programs (staff)"; `getStaffService` description names the
  catalog page as Dokyu Services (which Requirements & forms merged into) or Tulong Programs.

## Unreleased: wording and spelling in text people read (standards batch 3, owner, 6 Dec 2026)

Additive (OpenAPI refrozen: two new response fields and description/summary wording; nothing removed, renamed or made
required; no path, operationId, enum value or error `code` changes). Clients read `error.code`, never the message.
- **`GET /staff/access/catalog`** (`getStaffAccessCatalog`): each tab has `display_label` (what staff see; the
  `digital-id` tab reads "Resident ID", its `label` stays "Digital ID") and `item_labels` (display names for items
  whose stored name differs: "Milagros Resident ID" → "Resident ID"). `subs[].display_label` now gives the American
  spelling for the pages whose label carries the old one ("Evacuation centers", "Services catalog", "Center
  readiness", "Center administrative review", "Center configuration", "Center profiles"), and `action_labels` for the
  actions ("Prepare center readiness", …, "Manage relief catalog"). Grants keep the stored names.
- **Text fields whose wording changes:**
  - Notices: `request.cancelled` title "Application cancelled" for a Tulong application; the welcome body ("Your account
    is ready. Your resident number is MM-RES-…. Verify your identity to make Dokyu requests and Tulong applications.");
    `verification.approved` body ("Your Resident ID is active (resident number MM-RES-…). Dokyu requests and Tulong
    applications are now open to you."); `request.fee_assessed` body ends "Open the application to see how to pay." on a
    Tulong application.
  - A resident's own cancellation remark: "Cancelled by resident." / "Cancelled by resident: <reason>" (was "citizen").
  - Error messages (about 140): "citizen" → "resident"; British → American spelling; a message about one record names
    it as a request (Dokyu) or an application (Tulong); "birth date"/"birthdate" → "date of birth"; "Milagros ID" →
    "Resident ID". The full list is in the batch 3 report.
  - Resident ID: the scan log `reason` for a QR that is not ours ("Not a Resident ID QR"); the card template field
    labels "Resident number" and "Date of birth" (`GET /staff/id-templates`, keys unchanged); the release ID-check text
    "Resident ID ending 1234".
  - Duplicate pairs (`GET /staff/duplicates/{id}`): side `fields` read "Date of birth" (was "Birthday") and a missing value
    "Not recorded".
  - Exports: registry people column "Date of birth" (was "Birth date"), civil status and household option values in
    sentence case; overview export part names "From sign-up to Resident ID" and "Resident IDs", sector classes in
    sentence case; SitRep "Center" columns, "Center teams" and "Not recorded" for an unstated figure; American spelling
    in Sakuna export titles, headers and notes; the released-document PDF says the resident "requested" it and "Not
    recorded" for a missing "Released to" or receipt.
  - Imports: the residents and Tulong past-records templates' column "Date of birth" (was "Birthdate"; "Birthdate" still
    matches when reading a file).
- **Unchanged on purpose:** `/citizen/…` paths, `kind: citizen`, the history actor `Citizen`, the incident source
  `Citizen Portal`, status labels, reference numbers, option and enum values, error codes, access keys and slugs.

## Unreleased: a household's applications for the household page (owner, 7 Dec 2026)

Additive (OpenAPI refrozen: one new operation; nothing removed, renamed or made required).
- **`GET /staff/households/{id}/applications`** (`getHouseholdApplications`): the Dokyu requests and Tulong
  applications of a household's people with an account, for the household page's charts. Guard, `id` forms (household
  id, or the head's account id / resident number) and barangay scope as `GET /staff/households/{id}` (`403 OUT_OF_SCOPE`
  outside your barangays, `404 NOT_FOUND`). People read: the head and each member linked to a resident account whose
  barangay is in your scope. Their requests are the ones `GET /staff/residents/{id}/requests` lists in `items` for each
  of them (`possible` matches are not included). Query `months` (1 to 36, default 12; anything else
  `400 VALIDATION_FAILED`): only requests submitted from the 1st of the month `months - 1` months ago (Manila time).
  Reply: `household_id`, `months`, `from` (YYYY-MM-DD), `as_of` (ISO timestamp), `accounts` (people read), `items`
  newest first (`id`, `reference_no`, `kind` `dokyu`|`tulong`, `service`, `status` as stored, `submitted_at`,
  `closed_at`, `source`, `amount_centavos` from the payout or the imported release, else null, and `member`:
  `member_id` (null for the head), `account_id`, `name`, `relationship` ("Head" or the member's relationship)),
  `counts.dokyu` / `counts.tulong` (status → count, null for a withheld kind), `released_centavos` (cash released on
  the Tulong items counted, status Released or Completed; null when Tulong is withheld) and `withheld`, exactly as on
  the resident: Dokyu needs the Dokyu tab and Tulong the Tulong tab.

## Unreleased: sectors filter on the Residents overview (owner, 7 Dec 2026)

Additive (OpenAPI refrozen: four new optional query parameters and two new response fields; nothing removed, renamed or
made required on input).
- **`sector` on `GET /staff/resident-analytics`** (`getResidentAnalytics`): optional, one of `senior`, `pwd`,
  `solo_parent`, `voter`, `four_ps`, `farmer`, `fisherfolk` (the registry's keys, as `GET /staff/registry/people`
  `sector`); any other value is `400 VALIDATION_FAILED`. With it every block counts only residents in that sector, by
  the registry's rule (the record's flags; senior also by age 60+ today; living people who have not moved out):
  `registrations`, `verification`, `funnel`, `digital_id`, `channels` (accounts and staff-entered members),
  `demographics`, `series` and `compare`; `households.households` is the households with at least one member (the head
  included) in the sector. Scope (LGU or barangay) and `barangay_id` work as before. New response field `sector`
  (the key, or `null` without the filter), also echoed as `filters.sector`; the `summary` sentences name the sector's
  people ("2 persons with disability are registered.", "No senior citizens are waiting for verification now.").
- **`sector` on `GET /staff/overview-exports/{page}`** (`exportOverview`): the same values, applied to the residents
  page (the file equals the page, QA2-02) and named in the file's title; ignored by the other pages.
- **`sectors` on `VerificationQueueRow`** (`listVerificationQueue` items, `getVerification` `submission`, and the
  `decideVerification` reply's `submission`): the resident's sector keys in that order, by the same rule; `[]` when none
  is recorded.
- **`sector` on `GET /staff/verification-queue`** (`listVerificationQueue`): optional, the same keys (anything else
  `400 VALIDATION_FAILED`); only residents in the sector (living, not moved out), with `total` counted after it. With
  the default `status=open` its `total` equals the overview's `verification.waiting` for the same sector and scope.
- **`sector` on `GET /staff/registry/exports/households`**: the parameter was already accepted; the file now holds only
  households with at least one living member (the head included) in the sector. No schema change.
- **`sector` on `GET /staff/households`** (`listHouseholds`): optional, the same keys; only households with at least one
  member (the head included) in the sector, as the overview's `households.households` counts them. Neither list has a
  filter object, so the sector is not echoed there.

## Unreleased: people's names, barangays and offices in text people read (standards batch 2, owner, 6 Dec 2026)

Additive (OpenAPI refrozen: one new optional request field; field descriptions updated; nothing removed or renamed;
the refreeze also picks up batch 1's `amount_due` description). Names come from `src/lib/format-name.ts`.
- **`suffix` on `PATCH /staff/residents/{id}`** (`updateResident`): optional, trimmed, at most 10 characters, nullable.
  It is part of the locked name: the stored suffix (or empty/null when there is none) is accepted and changes nothing;
  any other value is `409 NAME_LOCKED` with `details.field: 'suffix'`. Endpoints that already took `suffix`, unchanged:
  `POST /citizen/register` (`registerCitizen`), `PATCH /citizen/profile` (`updateCitizenProfile`, `personal.suffix`,
  locked after verification like the rest of the name), `POST /staff/residents` (`addResident`), and the citizen
  registry and evacuee imports (a Suffix column). The Tulong past-records import (`tulong_history`) now has an optional
  Suffix column too (template column 5, after Middle name).
- **Text fields whose wording changes** (clients read `error.code`, never the message):
  - Names: advisory community members' `display_name` ("Juan Dela Cruz" → "Juan P. Dela Cruz Jr." when the resident has
    a middle name or suffix); a new incident report's stored `reporter`; relief `family_label` / `family.label` /
    `family.family_name` ("Juan P. Dela Cruz family") and the head's `name` in the relief intake family; the Affected
    people `farmers_fisherfolk[].name` of a family head (now the full name, like the members); the evacuee import's
    candidate `name`. The `POST /staff/exports` residents CSV `name` column and the registry households export's Head
    column read "Dela Cruz, Juan Pedro Jr.".
  - Barangays: registry report `summary` ("As of …, Barangay Tawad has …", "Barangay Tawad is the most complete …"),
    overview `summary` sentences ("… in Barangay Tawad …"), the `resident.transferred` notice body ("… from Barangay
    Tawad to Barangay Bacolod."), the Barangay updates `404 NOT_FOUND` messages, import row messages ("Barangay Tawad is
    outside your barangays."). Newly seeded barangay halls are named "Barangay Tawad Hall"; the certificate of a
    barangay-handled document reads "Issued on … at Barangay Tawad Hall."
  - Offices: `403 CASHIER_ROLE_REQUIRED` / `403 WRONG_LEVEL` messages ("Municipal Treasurer's Office"), the Barangay
    updates `403 MISSING_ACTION` message, the older-app incident acknowledgement body ("The Municipal Disaster Risk
    Reduction Management Office has seen IR-… and is responding."), and a newly seeded office directory (full office
    names, roles.ts head titles).

## Unreleased: dates, times and money in text people read (standards batch 1, owner, 6 Dec 2026)

Text only (OpenAPI unchanged apart from one field description; no field, path, enum value or shape changes; JSON
timestamps stay ISO and amounts stay integer centavos). Text the backend writes for people now follows one style, from
`src/lib/format-date.ts` and `src/lib/format-money.ts`: dates "24 Nov 2026", with a time "24 Nov 2026, 3:42 PM", always
Manila time; printed documents "24 November 2026"; CSV cells "2026-11-24 15:42"; money "₱1,234.00" (always two
decimals). Clients read `error.code`, never the message, so no client logic changes. Text fields whose wording changes:
- **Money, always two decimals:** request `amount_due` and `payment_instructions` ("₱1,250" → "₱1,250.00", "₱0" →
  "₱0.00"); the fee `POST /staff/requests/{id}/fee` stores in `fee` and quotes in the history note and the fee notice
  ("₱1,250" → "₱1,250.00"; fees saved before keep their text), and so the receipt `amount` that repeats it; the overview `summary` sentences ("₱1,500 was
  collected…" → "₱1,500.00 was collected…"); the dev checkout page. Payment and Tulong payout `amount` already read
  "₱1,234.00" (unchanged).
- **Events `date_label`** (and `/events` `date`) when staff leave it blank, and the sample events: day first ("Dec 8,
  2026" → "8 Dec 2026", "Oct 14–15, 2026" → "14–15 Oct 2026", "Nov 30 – Dec 1, 2026" → "30 Nov – 1 Dec 2026"). A label
  staff typed is kept as typed.
- **Registry reports** (`GET /staff/registry/reports/{key}`, JSON and files): `period` and `summary` "As of November 24,
  2026" → "As of 24 November 2026"; `generated` "… on November 24, 2026 3:42 PM by …" → "… on 24 November 2026, 3:42 PM
  by …". The list PDFs' "Made …" line reads "Made 24 Nov 2026, 3:42 PM".
- **Messages and labels with a date** (was "2026-11-24", a UTC day in some): `409 CHAT_CLOSED` ("This chat closed on 24
  Nov 2026, …", now the Manila day), the appeal `blocked` reason ("… ended on 24 Nov 2026."), the profile-photo cooldown
  message, the duplicate-account side labels ("Signed up 24 Nov 2026", "Verified since …", "Second sign-up, …",
  "Imported registry record, …"), Resident ID history `what` ("… valid until 24 Nov 2031") and the verify `reason`
  ("Expired on 24 Nov 2031"), the privacy erasure `reason` ("Kept until 24 Nov 2027 …"), the payment reconciliation
  `409 ALREADY_RECONCILED` / `409 NOT_RECONCILED` / `404` messages, import row messages (dates and "₱1,500.00"), and the
  "Disaster started" staff notice detail ("Started 24 Nov 2026 · …").
- **Files:** the `POST /staff/exports` CSV time columns (`registered_at`, `submitted_at`, `updated_at`, `paid_at`,
  `reported_at`) read "2026-11-24 15:42" in Manila time (were UTC ISO timestamps); `amount_php` stays a plain number
  ("1234.00"). Overview, Balita and Sakuna PDF/Word files print times as "24 Nov 2026, 3:42 PM" (the Balita workbook now
  has real date-time cells); the Dokyu certificate reads "Issued on 24 November 2026" (was "November 24, 2026"); the
  privacy data copy's README reads "Prepared 24 Nov 2026, 3:42 PM (Manila time, UTC+8)". The executive disaster report
  CSV/JSON (`generated_at`, `effective_cutoff`: ISO timestamps for machines, with `display_timezone`) is unchanged.

## Unreleased: "Ready for pickup" in the resident's Mark to Release notice (MO-15, Kim, 3 Dec 2026)

Text only (OpenAPI unchanged). The `request.ready` notification (inbox, push) a resident gets when a request reaches
Mark to Release: title "Ready for release" → **"Ready for pickup"**; body "`<service> · <ref>` is ready. Show claim
code XXXX when you pick it up." → **"`<service> · <ref>` is ready for pickup. Show claim code XXXX when you claim
it."** (without a claim code: "… is ready for pickup."). The status value stays `Mark to Release`, and the kind stays
`request.ready`. A staff-edited template for this kind still overrides the built-in text.

## Unreleased: look up my own command by client_uuid (BE-01, UI/UX review 3 Dec 2026)

Additive (OpenAPI refrozen: one new operation and one new schema, `OwnCommandLookup`; nothing removed or renamed).
- New **`GET /staff/command-commands/{client_uuid}`** (`getOwnCommandCommand`): whether a Sakuna command & response
  command the signed-in staff person sent with this `client_uuid` was saved, for the portal to settle a command whose
  reply it never got. Any signed-in staff person; no new permission and no Command & response grant needed. Reads only
  the signed-in person's own commands (while viewing as someone, still the signed-in person's).
  - `200 { found: true, result_kind: 'case' | 'resource', result_id, incident_id, created_at }`: saved. `result_id` is
    the incident or resource the command changed; `incident_id` is null for a resource command; `created_at` is when
    the command was saved.
  - `200 { found: false }`: no saved command of yours with this `client_uuid`: unknown, another person's, or refused.
    A command is saved in the same transaction as its change, so a refused (4xx) or failed command is never found.
    Never 404, so a missing route stays distinguishable. To retry safely, resend the same `client_uuid`.
  - `400 VALIDATION_FAILED` (not a uuid), `401 UNAUTHORIZED` (no sign-in), `403 STAFF_ONLY` (a resident's token) or `403 NO_ACCESS`
    (no staff profile).

## Unreleased: occupancy for LGU-wide staff and the Relief distribution report (owner, 1 Dec 2026)

Additive (OpenAPI refrozen: one new operation, one new response field, one new dataset value and one optional query
parameter; nothing removed or renamed).
- `GET /staff/sakuna-analytics/evacuation-centres` (`getCentreAnalytics`): **`managed.data.basis`**
  `'assigned' | 'lgu_wide'`. `lgu_wide`: a Super Admin, or Centre readiness "View readiness private" with a whole-LGU
  Sakuna scope, reads every managed centre in the barangay filter without an assignment (it was denied
  `READINESS_CENTRE_UNASSIGNED` before). `assigned`: a narrower scope reads only its assigned centres, and with none the
  block is still denied `READINESS_CENTRE_UNASSIGNED`. `assigned_centres` keeps its name and counts the centres read.
- New **`GET /staff/sakuna-analytics/relief-distribution`** (`getSakunaReliefDistribution`): query `from`, `to`,
  `barangay_ids` (comma-separated, each in your Sakuna scope) and `event_id` (uuid or `none`). Returns `totals`
  `{ releases, families, releases_without_family, barangays }`, `by_barangay` `[{ barangay_id, barangay, releases,
  families, items: [{ item_id, item, unit, quantity, releases }] }]`, `by_item` `[{ item_id, item, unit, quantity,
  releases, families, barangays }]`, `newest` (25, newest first: `recorded_at, barangay, item, quantity, unit,
  warehouse`; no family or person) and `left_out` `{ no_barangay_recorded, outside_your_barangays }`. Quantities are
  exact decimal strings. Relief & logistics View and a relief office (none: 403 `RELIEF_OFFICE_UNASSIGNED`).
- `GET /staff/sakuna-exports/{dataset}` (`exportSakunaDataset`): new dataset **`relief-distribution`** (the same figures
  as one table) and optional query **`barangay_ids`**. Needs Export reports on Reports & executive (else 403
  `EXPORT_NOT_GRANTED`); audited as `sakuna.export`.

## Unreleased: Sakuna dashboard additions (owner, 30 Nov 2026)

Additive (OpenAPI refrozen: new optional response fields, two optional query parameters and one enum value; nothing
removed or renamed). Every new figure keeps the endpoint's own gate, scope and filters; older clients ignore it.
- `GET /staff/sakuna-analytics/incidents` (`getIncidentAnalytics`): **`active`** `{ total, with_location, items: [{ id,
  reference_no, type, barangay, phase, lat, lng, updated_at, sos }] } | null`. The command cases active now (every phase
  but `closed` and `legacy_closed`), the same set as `command.data.active_now`: your command office and event
  assignment and Sakuna barangays, with `barangay_id`, `event_id` (a disaster id, or `none`), `type` and `source`; the
  date range does not apply (it is now). `items`: newest `updated_at` first (then id), at most 200; `total` counts them
  all, `with_location` those with both coordinates. `lat`/`lng` are the reported coordinates (null without a location);
  every case listed is one you can open. `sos` is `type === 'sos'`. Older-app reports are not listed (they have no
  command phase). Null when the `command` block is denied or unavailable, or past the local bound.
- `GET /staff/sakuna-analytics/advisories` (`getAdvisoryAnalytics`): **`in_effect_items`** `[{ id, title, level,
  area_label, published_at, event_id }] | null`: the S04 advisories `managed.data.in_effect_now` counts, newest
  `published_at` first, at most 20; `area_label` is "Whole municipality" or the target communities by name (A to Z,
  comma-separated); `event_id` is always null. Null when `managed` is denied or unavailable. Older advisories are not
  listed. New query **`event_id`** (uuid or `none`): accepted, **not applied**, because advisories carry no disaster
  link; when sent, `not_available` has `{ metric: 'event_id', reason }`.
- `GET /staff/sakuna-analytics/evacuation-centres` (`getCentreAnalytics`): **`open_centres`** (centres with anyone
  checked in now) and **`families_sheltered`** (families with a member checked in now, each once), both under the
  roster's scope (Evacuee monitoring, your evacuation offices and barangays) and null when the roster is not readable.
  `families_sheltered` is new as a total (`roster.data.by_centre[].present_families` is per centre;
  `managed.data.present_families` covers approved readiness centres only). **`support_needs`** `{ families_sheltered,
  families_with_record, needs: [{ key, label, families }], by_centre: [{ centre_id, needs: { [key]: n } }] } | null`:
  from each sheltered family's household vulnerability record (any member). Keys and labels (the app's words), always
  in this order: `infant` (Infant), `senior` (Senior citizen), `pwd` (Person with disability), each a member marked
  "yes"; `medical` (Medical support during evacuation), `mobility` (Help with walking or moving),
  `assisted_evacuation` (Help to evacuate), each a member whose support is "required". A family counts once per need
  and may count in several; a family with no record counts in none (`families_with_record` says how many have one).
  Pregnancy and nursing are not recorded, so there is no such need. Needs Evacuee monitoring "View evacuee needs";
  **`support_needs_reason`** `ROSTER_NOT_AVAILABLE | NEEDS_NOT_GRANTED | null` says why it is null.
- `GET /staff/sakuna-analytics/summary` (`getSakunaSummaryAnalytics`): in `relief.data`, **`relief_by_barangay`**
  `[{ barangay_id, barangay, releases, families }]` (the releases in range by the barangay each was authorised for,
  distinct families; most releases first; only barangays in your Sakuna scope and the `barangay_id` filter) and
  **`relief_by_item`** `[{ item, quantity, unit }]` (`quantity` an exact decimal string, one row per item and unit
  code, item name A to Z). New query **`event_id`** (uuid or `none`) for the relief block only: releases whose relief
  intake is mapped to a relief cycle linked to that disaster; the review queue is then not counted
  (`pending_review_reason` gains **`NOT_BY_EVENT`**). `filters.event_id` echoes it.
- `GET /staff/overview-exports/sakuna`: the file adds "Active incidents now" (without coordinates), "Families sheltered
  and their needs" and "Advisories in effect now (S04)", each under the export gate of its block, and the relief lists
  in "Relief releases"; `event_id` reaches the relief block.

## Unreleased: Tulong people served by age (owner, 30 Nov 2026)

Additive (OpenAPI refrozen: three response fields added to the Tulong `classes` block; nothing removed or renamed).
- `GET /staff/service-analytics?kind=tulong` (`getServiceAnalytics`), `classes.data` gains `by_age`:
  `[{ band, count, display, suppressed, range }]` for the bands `0-17`, `18-59`, `60+` and `not_recorded`, always in
  that order. Each person with an approved Tulong application in the range (the people `approved_applicants` counts,
  under the same `from`/`to`, `barangay_id` and `service_key`) is counted once, by whole years on today's Manila date
  from the resident profile's birthdate; no profile or no birthdate is `not_recorded`. The bands add up to
  `approved_applicants`.
- **Small numbers (owner, 30 Nov 2026),** on the whole selection (not per barangay): with 1 to 4 approved applicants
  every band is hidden: `by_age_hidden_table` true, every `count` null, `display` "hidden", `suppressed` `hidden`, and
  `by_age_sentence` "Too few residents in this selection to show safely". Otherwise `by_age_hidden_table` is false,
  `by_age_sentence` null, and a band of 1 to 4 has `count` null, `suppressed` `under_5`, `display` "<5" and `range`
  {1, 4}; a band of 0 or 5 and more shows its exact count. None approved: every band is 0. Show `display` when `count` is
  null. The `by_class` figures are unchanged and unsuppressed. `compare=previous` does not compare the bands.
- `GET /staff/overview-exports/tulong`: the "Approved applicants by class" block writes the bands ("By age · 0-17" …,
  "<5" for a small band) or, when hidden, one "By age" row with the sentence.

## Unreleased: staff notices (owner, 27 Nov 2026)

Additive (OpenAPI refrozen: four operations, one tag and one optional response field added; nothing removed or renamed).
- **New `GET /staff/notices`** (`listStaffNotices`): the signed-in staff person's own system notices, newest first, with
  `category`, `unread=true`, `q` (words in the title or detail), `since` (ISO time), `limit` (1 to 100, default 30) and
  `cursor`. Answers `{ items, next_cursor, unread, counts }`: `counts` are the caller's unread notices per category
  (`imports`, `exports`, `advisories`, `access`, `sakuna`, `system`), ignoring `category` and `q`; `unread` is their
  sum. A row (`StaffNotice`) is `{ id, category, level (info|success|warning), title, detail, link, link_label,
  created_at, read_at }`; `link` is an in-portal path starting with "/" or null. `400 INVALID_CURSOR` for a cursor the
  server did not issue. Any signed-in staff person (the Super Admin too); citizens get `403`.
- **New `POST /staff/notices/{id}/read`** (`readStaffNotice`) → `{ notice }`: idempotent (the first read time stays);
  someone else's notice is `404 NOT_FOUND`. **New `POST /staff/notices/read-all`** (`readAllStaffNotices`), body
  optional (`{}`, `{ category }` or none) → `{ updated }`. Read markers: not audited.
- **New `POST /staff/notices/announce`** (`announceStaffNotice`) `{ title, detail?, link?, link_label?, client_uuid? }` →
  `{ sent }`: one `system` notice to every active staff person. The signed-in Super Admin only, not while viewing as
  someone (`403 FORBIDDEN` otherwise). `link` must be an in-portal path (`400 VALIDATION_FAILED`), `link_label` needs
  `link`. `client_uuid` is an optional addition to the agreed contract: sent again, nobody gets a second notice, no
  audit row, same `sent`. Audited (`staff_notice.announce`).
- **What writes notices** (each once per event, in the event's own unit of work): an import finished or undone (to who
  ran it); a background CSV export ready (to its requester); a scheduled broadcast sent, a broadcast that could not
  reach everyone, and an advisory send whose attempts could not all be delivered (to the sender); someone else changing a
  person's permissions, barangays, role, role title or office assignments (to that person); a disaster record started
  (to everyone who can open Sakuna › Disasters, except who started it); and announcements. docs/client-guide.md lists
  the wording and links.
- `GET /staff/settings/retention`: `last_sweep.staff_notices_removed` (optional; absent on runs before this change): the
  daily sweep removes staff notices older than 90 days.

## Unreleased: citizen password rule (owner, 26 Nov 2026)

Stricter input on one operation; no operation, field or status code added or removed (OpenAPI refrozen: one field's
description, `minLength` and example).
- `POST /citizen/register` (`registerCitizen`): `password`, when sent, must have at least 8 characters (at most 128) with at least 1 uppercase letter, 1 lowercase letter, 1 number and 1 special character (anything that is not a letter or a number; a space does not count). Letters and
  numbers from any alphabet count (`Ñandú-clave7` passes). It was 8 to 128 characters of anything. A password that
  breaks the rule answers `400 VALIDATION_FAILED` with one `details[]` item at path `/password`; the message names what
  is missing, for example `Password needs an uppercase letter and a number`. Clients branch on the code and the path,
  never on the message. This covers mock password registration and enabled Firebase Email/Password onboarding,
  including a retry of an unfinished onboarding (its password must meet the rule too). Registering with a Bearer token
  and no password is unchanged.
- No other route sets a citizen's password (there is no password change or reset route). Not checked, on purpose:
  `POST /auth/sign-in` and `POST /dev/auth/sign-in` (`password` stays 1 to 128 characters, so accounts made before the
  rule and the demo accounts, password `demo`, still sign in) and the staff mock-auth user creation
  (`POST /staff/users`, mock auth only).

## Unreleased: Dokyu and Tulong references read DOK and TUL (owner, 24 Nov 2026)

Visible format change; no operation, field or status code changed (OpenAPI refrozen: one description).
- `POST /citizen/requests` (and the staff walk-in filing) number a new Dokyu request `DOK-YYYY-####` and a new Tulong
  request `TUL-YYYY-####`, where they were `DR-YYYY-####` and `AR-YYYY-####`. The yearly counters carry on. Requests
  filed earlier keep their DR-/AR- numbers, and every route that takes a reference (`/citizen/requests/{id}`, its
  cancel, resubmit and appeal, the staff request routes, payments) still finds them. A client must not tell Dokyu from
  Tulong by the prefix: use the request's `category`/`kind`, or a notice's `data.service`.
- Demo builds (`SEED_DEMO_REQUESTS=true`): the seeded requests are `DOK-0014`..`DOK-0017` and `TUL-0004`..`TUL-0006`
  (were `SAMPLE-DOK-`/`SAMPLE-TUL-`), same ids; a server seeded before renumbers them, and their notices, on its next
  boot.
- The stored `reference_formats` system setting (not served by a route) reads `DOK-YYYY-####` and `TUL-YYYY-####`.

## Unreleased: import QA fixes (owner-approved, 24 Nov 2026)

Additive (OpenAPI refrozen: one operation, one optional request field and two response fields added; nothing removed or renamed).
- **New `POST /staff/centre-imports/{id}/rows`** (`commitCentreCsvRows`): up to 50 previewed centre rows in one request,
  each committed exactly as `POST /staff/centre-imports/{id}/rows/{key}` (its own ticket, `client_uuid`, decision,
  checks, result and audit row). The reply lists each row's `result`, or an `error` {code, message} for a row refused
  with 400/404/409/422 (the others go on). A batch sent again answers with the recorded results and saves nothing twice.
  A 200-row file is now 4 writes against the per-user write limit, not 200 (it stopped after about 150). 401/403/429
  stop the request; the rows before it stay saved and are recovered with `GET /staff/centre-imports/{id}`.
- Centre CSV: a line whose first cell starts with `#` is a note, not a row (the template's instructions and examples).
  Preview messages are in plain words with the template's column names ("Check these columns in this row: status
  (Standby, Open, Full or Closed)."), and a centre already in the list says so.
- `POST /staff/imports`: optional `total_rows` (the file's rows, from parse); `Import` adds `total_rows` (null on
  older imports), so an import that stopped partway can say how many rows were never sent.
- `Import` adds `undo_removed` {created, linked}: after undo, the records it removed by their rows' outcome (`counts`
  keep what the import did). Null before undo and on imports undone earlier.
- Evacuee lists: a family is saved whole or not at all. When the head's row (or, with no head, the first row) needs
  fixing, check and import mark the family's other rows "Family not saved because the head's row (row N) needs
  fixing." A family whose people an earlier import already listed in one family joins that family (and gives its
  centre to members listed under none), so a corrected file never splits a family in two.

## Unreleased: blank lines of the evacuee form are skipped, not errors (imports QA, 23 Nov 2026)

Additive (OpenAPI refrozen: two response fields added; nothing removed or renamed).
- `POST /staff/imports/{kind}/parse`: new `blank_lines`, the lines left out as blank that were not wholly empty (for a
  "N blank lines skipped" line). On the `evacuees` form (the LGU Pre-Disaster Profile) a line holding only row numbers,
  formula results such as 0, `-` or "Please choose" is blank; before, its empty numbered rows came back as rows and each
  read "Last name is missing. First name is missing.". An .xlsx formula saved without its result now reads empty, not 0.
- `POST /staff/imports/{kind}/check`: new `summary.blank`, the blank lines sent; they get no item. `POST
  /staff/imports/{id}/rows`: a blank line sent is saved as `skipped`, message "Blank line: skipped.". A row with a name,
  or with any other real value, is not blank: without a name it still fails as before.

## Unreleased: one "too many records" error, and lists that never stop at 500 (round 2, owner, 23 Nov 2026)

Additive (OpenAPI refrozen: optional query parameters and response fields added, one status documented on one route;
nothing removed or renamed).
- **New error code `409 TOO_MANY_RECORDS`**, `details: {max, what}`: a list, figure or check that must see every
  record and would see more than its bound refuses instead of answering from part of them. The message says what to
  narrow. It replaces these codes, which no client read: `ADVISORY_DELIVERY_LOCAL_LIMIT`, `ADVISORY_SEND_LOCAL_LIMIT`,
  `ALERT_AUDIENCE_LOCAL_LIMIT`, `ALERT_HISTORY_LOCAL_LIMIT` (409) and `ARRIVAL_LOCAL_LIMIT`, `CENTRE_LOCAL_LIMIT`,
  `CHECKOUT_LOCAL_LIMIT`, `CONFIG_LOCAL_LIMIT`, `COVERAGE_LOCAL_LIMIT`, `DIRECTORY_LOCAL_LIMIT`,
  `INTAKE_LOCAL_LIMIT`, `PLANNING_LOCAL_LIMIT`, `RULE_LOCAL_LIMIT` (503; now 409, documented on those routes), and
  `EVAC_LOCAL_LIMIT` (409). Unchanged, because the Admin Portal reads them: `ANALYTICS_LOCAL_LIMIT`,
  `REGISTER_LOCAL_LIMIT` (409), `READINESS_LOCAL_LIMIT`, `OVERVIEW_STOCK_LOCAL_LIMIT` (503), `RELIEF_LOCAL_LIMIT`
  (409); `COMMAND_ACTIVE_LOCAL_LIMIT` stays a valid `command_counts_reasons` value. `GET /staff/hotlines` documents 409.
- `GET /staff/disasters`: every disaster (it listed the first 500 and dropped the rest). Optional `limit` (1-200) and
  `cursor`; the reply adds `next_cursor` (null without paging, as before the whole list comes back). Past 5,000
  disasters: 409 `TOO_MANY_RECORDS`.
- `GET /staff/disasters/{id}/teams`: every centre in the person's barangays and every staff account (they stopped at
  500 centres and 1,000 staff). Optional `limit`/`cursor` page the centres in the same order; the reply adds
  `next_cursor`. The team history and the personnel CSV read every centre and staff account too.
- `POST /staff/disasters/{id}/sitreps`: a new SitRep counts every evacuation centre (it counted the first 500), every
  family its validated assessments name and every evacuee record. Saved SitReps are unchanged.
- Disaster figures (`GET /staff/disasters`, `GET /staff/disasters/{id}`): same fields, counted in the database.
- `GET /staff/command-overview`: `active_incidents` and `affected_barangays` are counted in full (a grouped count);
  they were null past 5,000 active cases. `command_counts_complete` is now always true.
- `GET /staff/disaster-report-context`: `events` lists every disaster (it listed the latest 100) and `roles` every role
  (it stopped at 500).
- No other shape changed. Behind the scenes (no contract change): GET handlers that only read run in read-only units
  of work that never wait for writes on Postgres (CHANGELOG, round 2 item 7).

## Unreleased: personal-data audit trail (owner-approved round 2, 23 Nov 2026)

No contract change (OpenAPI unchanged). `GET /staff/audit-log` now also lists staff reads of residents' personal data
(actions ending `.read`, `.list` and similar, `after: {route, params?, filter?}`), `file.url_issue` for a staff signed
URL to a resident's file, and residents' own writes (`actor_name: "Resident"`, `actor_user_id` the resident's user,
`after: {route, fields}` with field names only). In rows written from now on, personal values in `before`/`after` read
`"[withheld]"`; the keys stay. Details: `docs/security.md` (personal-data audit trail).

## Unreleased: a disaster's source is optional (owner, 23 Nov 2026)

Additive (OpenAPI refrozen: an input made optional, a response field made nullable; nothing removed or renamed). The
owner removed Source from the portal's "Start a disaster record" form.
- `POST /staff/disasters` and `POST /staff/damage-events`: `source` is optional. Omitted, `null` or blank (after
  trimming) is stored as `null`; a given source is kept as before (at most 1000 characters). An idempotent retry must
  send the same body, as before.
- `Disaster.source` (`GET /staff/disasters`, `GET|PATCH /staff/disasters/{id}`) and the damage event's `source`
  (`GET /staff/damage-events`) are `string | null`. Records started before keep theirs, and so do imported past
  disasters (a blank Source column still reads "Imported past report"). `PATCH` never took a source and leaves it as it is.
- SitReps and their CSV, Excel and PDF files never used the source; they work the same for a disaster without one.

## Unreleased: incident report chat (owner, 23 Nov 2026)

Additive (OpenAPI refrozen: six operations, one enum value and descriptions added; nothing removed or renamed). The
request chat (BE-10) for Sakuna incident reports: one chat per report a resident filed in the app, between that
resident and the Command & response staff who can open the report (tag `request-chat`).
- Resident: `GET /citizen/command-reports/{id}/chat?after=`, `POST /citizen/command-reports/{id}/chat/messages`
  `{client_uuid, body?, file_id?}` (201; the same `client_uuid` again 200), `POST /citizen/command-reports/{id}/chat/read`
  `{up_to}` (204). Opens like `GET /citizen/command-reports/{id}`: 403 `INCIDENT_NOT_OWNED` for another resident's report.
- Staff: `GET /staff/command-incidents/{id}/chat`, `POST /staff/command-incidents/{id}/chat/messages`,
  `POST /staff/command-incidents/{id}/chat/read` (the staff report routes' own path, `command-incidents`). Reading
  follows `GET /staff/command-incidents/{id}` (Command & response View, command office and disaster assignment,
  barangay scope); replying needs the Respond action (`can_reply`; 403 `MISSING_ACTION`). A report staff entered with no
  resident account: 409 `NO_RESIDENT_ACCOUNT`.
- Shapes are the request chat's: `ChatMessage` (`request_id` carries the report id), `ChatState` (`closed_reason` is
  `request_closed` for a report too), `ChatRequestCard` with `kind: "incident"`, `reference` the IR- reference,
  `type_name` the app's incident type ("Flooding"), `status` the app's label for the phase.
- Lists: `GET /citizen/request-chats` also lists the resident's reports (`kind: "incident"`, every report, as for
  requests); `GET /staff/request-chats` also lists incident chats with a message on reports the person can open;
  `kind=incident` filters to them. `ChatRequestCard.kind` and the staff `kind` filter gain `incident`. A client that
  only knows `dokyu` and `tulong` gets rows it cannot open with the request chat routes; skip `kind: incident` rows
  until the client handles them.
- Closing: open while the report is open; 30 days after it is closed (`closed` or `legacy_closed`) it reads only
  (409 `CHAT_CLOSED`); a reopened report opens its chat again.
- A staff or automatic message writes an inbox notice (`category: requests`, `kind: command.chat_message`, title
  `Message from <office>` / `Automatic reply from <office>`, deep link `milagros://command-reports/<id>/chat`, data
  `{case_id, ref}`) and a push; staff messages within 2 minutes of a notified one share it. Reading the chat marks
  those notices read up to that message. Every post is audited (`command.chat_message`, entity `command_incident`).
- The MDRRMO office (the office the app files reports under) joins the chat offices: `GET|POST /staff/chat-quick-replies`
  and `GET|PUT /staff/chat-settings` take it; editing needs Respond on Command & response.
- Incident chat photos (`chat_photo`) open for the resident, the sender and staff who can open the report only.
- Not an emergency channel. Nothing is returned for this; clients show "For emergencies call 911" on the chat.
- Package version not bumped, as for the other additive changes since 1.18.0.

## Unreleased: MDRRMO damage figures and hotlines (owner, 21 Nov 2026)

No contract change (no field, status code or operation changed). Access data only:
- The built-in `mdrrmo` role (`GET /staff/roles`) gains Sakuna › Damage & needs with View, Validate assessment,
  Consolidate assessments and Export reports; `mdrrmo-staff` is unchanged. Holders get it once (ruling
  `mdrrmo_head_damage_needs`, `access_ruling_mdrrmo_head_damage_needs` setting) with every office in
  `damage-office-access`, so `GET /staff/disasters`, `/staff/disasters/{id}` (`figures.damage`),
  `/staff/disasters/{id}/affected` and the disaster SitReps answer the MDRRMO head with the damage figures instead of
  null / 403 `NO_ACCESS`. `POST /staff/users/{id}/apply-role` with `mdrrmo` records `office_access` kind `damage`.
- Holders of `mdrrmo` and `mdrrmo-staff` with no Coordination directory scope row get `{lgu: true}` with empty
  office, barangay, event and centre lists (ruling `mdrrmo_directory_scope`; on apply-role `office_access` kind
  `directory`), so `/staff/coordination-contacts` lists and writes for them without `PUT /staff/coordination-access/{id}`.
  `GET /staff/coordination-context` and `GET /staff/coordination-access/{id}` report the stored row as before. An
  existing row is never replaced. Publish and revoke still need the head's actions (403 `MISSING_ACTION` for staff).

## Unreleased: BE-27 Sakuna summary answers Reports and preparedness holders (20 Nov 2026)

No contract change (no field, status code or operation changed). `GET /staff/sakuna-analytics/summary` now answers anyone
who opens Damage & needs, Relief & logistics, Barangay preparedness or Reports & executive; before, only the first two.
Blocks outside the person's pages read as `denied`, never 0. The MDRRMO head (Reports & executive to manage disasters,
no Damage or Relief) had a 403, so the portal's Reports & executive board showed "You do not have access to this" and
the Sakuna overview read Reports as not in access. Someone with none of the four still gets 403 `NO_ACCESS`.

Also: `GET /citizen/alert-feed`, `/public/alert-feed`, `/citizen/alert-advisories/{id}` and the notification target no
longer return an advisory that was withdrawn or replaced before it was ever published (`published_at` null and not an
older-app advisory). It never reached a resident, so the app listed a "Withdrawn · do not act on this message" row out
of nowhere. Published-then-withdrawn advisories are unchanged.

## Unreleased: Sakuna trends by month over two years (Kim, 20 Nov 2026)

OpenAPI refrozen: a value added to an enum; nothing removed. Sakuna analytics trends (`/staff/sakuna-analytics/*`, and
centre flows) use `bucket: "month"` (points start on the 1st) for ranges over 731 days; ranges still go up to 3660 days.
Day (up to 92 days) and Monday-week buckets are unchanged.

## Unreleased: test data labels on a demo staging server (Kim, 20 Nov 2026)

No contract change. New setting `TEST_DATA_LABELS` (`shown` default, `hidden`). With `hidden` every overview reply
sends `test_data: false` and `test_data_reasons: []`, so the portal shows no "Test data" badge or "Test stock" chip.
`test_payments_only` is unchanged. Production refuses `hidden`. The SitRep PDF now says "a disaster" for the kind Other
(it said "a other") and "an" before a vowel.

## Unreleased: SitRep exports (Kim, 20 Nov 2026)

OpenAPI refrozen: a query parameter and fields added; nothing removed.
- **GET `/staff/disaster-sitreps/{id}/export?format=csv|xlsx|pdf`** (default `csv`, so the old URL still works). File name
  `SitRep-<number>-<disaster-slug>-<cut-off date, Manila>.<ext>`. Same access as before; reads, not audited (as before).
  - `csv`: long format `Section, Item, Figure, Value` (the CSV gained the `Item` column: `All` for totals, the barangay,
    centre or type for breakdown rows).
  - `xlsx`: sheets Summary, Affected by barangay, Sectors, Incidents by barangay, Incidents by type, Damage by barangay,
    Centre teams, Evacuee lists, Evacuee sectors (real dates and numbers; "<5" stays text).
  - `pdf`: an A4 written report: cover block (title, disaster, kind, signal, state, reporting period in Manila time,
    prepared by), an executive summary composed from the figures, then sections for affected population, sectors, damage
    to houses, incidents, centres and teams, evacuees on record and relief, with stat boxes, bar charts and tables;
    "page X of Y" on every page. A part the generator could not see, or that was empty, says so in one sentence.
- **SitReps freeze their breakdowns.** `content.detail` on POST `/staff/disasters/{id}/sitreps` and GET
  `/staff/disaster-sitreps/{id}`: `affected.by_barangay` (families, people, sector cells), `incidents.by_barangay` and
  `incidents.by_type`, `damage.by_barangay` (families, people, houses), `teams.by_centre` (centre, barangay, team size,
  has leader), `evacuees_recorded.by_centre` and `.sectors` (sector counts of 1 to 4 as "<5"). A part is null when the
  generator could not see it; `detail` is null on SitReps saved earlier, and all three files then say breakdowns were not
  saved.
- `Figures.damage.by_barangay[]` (GET `/staff/disasters`, `/staff/disasters/{id}`) also carries `houses_total` and
  `houses_partial`.

## Unreleased: small fixes (Kim, 20 Nov 2026)

OpenAPI refrozen: fields added and a limit widened; nothing removed.
- **Sakuna figures take long ranges.** GET `/staff/sakuna-analytics/incidents`, `/evacuation-centres`, `/advisories` and
  `/summary` (and the advisory export that shares their range) accept ranges of up to 3660 days (10 years, for historical
  imports) instead of 366; longer is still 400 VALIDATION_FAILED "Choose a range of at most 3660 days". Each source stays
  bounded by ANALYTICS_LIMIT rows. The section overviews keep 366.
- **Household members show a death or a move out.** Staff household members (`StaffHousehold.families[].members[]`) carry
  `deceased_on`, `moved_out_on` and `moved_to`, and mobile family members (`MobileFamilyMember`, GET
  `/citizen/household` and the member writes) carry `deceasedOn`, `movedOutOn` and `movedTo`: set by an approved
  barangay update, null otherwise.

## Unreleased: Sakuna history imports (Kim, 20 Nov 2026)

OpenAPI refrozen: one operation added (`listDisasterEvacueeRecords`), fields and enums widened; nothing removed. Postgres
migration `0012_evacuee_records.sql` (table `evacuee_records`). Completes Sakuna restructure step 8 (imports and offline
templates). Three kinds on the shared import engine, on Sakuna › Reports & executive (View) with the new action
**Import records** (given to no role; the Super Admin has every action).
- **`disasters`** (past disasters): name\*, kind\* (`Hazard`; bagyo, baha, lindol, guho, sunog … understood), signal level
  (`Level`), start date\*, end date (blank: the start), source (blank: "Imported past report"), notes. Each row is a
  completed disaster (`damage_events`, state `completed`, `ended_on`). Duplicate: the same name and start date. Undo keeps
  a disaster anything points at (incidents, assessments, SitReps, reports, teams, relief, handoffs, evacuee lists).
  Municipal staff only.
- **`incidents`** (past incident reports): reference no., date reported\*, barangay\*, type\* (command types; synonyms),
  what happened\*, location, reported urgency, people affected, outcome, status (Closed only), disaster (a recorded
  disaster: its name, or "name (YYYY-MM-DD)"; per-value remap). Each row is a Command & response case in phase
  `legacy_closed` with its `incidents` mirror (same id), both dated the file's day; `intake_source` `import:<IMP ref>`;
  the reference no. (else a new IR number) is its `ref`. Duplicate: the same reference no.; else the same day, barangay,
  type and title. Undo removes reports unchanged since.
- **`evacuees`** (past evacuee lists, the LGU Pre-DisasterProfile form): tied to one disaster with the new optional
  **`context: {event_id}`** on `POST /staff/imports` and `POST /staff/imports/{kind}/check` (required for this kind:
  400 `CONTEXT_REQUIRED`, 404 unknown disaster; other kinds refuse a context). `Import` gains `context`. Families: a
  Head row starts one, until the next Head or a change of Family #. Rows go to `evacuee_records` (not live admissions),
  linked to the registry (`person_link {kind: individual|member, id}`) on one name-and-birthdate match. Duplicate: the
  same person (name and birthdate) for the disaster.
- **Parse** (all kinds): a column the header names twice (or not at all) takes the heading above it ("PERSON WITH
  DISABILITY · Male"); rows end above a TOTAL row; rows of only form fillers ("-", "Please choose") are blank.
- **Template**: `GET /staff/imports/evacuees/template` is the LGU form itself, empty (`Pre-DisasterProfile-template.xlsx`).
- **`GET /staff/disasters/{id}/evacuee-records`** (`listDisasterEvacueeRecords`, `?centre&q&cursor&limit`) →
  `{items: [EvacueeRecord], next_cursor, totals: {families, people, by_centre: [{centre, families, people}], sectors:
  {pwd, solo_parents, four_ps, pregnant, lactating, seniors}}}`. Municipal staff who can open Evacuee monitoring, Damage &
  needs or Reports & executive (View), and the Super Admin.
- **Widened.** Disaster `figures.evacuees_recorded {families, people} | null` (GET /staff/disasters, /{id}) and SitRep
  `content.evacuees_recorded` (CSV: "Evacuees on record (imported lists)"), never mixed into live centre counts. Register
  `source.channel` gains `imported`; `source` filter (register, analytics, overview export) gains `imported`; analytics
  `by_source` gains `imported`, and imported reports are left out of timings. `GET /staff/sakuna-analytics/incidents`
  `event_id=none` now also applies to `active_now`.
- **Data port.** `Repository.insert(data, {created_at?})`: a historical row's own time (used by imported reports only).

## Unreleased: historical imports (Kim, 20 Nov 2026)

OpenAPI refrozen: eleven operations (tag `imports`) and one request route added, some fields widened; nothing removed.
Postgres migration `0011_imports.sql` (tables `imports`, `import_rows`; index `requests.link_key`). Existing records are
brought in from a spreadsheet (.xlsx or CSV, read on the server; 5 MB and 5,000 rows at most), one engine for every kind.
- **Permissions.** Actions registered, given to no role (the Super Admin has every action): **Import residents** on
  Residents › Resident registry, **Import past records** on Tulong (per programme item, under Applications).
- **Kinds.** `residents` (the citizen registry: households by household number; the head becomes an unclaimed registry
  record: a resident account and profile with no sign-in, `user_id` null, status Unverified, source `Imported`; the others
  household members) and `tulong_history` (MSWDO past assistance: each row a closed Tulong application with the file's
  dates and status, Released, Rejected or Cancelled, source `Imported`; a release also gets its payout).
- **`GET /staff/imports/{kind}/template`** (`downloadImportTemplate`): the .xlsx template (columns, two example rows,
  Instructions sheet).
- **`POST /staff/imports/{kind}/parse`** (`parseImportFile`): `{filename, content_base64, sheet?}` → `{columns, rows,
  row_numbers, header_row, suggested_mapping: {fields: {field: column|null}, values: {}}, fields: [{key, label, required,
  kind: text|date|number|enum, options?, hint}]}`. Writes nothing. 400 `FILE_UNREADABLE`, `FILE_TOO_LARGE`, `TOO_MANY_ROWS`.
- **`POST /staff/imports/{kind}/check`** (`checkImportRows`): `{mapping: {fields, values?}, rows: [{row_no, values,
  choice?: {link_to?, skip?}}]}` → `{items: [{row_no, outcome: ok|error|duplicate|linked|possible, messages, candidates?
  (≤5 {id, name, detail}), normalized}], summary}`. Writes nothing. 400 `MAPPING_INCOMPLETE`.
- **`POST /staff/imports`** (`startImport`): `{client_uuid, kind, filename, columns?, mapping}` → 201 `Import` (ref
  `IMP-YYYY-NNNN`, status `open`). Replay-safe by `client_uuid` (409 `IDEMPOTENCY_CONFLICT`). Audited `import.start`.
- **`POST /staff/imports/{id}/rows`** (`saveImportRows`): `{rows: [...] ≤500}` → `{import, items: [{row_no, outcome:
  created|linked|duplicate|failed|skipped, record_id, record_ref, message, replayed}]}`. A saved row answers with its stored
  result; a failed or skipped row is tried again. 409 `IMPORT_CLOSED`. One audit row per batch (`import.rows`).
- **`POST /staff/imports/{id}/finish`** (`finishImport`; registry: past Tulong records waiting for these residents are
  linked, `finish_note`), **`POST /staff/imports/{id}/undo`** (`undoImport`, `{reason, expected_version?}`: removes what is
  unchanged since; `undo_kept` lists the rest; 409 `ALREADY_UNDONE`). Audited `import.finish`, `import.undo`.
- **`GET /staff/imports`** (`?kind&cursor&limit`), **`GET /staff/imports/{id}`**, **`GET /staff/imports/{id}/rows`**
  (`?outcome&cursor&limit`), **`GET /staff/imports/{id}/rows.csv`** (`?outcome=failed`: the file's columns, then `Row in
  file` and `Problem`, to fix and import again).
- **`POST /staff/requests/{id}/link-resident`** (`linkImportedRequestResident`): `{expected_version, account_id}` →
  `StaffRequestDetail`; imported Tulong records only (409 `NOT_IMPORTED`). Audited `request.link_resident`. Imported
  records also link by themselves when a resident with the same name and birthdate (or the only one of that name in the
  barangay) signs up, or a registry import is finished.
- **Widened.** Request `source` gains `Imported` (filter `GET /staff/requests?source=Imported`); `StaffRequestRow
  .applicant_account_id` may be null (an imported record no resident is linked to) and gains `imported` (file details, or
  null); the app's `applicantId` is `''` then. `GET /staff/residents` gains `imported` (true/false) and `import_id`
  filters. Imported records take no Tulong window slot, count as past help for eligibility, and are left out of
  processing-time figures. A duplicate pair of a sign-up and an imported record keeps the sign-up (merging requests moves
  the imported record's past records to it). Imported registry records receive no advisories or notices (no sign-in).

## Unreleased: Sakuna step 7, barangay updates (Kim, 20 Nov 2026)

OpenAPI refrozen: seven operations, one file purpose and some optional fields added; nothing removed. Postgres migration
`0010_barangay_updates.sql`. Decided on the owner's behalf ("decide it yourself"): barangay staff send births, deaths and
moves for their own barangay, and the municipality reviews them before the registry changes.
- **Permissions.** Residents gains the sub function **Barangay updates** (`barangay-updates`) and the actions
  `Submit barangay updates`, `Approve births and deaths` and `Approve moves` (portal nav.ts and roles.ts, re-vendored).
  Barangay Secretary and Punong Barangay: View and Submit (their barangay scope); Municipal Civil Registrar and its staff:
  View and Approve births and deaths; MPDC head: View and Approve moves; Planning office staff: View. The broad defaults
  (Mayor, Administrator, auditor) do not get it. Ruling `barangay_updates` brings existing holders up once. Demo staff
  `mpdc1` (Planning Officer 1, the MPDC head role) added.
- **`POST /staff/barangay-updates`** (`submitBarangayUpdate`): `{client_uuid, kind: born|died|moved_in|moved_out, barangay_id,
  event_on, person?: {kind: individual|member, id}, family_id?, child?: {full_name, sex, relationship_to_head?}, moved_to?,
  arrival?: {head_name, people, came_from, purok?}, proof_kind?, supporting_kind?, proof_file_ids?, note?}` → 201
  `BarangayUpdate` (`Pending Review`). A death needs `death_certificate` with 1 file, or `barangay_certification` with
  `supporting_kind` (`medical_certificate` | `burial_permit`) and 2 files (400 `PROOF_REQUIRED`). 409 `ALREADY_RECORDED`,
  `DUPLICATE_PENDING`; the same `client_uuid` returns the saved update. Audited `barangay_update.submit`.
- **`POST /staff/barangay-updates/{id}/decision`** (`decideBarangayUpdate`): `{expected_version, decision: approve|reject,
  reason?}`. 403 `MISSING_ACTION` (wrong office), `SELF_REVIEW`; 409 `ALREADY_DECIDED`, `VERSION_CONFLICT`; reject needs
  `reason` (400 `REASON_REQUIRED`). Approving a death sets `deceased_on`, a move out `moved_out_on` and `moved_to` (on the
  account holder and any household member row of the same person; profile history kept), a birth adds a household member
  (source `Barangay update`), an arrival is recorded only; `effect` says what changed. Audited `barangay_update.decide`.
- **`GET /staff/barangay-updates`** (`listBarangayUpdates`, `?status&kind&barangay_id&cursor&limit` → `{items, next_cursor,
  counts}`), **`GET /staff/barangay-updates/{id}`** (`getBarangayUpdate`, with `subject` and `proof`), **`GET
  /staff/barangay-updates/{id}/proof/{fileId}`** (`readBarangayUpdateProof`), and the pickers **`GET
  /staff/barangay-updates/people`** and **`GET /staff/barangay-updates/families`** (`?barangay_id&q`, 20 at most).
- File purpose `barangay_update_proof` (images or PDF, 10 MB, staff with Submit barangay updates): opened only through its
  update; `GET /files/{id}/url` and `/raw` answer 403 `SCOPED_EVIDENCE_ROUTE_REQUIRED`.
- Individuals and household members gain optional `deceased_on`, `moved_out_on` and `moved_to` (absent on older rows).

## Unreleased: Sakuna step 6, linking incident reports to a disaster (Kim, 20 Nov 2026)

OpenAPI refrozen: one operation added and one filter widened; nothing removed.
- **`POST /staff/command-incidents/{id}/disaster`** (`linkCommandIncidentDisaster`): `{client_uuid, expected_version, event_id, reason?}`
  links a report to a disaster, or unlinks it with `event_id: null`, at any phase. Phase, triage, response and closure stay;
  the resident gets no new status line. Kept in the report history (`link`) and the audit log (`command.link`).
- `GET /staff/command-incidents?event_id=none` and `GET /staff/incident-register?event_id=none` (also its summary and exports) list the
  reports not linked to any disaster; in the register, older-app reports count as not linked.
- `PATCH /staff/command-incidents/{id}`: changing only `event_id` no longer sends a reviewed report back to `received`;
  a change to the report itself still does.

## Unreleased: Sakuna step 5, sectors and the disaster SitRep (Kim, 19 Nov 2026)

OpenAPI refrozen: five operations and some fields added; nothing removed. Postgres migration `0009_disaster_sitreps.sql`.
- **Farmer and Fisherfolk sectors.** Individuals and household members gain optional `is_farmer`, `is_fisherfolk`,
  `rsbsa_no` and `fishr_no` (registry numbers, up to 40 characters). The mobile Individual and household member JSON gain
  `isFarmer`, `isFisherfolk`, `rsbsaNo`, `fishrNo` (false/null on older records); the profile PATCH and household member
  writes accept them; the sector classes gain `Farmer` and `Fisherfolk`. Staff: `PATCH /staff/residents/{id}` accepts
  `rsbsa_no` and `fishr_no` (empty clears), `ResidentRecord` gains `rsbsaNo` and `fishrNo`, and the staff household member
  JSON gains `rsbsa_no` and `fishr_no`. Resident history lines read sector changes in words ("Farmer sector changed",
  "RSBSA number changed", and the older sector flags too), and a sector that does not change adds no line.
- **`GET /staff/disasters/{id}/affected`** (`getDisasterAffected`): who the disaster affected (Kim: the families named in its
  validated damage assessments and everyone in them, each person once), by barangay and sector (seniors, PWD, solo
  parents, 4Ps, farmers, fisherfolk); a sector count of 1 to 4 is "<5". `farmers_fisherfolk` lists names and registry
  numbers only for municipal staff who consolidate damage assessments or manage disasters (else null). Needs Damage & needs.
- **`GET /staff/disasters/{id}/affected/export?part=sectors|farmers`** (`exportDisasterAffected`): CSV; a names export is
  audited (`disaster.affected_export`, row count only).
- **`POST /staff/disasters/{id}/sitreps`** (`createDisasterSitrep`, `client_uuid`): freezes the disaster's own figures as its
  next SitRep (incidents, damage, affected totals by sector, centre teams, relief), numbered with its situation reports;
  municipal Generate reports or Manage disasters; audit `disaster.sitrep`. **`GET /staff/disaster-sitreps/{id}`** and
  **`/export`** (CSV). The disaster `sitrep` block counts both kinds; its `reports` items gain `kind` (sitrep or report).

## Unreleased: Sakuna step 4, evacuation centre teams (Kim, 19 Nov 2026)

OpenAPI refrozen: four operations added; nothing removed. Postgres migration `0008_centre_teams.sql` adds two empty tables.
- A team belongs to one centre for one disaster (`centre_teams`, unique per disaster and centre): one team leader and up to
  four members, five at most, staff accounts only for now (each member has `kind: staff`, so barangay volunteers can be
  added later). An officer is on one centre per disaster. Every change is kept in `centre_team_history` (who, before,
  after) and the audit log (`centre_team.set`).
- **`GET /staff/disasters/{id}/teams`** (`listCentreTeams`): each centre in the person's barangays with its team (members
  with name and position), `can_assign`, and the staff who can be assigned (only for those who may assign). Readable by
  anyone who may see disasters or who opens Centre profiles or Evacuation centres.
- **`PUT /staff/disasters/{id}/teams/{centreId}`** (`putCentreTeam`): `expected_version` (0 for a centre with no team) and
  `members` [{person_id, role: leader|member}]. 400 `TEAM_LEADER` (exactly one leader), `TEAM_DUPLICATE`, `TEAM_UNKNOWN_STAFF`,
  `TEAM_EMPTY` (a first team needs its leader); 409 `OFFICER_ALREADY_ASSIGNED` (names the other centre),
  `TEAM_STAFF_DISABLED`, `DISASTER_COMPLETED`. Assigning needs whoever manages disasters (Manage disasters or Damage &
  needs Consolidate assessments; the MDRRMO head, the Super Admin), whole-municipality scope, signed in as themselves.
  The same team again is a no-op; an empty list on an existing team removes it.
- **`GET /staff/disasters/{id}/teams/{centreId}/history`** (`listCentreTeamHistory`): the changes, newest first.
- **`GET /staff/disasters/{id}/teams/export`** (`exportCentreTeams`): the personnel report as CSV (Centre, Barangay,
  Role, Name, Position), one row per officer and "No team yet" for a centre without one.

## Unreleased: Sakuna step 3, SitRep schedule (Kim, 19 Nov 2026)

OpenAPI refrozen: two operations and one response field added; nothing removed.
- **`GET /staff/sitrep-schedule`** (`getSitrepSchedule`) and **`PUT /staff/sitrep-schedule`** (`putSitrepSchedule`): hours between
  SitReps at each level, `highest_hours` (default 1), `middle_hours` (6) and `monitoring_hours` (12), with `version` and the
  signal levels each covers: highest Signal no. 3 to 5, middle Signal no. 1 and 2, monitoring no signal (a disaster marked
  Monitoring is monitoring too; a completed one has none). Readable with Reports & executive; changed by the Super Admin
  and holders of Manage disasters on Reports & executive (the MDRRMO head), with `expected_version` (0 before the first
  save; 409 `VERSION_CONFLICT`), 1 to 48 hours each. Stored in system_settings `sitrep_schedule`; audit `sitrep.schedule`.
- `GET /staff/disasters` and `GET /staff/disasters/{id}` items gain **`sitrep`**: `tier`, `every_hours`, `count` (situation
  reports filed under the disaster), `last_at`, `next_due_at` (one interval after the latest, or after the disaster was
  recorded), `overdue`, and `reports` (the latest 12 the person can open, numbered from the first). `null` for staff who
  cannot open Reports & executive.

## Unreleased: Sakuna step 2, disasters (Kim, 19 Nov 2026)

Sakuna restructure Option A, step 2. OpenAPI refrozen: four operations added; no operation, status code or field removed.
- A disaster is the existing `damage_events` row, which now also stores optional `hazard` (typhoon, flood, storm_surge,
  earthquake, landslide, fire, drought, other), `level` (none, signal_1 to signal_5), `state` (active, monitoring,
  completed) and `ended_on`. Events from before have none; they read as an active "other" with no signal.
- **`GET /staff/disasters`** (`listDisasters`) and **`GET /staff/disasters/{id}`** (`getDisaster`): each disaster with
  `figures`: `incidents` (linked command cases, total and open, by barangay), `damage` (assessments, validated, and
  families, people and houses from validated ones, by barangay) and `relief` (cycles filed under it). Each block is
  `null` when the person cannot open its page, and counts only their barangays (and, for damage, their offices).
  Readable by anyone who can open Reports & executive, Damage & needs, Command & response or Incident reports.
- **`POST /staff/disasters`** (`createDisaster`): name, hazard, level, state (active or monitoring), started_on, source,
  client_uuid. One per normalised name and start date (409 `EVENT_ALREADY_EXISTS`); no future start. Audit
  `disaster.create`.
- **`PATCH /staff/disasters/{id}`** (`updateDisaster`): `expected_version` with `level`, `state` and/or `ended_on`.
  Completing records the end date (today in Manila if none is given); reopening clears it. 400 `INVALID_END_DATE` before
  the start or in the future. Audit `disaster.update` with before and after; an unchanged body is a no-op.
- Writes need the new action **`Manage disasters`** on Reports & executive (registered by the server, given to no role by
  default) or `Consolidate assessments` on Damage & needs, and whole-municipality scope (403
  `MUNICIPAL_REVIEW_REQUIRED`).

## Unreleased: BE-24 shared phones, verified numbers, published advisories (owner, 19 Nov 2026)

Owner decisions of 19 Nov 2026. OpenAPI refrozen: one operation and one response field added, descriptions changed. No
operation, status code or field removed.
- **Shared phone numbers stay allowed** (family phones are common); only a verified number is unique per account, as
  before. **An advisory never texts a number twice.** `POST /staff/alert-advisories/{id}/send` gives each normalised
  number one SMS attempt per content revision, recorded against the first resident in the audience (or the one an
  earlier send texted). Each other resident with that number gets a delivery row with `state: cancelled`, `error:
  SHARED_PHONE` and no provider call, and the reply's `skipped` counts them as `shared_phone` ("same number as another
  resident; texted once" in the history line). The daily SMS cap counts the one text. A retry never texts a number
  another resident's attempt already used.
- **Staff cannot overwrite a number the resident verified.** `PATCH /staff/residents/{id}` with a changed or cleared
  `mobile` when the stored one has `mobileSource: verified` answers 409 `MOBILE_VERIFIED_BY_RESIDENT` and saves
  nothing. Saving the same number (with other fields) is still fine. Staff-entered and unverified numbers keep
  Add/Change as in BE-23.
- **`POST /staff/residents/{id}/mobile/remove`** (`removeResidentMobile`, Residents › Resident registry › Edit, the
  resident's barangay in scope): body `reason` (3 to 300 characters, required) and optional `expected_version`.
  Clears the number, its source and verification time; the profile history shows the change and the audit row
  `resident.mobile_remove` keeps the reason and the removed number's source. Reply: the resident record with
  `history`, as PATCH. 409 `NO_MOBILE` when there is none. The resident's profile then shows no number (`mobile.number`
  null) and they verify a new one in the app.
- **A published advisory keeps its approval after audience changes.** Publication now records who it reached: the new
  `alert_recipients` collection (one row per resident, with the targeted audiences they were in) and the advisory's
  new **`publication`** field `{audience_fingerprint, recipient_count, captured_at, source}` (`null`/absent before
  publication). While `Published`, `approval_current` compares the approval with that recorded fingerprint, not the
  audience as it is now, so renaming or archiving an audience, a source check expiring, or adding or removing members
  no longer makes it read `unverified`. Residents it reached keep it in `/citizen/alert-feed` and
  `GET /citizen/alert-advisories/{id}` (also after being removed from the audience) until it expires or is withdrawn
  or superseded; residents added later do not get it (no notice, no SMS, not in their feed, 404). Sending SMS after
  publication texts the recorded recipients (accounts since disabled or blocked are left out) who are still in at least
  one targeted audience (an active membership; owner, 19 Nov 2026). A recipient removed from every targeted audience
  since keeps the advisory in the app but is not texted: their delivery row is `cancelled` with `error: LEFT_AUDIENCE`
  and the reply's `skipped` counts `left_audience` ("no longer in this audience; not texted"). Added back, the next send
  texts them on that same row; a removal between the send and the provider call cancels the attempt the same way.
  Advisories not yet published (Draft, In review, Approved) still need approving again after any audience change, as
  before.
- **Existing data:** at boot, each advisory published before BE-24 gets its recipients from the inbox notices its
  publication wrote, and `publication.source: migrated` with the fingerprint it was approved with, so none flips to
  unverified (one system audit row `alert.publication_recorded` each; runs once). Postgres migration
  `0007_alert_recipients` adds the table; the file and memory stores create it when they load.

## Unreleased: BE-21 overlapping advisory audiences (owner, 18 Nov 2026)

Owner decision: "Allow overlapping groups." A resident can now be an active member of several advisory communities at
once. OpenAPI refrozen: two operations and one response field added, two operations marked deprecated, descriptions
changed. No operation, status code or field removed.
- **Membership is per (community, resident).** One row per pair, versioned on its own. Adding a resident to a community
  no longer moves them out of another one, and removing them (`active: false`) leaves their other communities alone.
- **`PUT /staff/alert-communities/{id}/members/{userId}`** (`setAlertCommunityMember`): add, renew or remove one
  resident's membership of this community. Body `client_uuid`, `expected_version` (this pair's version; 0 when the
  resident was never in this community), `provenance`, `active`. Same checks, errors, history and audit
  (`alert.membership`) as before.
- **`GET /staff/alert-communities/{id}/members/{userId}`** (`getAlertCommunityMember`): that one membership, or 404.
- **Deprecated:** `PUT /staff/alert-memberships/{userId}` still works and now sets only the membership of the
  `community_id` in its body (its `expected_version` is that pair's version). `GET /staff/alert-memberships/{userId}`
  returns the resident's most recently changed membership among the communities in your scope. Use the two routes
  above instead.
- **Candidates** (`GET /staff/alert-communities/{id}/candidates`): `membership` is now the resident's membership of
  this community (active or removed; null when they were never in it, so `expected_version` 0), and the new
  **`memberships`** lists every community they are in or were removed from (`community_name` null outside your scope).
- **Targeting is the union, each resident once.** An advisory to several communities reaches the current members of
  any of them; `known_registered_eligible` and `unresolved_registered` count each account once, the publication writes
  one inbox notice per resident (one push per phone when advisory push is on) and a send queues one attempt per
  resident per channel. Each community's coverage row counts its own current members, so the rows can add up to more
  than the total. The resident's feed and `GET /citizen/alert-advisories/{id}` open the advisory when any targeted
  membership is current; `audience_label` names each such community, in the advisory's order.
- **Approvals.** Adding or removing a resident in a targeted community changes the audience, so an approved advisory
  needs approving again, as before. A resident with one targeted membership gives the same audience fingerprint as
  before BE-21, so advisories approved before the upgrade stay approved.
- **Existing data** keeps its rows: each was already one (community, resident) pair. Postgres migration
  `0006_alert_memberships_overlap` moves the unique key from the resident to the pair and adds a resident index; the
  file and memory stores apply the new key when they load.
- The privacy export's `advisory-membership.json` is now a list of the resident's memberships (empty when none).

## Unreleased: BE-22 MDRRMO evacuee roster, closing a report with no reply, notice wording (owner, 18 Nov 2026)

OpenAPI refrozen: descriptions only (`closeProblemReport`). No operation, status code or field added or removed.
- **MDRRMO may print the evacuee roster.** The vendored roles (portal FE-29) give `mdrrmo` and `mdrrmo-staff` Sakuna ›
  Evacuee monitoring with View, View evacuee needs and Export reports: `GET /staff/evacuation-families`,
  `GET /staff/evacuee-profiling/centres`, its summary and export, nothing that writes an evacuee record. The other
  MDRRMO access (BE-14) is approved by the owner, 19 Nov 2026, with this. Existing holders (`role-rulings.ts`, ruling `mdrrmo_evacuee_roster`, setting
  `access_ruling_mdrrmo_evacuee_roster`) get it once, with the MDRRMO office for Evacuee monitoring
  (`evacuation-office-access` `office_ids`; receiving centres untouched; audit `evacuation.office_access.ruling`), and
  so does anyone given an MDRRMO role later (`POST /staff/users/{id}/apply-role`, `office_access` kind `evacuation`).
  The demo `mdrrmo-head` and `mdrrmo1` get both.
- **`POST /staff/problem-reports/{id}/close` on a new report.** A report nobody replied to (New) can be closed by anyone
  holding Close; the `note` is then the only answer the resident reads, so it is required: without it **400
  `VALIDATION_FAILED`** with `details[0].path` `/note`. A replied report closes with or without a note, as before. A
  closed one is still 409 `INVALID_TRANSITION` (it no longer says "reply first").
- **Case notice wording.** Incident report notices: title `Incident report <ref> · <status>`, body the app's line under
  that status (a Processing notice adds the staff's message to the resident on a new line; `command.phase_changed`
  payloads carry it as `message` when staff wrote one). Fee notice: `Fee to pay · <reference>` / `<service>: the fee is
  ₱<amount>. Open the request to see how to pay.` Relief notices: `Relief request, <program>: <what changed>` and one
  plain sentence (`relief.tracking_changed` payloads add `program`). See docs/resident-case-notices.md. `kind`,
  `deep_link` and `data` are unchanged.
- **Fee and relief notices are on** (owner, 18 Nov 2026; `case-notice-rulings.ts` ruling `fee_and_relief_notices`,
  setting `case_notice_ruling_fee_and_relief_notices`): every `relief.*` key and `request.fee_assessed` are added to
  `resident_case_notices` once per environment. Family evacuation notices stay off.

## Unreleased: BE-23 verified mobile numbers (owner, 18 Nov 2026)

OpenAPI refrozen: one operation and three response fields added. No operation, status code or field removed. Owner
decision: residents' mobile numbers reach the server, verified, so advisory SMS reaches them (docs/verified-mobile.md).
- **`POST /citizen/profile/mobile/verified`** (`saveVerifiedMobile`) `{phone_token}`: the body never names the number.
  With `AUTH_PROVIDER=firebase` the token is the ID token of a Firebase **phone** sign-in on the device; the server
  checks it with the Admin SDK and reads `phone_number`. With mock auth it is the access token of `POST /auth/sign-in`
  `method: "otp"` (mock OTP tokens now carry a `phone_number` claim). The code must have been entered in the last 10
  minutes. Stores the number as the profile mobile with source `verified` and answers the citizen profile. 400
  `PHONE_TOKEN_INVALID`, `MOBILE_NOT_IN_TOKEN`, `MOBILE_NOT_PH`; 409 `MOBILE_IN_USE` (another active account has it
  verified; no detail about which); 501 `NOT_SUPPORTED` with no auth provider.
- **`GET`/`PATCH /citizen/profile`** add **`mobile`** `{number, verified, source, verified_at}`; `source` is
  `verified`, `staff` or null (typed at registration, or none).
- **`ResidentAccount`** (`/auth/me` and others) adds **`mobile_verified`**.
- **`ResidentRecord`** (staff resident list, record, save, verification decisions) adds **`mobileSource`**
  (`verified`, `staff` or null). `PATCH /staff/residents/{id}` with a changed `mobile` stores it with source `staff`
  (not verified); clearing it clears the source; sending the same number keeps the source.
- Advisory SMS is unchanged: it texts the profile mobile whatever its source.

## Unreleased: BE-16 advisory audiences in the portal (owner, 18 Nov 2026)

OpenAPI refrozen (`docs/openapi-v1.json`): two operations and one response field added. No operation, status code or
field removed. For the portal's Advisories › Audiences page (FE-24), where staff who manage advisory targeting keep a
community's members. Communities and memberships are still written only by `POST`/`PATCH /staff/alert-communities` and
`PUT /staff/alert-memberships/{userId}` (removing a member is `active: false`); nothing is deleted.
- **`GET /staff/alert-communities`** items add **`member_count`**: the community's active memberships.
- **`GET /staff/alert-communities/{id}/members`** (`listAlertCommunityMembers`): one page (`limit`, `cursor`) of the
  community's active members, with `total`. Each: `user_id`, `membership_id`, `version` (the `expected_version` for a
  change), `display_name`, `purok`, `resident_no`, `current` (false when the membership no longer counts for an
  advisory: its check expired, or the account was blocked, moved barangay or changed since), `checked_at`, `expires_at`.
  No phone, email or address.
- **`GET /staff/alert-communities/{id}/candidates?q=`** (`searchAlertCommunityCandidates`): up to 20 registered,
  unblocked resident accounts of the community's barangay whose name or resident number contains `q` (at least 2
  letters, else 400 `VALIDATION_FAILED` on `/q`), by last then first name. Each: `user_id`, `display_name`, `purok`,
  `resident_no`, `account_status`, and `membership` (the one membership the resident holds, `community_name` null when
  that community is outside your scope; or null). A resident belongs to one community at a time, so adding one who is
  in another community moves them.
- Both new reads need View and **Manage advisory targeting** on Advisories & alerts, the community's office among your
  advisory offices (`ALERT_OFFICE_UNASSIGNED` / `ALERT_OFFICE_OUT_OF_SCOPE`) and its barangay in your scope
  (`OUT_OF_SCOPE`), as the community writes do.

## Unreleased: BE-17 advisory SMS: Semaphore or Firebase + Twilio (18 Nov 2026)

Off by default; nothing changes for a server without `SMS_PROVIDER` (docs/sms.md). OpenAPI refrozen: two enum values
added in three places, descriptions changed. No operation, status code or field removed.
- **Providers `semaphore` and `firebase-twilio`.** `GET /staff/alert-context` `provider`, the advisory bundle's
  `provider.state` (`GET /staff/alert-advisories/{id}` and every advisory action) and a delivery's `provider`
  (`POST …/send`, `POST …/retry`, `GET /staff/alert-advisories/{id}/deliveries`) may now be either. Both send the SMS
  channel only: `channels` containing `push` is **400 `ADVISORY_CHANNEL_NOT_CONNECTED`** (`details.channels`);
  residents get the push at publication as before. The sandbox transport still takes both.
- **SMS length.** With either, an SMS text over 3 parts (160 GSM-7 characters in one part, else 153 per part; 70/67 for
  UCS-2) is **400 `ADVISORY_PROVIDER_TEXT_LIMIT`** with `details.sms_parts` and `details.max_parts`.
- **Skips.** A resident whose profile mobile is not a PH mobile is skipped as `invalid_phone` (new key in `skipped`, and
  in the 409 `ADVISORY_NO_NEW_ELIGIBLE_ATTEMPTS` details). That 409's message now names the reasons ("Nothing new to
  send: no mobile number (1)…"), and a send's history `reason` says how many were queued and why the rest were not.
- **Delivery `error` codes** (the delivery log), all on `failed`, retry-eligible attempts where nothing was sent:
  `SMS_DAILY_CAP_REACHED` (the day's `SMS_DAILY_CAP` parts were used), `SMS_ONLY`; Semaphore: `SEMAPHORE_REJECTED` or
  `SEMAPHORE_REJECTED:<fields>` (for example `:sendername`), `SEMAPHORE_AUTH_REJECTED`, `SEMAPHORE_RATE_LIMITED`,
  `SEMAPHORE_MESSAGE_FAILED` (Failed or Refunded), `SEMAPHORE_TEST_PREFIX`; Firebase: `FIREBASE_SMS_WRITE_REFUSED`.
  `SMS_NO_VALID_NUMBER` cancels an attempt whose number became invalid before sending. A server error, timeout or
  unclear reply is `unknown`, never retried blindly. `provider_ref` is `semaphore:<message_id>` or
  `firebase:<collection>/<idempotency_key>` (the extension's document).
- `POST /webhooks/alerts/sandbox` stays sandbox only (neither provider has signed delivery reports).

## Unreleased: BE-15 Incident report notices on; closure review is Under Verification (owner, 18 Nov 2026)

No schema change (OpenAPI not refrozen). Behaviour and data only.
- **Residents are told when their incident report changes status.** Owner ruling: "Yes, residents should get a
  notification when their incident report changes status." Every `command.*` case notice is on: once per environment,
  at boot (and in `npm run seed`), `notifications/case-notice-rulings.ts` ruling `command_phase_notices` adds the six
  command keys to the `resident_case_notices` setting. Additive: keys already listed stay; recorded in the setting
  `case_notice_ruling_command_phase_notices` (audit `settings.case_notice_ruling_command_phase_notices.apply`, plus
  the usual `settings.resident_case_notices.update` row), so it runs once and a notice turned off later stays off.
  Each phase change on a resident's own report writes one inbox row (`GET /citizen/notifications`, channel `requests`,
  kind `case.command.<phase>`, `deep_link` `milagros://command-reports/<id>`) and pushes it where the resident's
  preferences and a registered device allow. Relief, family evacuation and Tulong fee notices stay off (Q-06 open).
- **Closure review reads Under Verification.** `case.command.closure_review` now carries `data.status`
  `Under Verification` (was Under Review), matching the app's `commandPhaseStatus`; Under Review stays for validated.
- **Request notices name their service.** Every notice about a resident's request (`request.*`, `request.chat_message`,
  `payment.paid`, `payment.refunded`, and `case.request.fee_assessed`) now carries `data.service`: `dokyu` or
  `tulong`, read from the request (empty if the request is gone). The app labels the notice Tulong or Dokyu from it.
  Before, it guessed from a cached request or a DR-/AR- reference and fell back to "Dokyu", so a Tulong notice such as
  SAMPLE-TUL-0006 read Dokyu. The `request.fee_assessed` event payload adds `kind`.
- **Notice wording.** A command notice's body adds the line the app shows under the status, for example
  `IR-2026-0001: your report is now Assigned. Responders have been assigned.` Titles, kinds, links and data are unchanged.

## Unreleased: BE-18 MIO closes problem reports; MSWDO staff approve for now (owner, 18 Nov 2026)

Additive (OpenAPI refrozen).
- **`POST /staff/problem-reports/{id}/close`** takes an optional body `{note}` (5 to 500 characters): the closing note the
  resident sees. Optional in v1 so a bare close still works; the Admin Portal always sends one. Still only a replied
  report (409 `INVALID_TRANSITION` otherwise), still the Close action on Support › Problem reports. 400 is now documented.
  The resident gets an inbox notice like a reply's: kind `support.closed` (channel account), title "Your problem report is
  closed", body `<ref>: <note>`, `deep_link` `milagros://support/reports/<id>`, `data` `{report_id, ref}`. Audit
  `problem_report.close` records the note. No reopen (none was asked for).
- **`ProblemReport`** (`GET /citizen/problem-reports`) adds `closing_note` (null while open and on reports closed before
  this version); **`StaffProblemReport`** also adds `closed_by` (the closing staff member's portal name, which the resident
  does not get). A closed report's `status_label` is now `Completed`, the app's existing label, instead of `Closed`
  (`status` stays `Closed`).
- **Built-in roles** (portal `roles.ts` re-vendored at `25198b3`, FE-26): `information` and `information-staff` hold View,
  Reply and Close on Problem reports (Help & FAQ stays View and Reply); `mswdo-staff` holds Approve on every Tulong item and
  on its Dokyu items (Senior Citizen ID and the two certified copies), so it can Approve and Reject. Approve also opens
  what the server ties to it on those items (Tulong program and relief rules, deciding an appeal, publishing a new version
  of an active Dokyu service for an LGU-wide holder). The owner wants MSWDO approval to become the head's only later
  (portal PENDING.md item 16).
- **Sample people** (portal `access.ts` PEOPLE at `25198b3`): MSWDO Staff 2 holds Approve on the two Dokyu copies.
- **Existing holders** (`role-rulings.ts`, rulings `mio_close_problem_reports` and `mswdo_staff_approve`, settings
  `access_ruling_<id>`): once per environment at boot, Close (MIO) or Approve (MSWDO staff) is added to the items the
  holder already works there, and to edited stored roles the same way. New `heldItemsOnly` mode: no item, sub function or
  tab is added, and scope is untouched. System audit rows `staff_user.grants.ruling` / `role.ruling` as before.
- **Demo seed:** the seeded Dokyu stories' staff steps name `Municipal Social Welfare and Development Office Staff` (the
  office that processes them) instead of the Civil Registrar's staff; the request's office stays the Civil Registrar.
  New `SAMPLE-DOK-0017` (Certificate of Live Birth copy, Under Verification) filed by a Tawad demo resident: every other
  demo request is Perlita's (Matanglad), so the sample MSWDO Staff 2 (Tawad, Bacolod) had an empty Dokyu queue in API
  mode and nothing to process or approve. The paid `SAMPLE-DOK-0014` now has its payment record (`SAMPLE-PAY-0014`,
  GCash, paid, provider `instant`), so `GET /staff/payments` lists the payment the request shows; an environment seeded
  before gets it on its next demo boot (once, by reference).

## Unreleased: BE-14 MDRRMO roles cover incident response and advisories (proposed 17 Nov 2026, approved by the owner, 19 Nov 2026)

A separate commit, so it can be reverted alone. No schema change (OpenAPI not refrozen). Behaviour and data only.
- **Built-in roles** (portal `roles.ts` re-vendored at `a446300`, FE-22; `GET /staff/roles`, `GET /staff/roles/{key}`,
  `POST /staff/users/{id}/apply-role`): `mdrrmo` adds Sakuna › Command & response (View, Edit, Verify, Dispatch,
  Respond, Close), Advisories & alerts' Edit / Review / Approve / Send advisory, Manage advisory targeting, Record
  outreach and Manage advisory followup, the Coordination directory (its 7 actions), Centre profiles (5) and Centre
  readiness (5). `mdrrmo-staff` the same without Close, Publish, Approve advisory, Send advisory, Publish / Revoke
  coordination contacts, Share centre profiles and Approve centre readiness. Existing lines and LGU-wide scope unchanged.
  The withheld-defaults list (`defaults.ts`) is unchanged: it governs the broad defaults only.
- **The MDRRMO office comes with the role.** `POST /staff/users/{id}/apply-role` with `mdrrmo` or `mdrrmo-staff` also
  adds the MDRRMO office (`offices.key = mdrrmo`, the office the app files reports under) to the person's advisory and
  Command & response office assignments (the rows `GET /staff/alert-office-access` / `/staff/command-office-access`
  list), unless the account is turned off; recorded in the same `staff_user.role.apply` audit row (`after.office_access`).
  Additive: other offices stay, and applying another role later removes none. So an MDRRMO account sees the reports the
  app files (`GET /staff/command-incidents`, `/staff/incident-register`) and composes advisories
  (`POST /staff/alert-advisories`) at once. No other role assigns an office; `PUT /staff/…-office-access` stays the way
  to change them. Coordination directory object scope and centre-readiness assignments are not assigned.
- **Existing holders** (`role-rulings.ts`, ruling `mdrrmo_incident_response_advisories`, setting
  `access_ruling_mdrrmo_incident_response_advisories`): once per environment at boot, staff holding `mdrrmo` or
  `mdrrmo-staff` get the added access and, unless the account is turned off, the MDRRMO office (`offices.key = mdrrmo`,
  the office the app files reports under) in their advisory and Command & response office assignments, added to any
  they hold. Additive; system audit rows `staff_user.grants.ruling`, `alert.office_access.ruling`,
  `command.office_access.ruling`. A ruling's merge now keeps the stored order and appends what it adds.
- **Sample people** (portal `access.ts` PEOPLE at `a446300`; `GET /staff/users`, view-as, the demo seed): new
  `mdrrmo-head` (MDRRMO Head, `mdrrmo`) and `mdrrmo1` (MDRRMO Staff 1, `mdrrmo-staff`), whole LGU. Dev: `GET /dev/users`
  and `dev_accounts` add `mdrrmo-head@milagros-admin.test` and `mdrrmo1@milagros-admin.test` (password `demo`, mock auth
  outside production only), seeded with the MDRRMO advisory and Command & response office.

## Unreleased: BE-14 Home banner order (17 Nov 2026)

No schema change. A banner's `sort` (the portal's Order, 0-based) sent to `POST /staff/banners` or
`PATCH /staff/banners/{id}` is its position once published: `POST /staff/banners/{id}/publish` moves it to that place
among the banners (clamped to the end) and renumbers them 0..n-1, so `GET /staff/banners` (`sort`) and
`GET /app-content` `banners` list the same order. Before, the edited value stayed inside the banner's data and the
published order never changed. A draft does not reorder anything until Publish. The position lives on the item only:
published data (`live`) no longer keeps `sort`, and `GET /app-content` items no longer carry it (the app follows the
order sent). The publish audit row records `sort` before and after.

## Unreleased: BE-14 QA-04 (MDRRMO / Sakuna) fixes (17 Nov 2026)

OpenAPI refrozen (`docs/openapi-v1.json`): two response fields and one optional field added, descriptions changed. No
operation, status code or field removed.
- **Older advisories notify nobody (QA-04 H6).** `POST /staff/advisories/{id}/publish` still publishes (the advisory is
  listed in `GET /advisories` and counted in the `legacy` analytics block) but no longer sends residents an inbox notice
  or push: its notice linked to `milagros://advisories/<id>`, which the app opens only for S04 advisories
  (`GET /citizen/alert-advisories/{id}`), so residents got "Advisory unavailable". `notified` stays `0`. To reach
  residents, adopt it (`POST /staff/alert-legacy-advisories/{id}/adopt`, same id) and publish it as an S04 advisory,
  which notifies through `alert.published`. `GET /staff/advisories/audience-count` still counts the audience. Stored data
  and earlier notices are unchanged.
- **No advisory office (QA-04 H2/H3).** A staff member with no advisory office assignment now gets **403
  `ALERT_OFFICE_UNASSIGNED`** ("No advisory office is assigned to you…", the code the advisory analytics already use)
  from compose (`POST /staff/alert-advisories`), a record, its actions and communities (it was the generic
  `ALERT_OFFICE_OUT_OF_SCOPE`). `ALERT_OFFICE_OUT_OF_SCOPE` stays for a record of an office the person is not assigned
  while they hold another. `GET /staff/alert-advisories` and
  `GET /staff/alert-context` add **`withheld_reason`**: `"ALERT_OFFICE_UNASSIGNED"` when the person has no advisory
  office (the list is then empty), else `null` (always `null` for the Super Admin). Offices are still assigned only by
  `PUT /staff/alert-office-access/{personId}`; a role never assigns one.
- **Advisory summary (QA-04 M3).** `GET /staff/sakuna-analytics/advisories` `summary` (and the overview export's
  sentence) counts `managed` only, the set `GET /staff/alert-advisories` lists (board and library). The `legacy` block is
  unchanged and labelled as older advisories neither lists and the app does not show.
- **Centre edit receipt (QA-04 M6).** `PATCH /staff/centre-profiles/{id}` answers `EditReceipt`: the receipt plus
  `public_share_ended` (boolean), `true` when the edit ended a public share in effect (the app stops listing the centre
  until `POST /staff/centre-profiles/{id}/share`). Behaviour unchanged (any material edit, status and capacity included,
  clears sharing; owner decision). Absent only on a replay of an edit recorded before this version.

## Unreleased: BE-13 QA-03 (MIO) fixes (17 Nov 2026)

OpenAPI refrozen (`docs/openapi-v1.json`): one enum narrowed, descriptions added. No operation, status code or field
removed.
- **Tab pop-up posters.** `tab` on `POST /staff/posters` and `PATCH /staff/posters/{id}` is now
  `home | balita | events | dokyu | tulong`, the app's own poster keys (`milagros_promotion.dart`). `services` and
  `profile` (tabs the app does not have) answer **400 `VALIDATION_FAILED`**. A poster stored earlier for one of those
  tabs stays in storage but is left out of `GET /app-content` `posters` and `GET /staff/posters`; `GET`, `PATCH` and
  `DELETE /staff/posters/{id}` still reach it by id, so it can be removed.
- **Balita post source** (the portal's `officeSource`, FE-21 `balita-data.ts`). `POST /staff/posts`: a missing
  `official`, or one equal to the signed-in staff member's own display name, becomes their *office source*: their
  role's office when the LGU lists that office and it is LGU-wide (`core/roles.ts` `listed`, e.g. "Municipal Civil
  Registrar's Office"), else "Milagros, Masbate LGU" (the Information office is not on the LGU's list, so MIO posts
  read the LGU; so does the Super Admin). An empty `official` stays empty (the app shows the official, else the
  author). `author` missing, empty or the writer's own name becomes the official, else the office source.
  `PATCH /staff/posts/{id}` applies the same to an `official` or `author` it sends. Other values are kept as sent.
  Before, the portal's pre-filled Author (the writer's own name) reached residents.
- **Public post DTO** (`GET /posts`, `GET /posts/{id}`; `Post`): `official` or `author` equal to the name of the staff
  member who created, published or scheduled the post (`created_by`, `published_by`, `scheduled_by`) is replaced
  with "Milagros, Masbate LGU" (the author falls back to the official when that is set). Staff DTOs show what is stored.
- **Hidden comments.** `GET /posts/{id}/comments`: `mine` is now `true` on the signed-in resident's own hidden comment
  (`hidden: true`, `author` and `body` still empty; the moderation reason is never sent). Other residents and guests
  still get `mine: false`.
- **Seed data.** Elected officials' `source` is "LGU website (milagrosmasbate.gov.ph/elected-officials)" (was "App
  directory (discovery_catalog.dart), as listed by the LGU"); stored rows still carrying the old text are updated at
  boot, edited ones are left alone. The seeded app text `bottom_bar` (English) reads "Home, Tulong, Balita, Events,
  Menu" (was "Home, Services, Balita, Events, Profile"), likewise for an untouched seeded row.
- **Demo staff** (mock auth outside production only; `GET /dev/users`, `dev_accounts`): `mio1@milagros-admin.test`
  ("Municipal Information Officer 1", role `information`) and `miostaff1@milagros-admin.test` ("Content Editor 2",
  role `information-staff`), password `demo`, whole LGU.
- **Sample people** (portal `access.ts` PEOPLE re-vendored at `2f77b1b`, FE-21; `GET /staff/users`, view-as, the
  demo seed): `editor1` (Content Editor 1, `information-staff`) holds Balita View/Write and App content View/Edit, no
  Publish, matching the role. An existing data folder keeps an untouched `editor1`'s Publish (the boot sync only adds);
  `POST /staff/access/reset` or `npm run reset` applies it.

## Unreleased: BE-12 MSWDO works the two Dokyu documents (owner, 17 Nov 2026)

No schema change (OpenAPI not refrozen). Behaviour and data only.
- **Built-in roles** (portal `roles.ts` re-vendored at `7799c6d`; `GET /staff/roles`, `GET /staff/roles/{key}`,
  `POST /staff/users/{id}/apply-role`): `mswdo` adds Dokyu items `Live Birth copy` and `Death Certificate copy` with
  `View, Process, Approve, Release`; `mswdo-staff` the same items with `View, Process, Release` (no Approve: the head
  decides). Dokyu subs stay `request-queue`, `release-and-pickup`. `civil-registrar` and `civil-registrar-staff` are
  unchanged. Owner's decision, not a legal source.
- So MSWDO staff see those requests in `GET /staff/requests?kind=dokyu`, `GET /staff/pickup?kind=dokyu` and
  `GET /staff/request-chats`, open them, claim, tick, start verification, flag, mark to release, release and set an
  assessed fee (`POST /staff/requests/{id}/fee`, Process); the MSWDO head also approves and rejects. Counter payments
  stay with the Treasurer roles (403 `CASHIER_ROLE_REQUIRED`). The request, catalogue, chat `office_name` and notices
  keep "Office of the Municipal Civil Registrar"; MSWDO replies carry their role title (`author_label`).
- `GET /staff/chat-quick-replies` lists that office for MSWDO with `can_edit: false`; creating or editing its quick
  replies or `PUT /staff/chat-settings` answers 403 `MISSING_ACTION`. The Civil Registrar keeps them.
- People who already hold `mswdo` or `mswdo-staff` get the two items once, at the first boot of this version (system
  audit `staff_user.grants.ruling`). The Dokyu overview export and `canManageService` follow their existing rules, so
  the MSWDO head (Approve on two active Dokyu services, LGU-wide) now passes them.
- Sample people (`GET /staff/users`, view-as): MSWDO Staff 2 (`mswdo2`) works the two copies and no longer has
  Indigency; new `mswdo-head`. Dev: `GET /dev/users` and `dev_accounts` add `mswdo-head@milagros-admin.test` and
  `mcr1@milagros-admin.test` (password `demo`, mock auth outside production only).

## Unreleased: BE-11 Dokyu QA-02 fixes (17 Nov 2026)

- **A closed request takes no payment.** Cancelling (`POST /citizen/requests/{id}/cancel`) or rejecting (transition to
  `Rejected`, a first rejection or a denied appeal) voids the request's pending payments, counter or online checkout:
  they become `expired` with an `events[]` entry `{type: "voided"}` (no new payment status). The `payments.expire` job
  also voids a pending payment left on a request that closed before this change.
- `POST /staff/payments/{id}/mark-paid` answers **409 `REQUEST_CLOSED`** (`details.status`) for a closed request, checked
  before `PAYMENT_NOT_PENDING`, as `POST /staff/requests/{id}/payment` and `POST /citizen/payments/{id}/intent` already
  did. The dev mock gateway (`POST /dev/payments/{id}/simulate`, `POST /dev/payment-checkouts/{ref}/complete`) answers
  409 `REQUEST_CLOSED` for `outcome: paid`. A real gateway webhook that still lands is recorded (the money moved) as
  before: no receipt, a history note "…received after the request closed (…): refund it."
- **Refund due.** A payment made for a request that then closed undelivered (Cancelled or Rejected) stays `paid` and is
  flagged: `StaffPayment.refund_due` (boolean) and `StaffPayment.request_status` (string|null) on
  `GET /staff/payments`, `GET /staff/payments/{id}` and the mark-paid/refund answers; `StaffRequestDetail.payment`
  adds `refund_due` and `refund_payment_ids`. The request history gets a note "Payment PAY-… was made before the request
  closed (Rejected|Cancelled): refund it." `refund_due` turns false once `POST /staff/payments/{id}/refund` refunds it in
  full.
- **Resident request DTO** (`ServiceRequest`): on a closed request with no receipt, `amount_due_centavos` is `0`,
  `amount_due` `"₱0"`, `payment_instructions` `null`, and `fee_status` is the new value **`closed`** (enum now
  `free | awaiting_assessment | due | paid | closed`). A paid request keeps `paid` and its receipt.
- **History steps and notes.** Every `statusHistory[]` (citizen `ServiceRequest`) and `history[]` (`StaffRequestDetail`)
  entry has `kind: "step" | "note"`. Steps: filing and every status move (transitions, cancel, resubmit, appeal filed).
  Notes (status unchanged): payment received, refund and refund due, fee assessed or corrected, claim code reissued, a
  move between duplicate accounts. Stored entries from before BE-11 have none; the API defaults them at read time
  (same status as the previous entry: note, else step). Other fields unchanged.
- **Wording.** For Dokyu the resident reads "request": default rejection guidance "Submit a new <service> request.", a
  denied appeal "This decision is final. You may submit a new <service> request.", resubmission note "Request
  resubmitted for review.", and a staff-closed window "Requests are closed…". Tulong keeps "application".
- **Mandatory files.** `POST /citizen/requests` needs a file in `attachments` for every requirement that is mandatory
  (not marked optional by the office), not optional by its wording ("if applicable", "if available", "if any") and is
  a document (not "Brief interview…", "case study", "case assessment", "Details of the record being requested", which
  is written in Purpose), the app's own rule. Missing: **400 `VALIDATION_FAILED`**, message "Please attach your <label>."
  (or "Please attach: a, b."), `details[]` one `{path: "/attachments", field: "attachments", requirement, message}` per
  missing requirement. Walk-ins (`POST /staff/requests/walk-in`) are unchanged.
- **Guests get 401 first.** On every route whose OpenAPI `security` requires the bearer token, a call with no
  `Authorization` header now answers 401 `UNAUTHORIZED` before the body, query or params are validated (it was 400
  `VALIDATION_FAILED` for a bad body). Routes open to guests and the lenient sign-in routes are unchanged.
- OpenAPI refrozen.

## Unreleased: BE-10 request chat (owner, 12 Nov 2026)

One chat per request between the resident and the office staff who can open it (tag `request-chat`; shared contract
FE-12 / MB-13). The thread id is the request id; `:id` also takes the reference.
- Resident: `GET /citizen/request-chats` (every own request, `last_message: null` when none; newest message first, then
  newest request), `GET /citizen/requests/{id}/chat?after=` (oldest first, 500 at most, `has_more`),
  `POST /citizen/requests/{id}/chat/messages` `{client_uuid, body?, file_id?}` (201; the same `client_uuid` again 200
  with the same message), `POST /citizen/requests/{id}/chat/read` `{up_to}` (204; also
  marks the resident's unread `request.chat_message` inbox notices of that chat read, up to that message).
- Staff: `GET /staff/request-chats?filter=all|unread&kind=&office=`, `GET /staff/requests/{id}/chat`,
  `POST /staff/requests/{id}/chat/messages`, `POST /staff/requests/{id}/chat/read`; quick replies
  `GET|POST /staff/chat-quick-replies`, `PATCH|DELETE /staff/chat-quick-replies/{id}` (versions, 30 per office);
  `GET|PUT /staff/chat-settings` (after-hours automatic reply and office hours; SAMPLE hours Monday to Friday 8:00 to
  17:00 with `sample: true`, auto-reply off, until someone saves them).
- Who: reading follows `GET /staff/requests/{id}` (queue or pickup list, View on the item, barangay scope). Replying also
  needs Process, Approve or Release on the item and the right level (`can_reply`; 403 `MISSING_ACTION` / `WRONG_LEVEL`).
  Staff appear under their role title, never a name. A full ID number in staff text is 400 `FULL_ID_NOT_ALLOWED`.
- Text 1 to 2000 characters after trimming (400 `VALIDATION_FAILED`, `details[0]` `{path: "/body", field: "body"}`).
  Photos: new upload purpose `chat_photo` (JPEG, PNG or WebP, 10 MB), not a submitted requirement.
- Open from submission; 30 days after Released, final Rejected (appeal denied, or the appeal days over), Completed or
  Cancelled it is read-only for both sides (409 `CHAT_CLOSED`; `state {open, closes_at, closed_reason}`).
- A staff or automatic message writes an inbox notice (`category: requests`, `kind: request.chat_message`, title
  `Message from <office>` / `Automatic reply from <office>`, deep link `milagros://requests/<id>/chat`, data
  `{request_id, reference}`) and a push; staff messages within 2 minutes of a notified one share its notice. Every post
  is audited (`request.chat_message`). Chats go with their request under the retention rules.
- OpenAPI refrozen.

## Unreleased: BE-07 which build a server runs (owner, 12 Nov 2026)

- **`GET /health/live` adds `build: {commit, built_at}`** (additive). The values come from two new optional settings,
  `BUILD_COMMIT` (git SHA, 7–40 lowercase hex) and `BUILT_AT` (ISO 8601 with offset), set at build or deploy time.
  Unset or empty means unknown and is reported as `null`, never as an error. A malformed value stops the server at
  startup so a deploy typo is caught.
- `Dockerfile.staging` takes both as build ARGs (default unset), e.g. `docker build -f Dockerfile.staging
  --build-arg BUILD_COMMIT=$(git rev-parse --short HEAD) --build-arg BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) .`.
  Documented in `.env.example` and `docs/production.md`. OpenAPI refrozen.

## Unreleased: BE-06 the LGU's published hotlines in the demo seed (owner, 12 Nov 2026)

- Demo builds (`SEED_DEMO_ON_BOOT`, and `npm run seed`) now seed six verified, published public coordination contacts,
  in this `order`: MDRRMO Milagros, Masbate +639632260916; Municipal Health Office +639319990458; Bureau of Fire
  Protection +639213571676; PNP Milagros, Masbate +639985986045; Philippine Coast Guard +639466324458; LGU main line
  (Office of the Mayor) +63565782035. Source on each: "Municipality of Milagros website,
  milagrosmasbate.gov.ph/company (checked 2 Oct 2026)", the list the mobile app's MockCatalog.emergencyHotlines cites.
  Verification and the source run from 2 Oct 2026 to 2 Oct 2027. "Verified" means checked against that list, not
  dialled.
- So `GET /coordination-contacts` returns these six on a fresh demo server. 911 is unchanged: it stays the protected
  fallback on `GET /hotlines`. Seeding is idempotent: a number that is already a managed contact is left as staff
  set it. Production boots are not seeded. No API shape changed.

## Unreleased: BE-05 withdrawn and superseded advisories rewrite the inbox (owner, 12 Nov 2026)

- When staff withdraw an advisory, or a newer advisory supersedes it, every resident inbox row made from it
  (`kind: alert.published`, any published revision) is rewritten. Withdrawn: title `Withdrawn: <original title>`,
  body "This advisory was withdrawn. Open it to see the current status." Superseded: title
  `Updated: <original title>`, body "A newer version replaced this advisory. Open it to read the current one."
- Only `title` and `body` change. `deep_link`, `kind`, `category`, `level`, `data` (contract, advisory id, revision)
  and `read_at` stay, and no push is sent. Rows written before BE-04 (generic title) take the advisory's title.
- The rewrite runs as the `alert.notices.retire` job, queued in the withdraw/supersede unit of work, in pages of
  FANOUT_CHUNK (200) rows; it is idempotent, and each page writes a system audit row `alert.notices_retired`
  (`after: {outcome, revision, page, rows}`). The rows change within moments of the withdrawal, not in the same
  response.
- A phone notification already delivered cannot be recalled: this changes the in-app inbox only. No API shape changed.

## Unreleased: BE-04 advisories reach residents in their own words (owner ruling, 12 Nov 2026)

- **Resident advisory notice (`kind: alert.published`, contract `S04-1`).** The inbox row and its push now carry the
  advisory's own `title` and, as the notification body, its `body`. They replaced the generic "Advisory update
  available / Open to check the current authorized advisory…". The fields and their names are unchanged
  (`title`, `body`, `deep_link`, `data.advisory_id`, `data.content_revision`, `data.contract`), so no app change is
  needed to read them. The row is a copy made at publication: a re-published revision writes a new row with its new
  words, and `GET /citizen/alert-notifications/{id}` still returns the advisory's current state (a withdrawn advisory
  reads `withdrawn` there, while the old inbox row keeps the words it was sent with).
- **Push body length.** Every push now carries at most 1,500 bytes of the body, cut on a character boundary with "…",
  so a long advisory fits FCM's 4 KB payload. The inbox row keeps the full text. Shorter notices are unchanged.
- **Danger advisories push (Q-06, advisory part).** With the `advisory_push` switch on, a danger advisory is now pushed
  too, as Emergency: the `emergency` channel, always on, ringing through quiet hours. It is not held by a paused
  template. This matches what the staff audience preview already showed for danger. Before, a danger advisory stayed
  inbox-only. Who receives an advisory, the switch, withdrawal, audit and the staff delivery wording are unchanged.

## Unreleased: BE-03 order of the public emergency contacts

- **New `POST /staff/coordination-contacts/{id}/order`** (`orderCoordinationContact`): body
  `{client_uuid, expected_version, order}`, `order` 1–999 or `null` to clear. Needs Edit coordination contacts on the
  contact, the actual signed-in actor (no view-as), and the exact version (409 `VERSION_CONFLICT`); the same order again
  is a no-op. Audited as `coordination.order` with a history row. It is not part of the contact details, so it never
  changes `content_revision`, verification or publication.
- **`GET /coordination-contacts` and `GET /staff/coordination-contacts` follow that order** (1 first). Contacts with
  no order come after the ordered ones, in the order they had before. Staff responses carry it as `state.order`
  (absent or `null` = no order). The public item shape is unchanged.

## Unreleased: demo round

- **Overview exports (Q-56, Kim):** Dokyu, Tulong and Payments for the Super Admin and the heads (Dokyu: heads of the
  offices running an active Dokyu service; Tulong: the MSWDO head; Payments: the Municipal Treasurer); others 403
  `EXPORT_NOT_GRANTED` (was `EXPORT_POLICY_PENDING`). Mapping: API-DASHBOARDS.md v0.10.
- **Categories (QA8-01):** whoever may write Balita posts or events can read `GET /staff/categories`.
- **`can_export`** on every overview reply (Q-56), from the same rule as the export route.
- **P-k6:** new `reconciliation.data.matched_share`, on the same reconciled days as its daily series; the range keeps its last day.
- **Plain messages:** error messages and not-available reasons read as product language; codes unchanged. Exports print
  reasons in words without codes.
- **QA9-01:** server messages are rewritten one by one in plain words that keep their instruction (who must act, what
  to change); the filter only drops decision codes and route hints and never replaces a message. Codes are unchanged.
- **QA9-03:** exports print words for every key ("Not found at the payment provider", "Closure review", …), Yes/No for
  booleans, and "Sample centres left out"; `verification.data.waiting_by_day_basis` is now `days_since_submission`.
- **Display names:** `GET /staff/access/catalog` adds `subs[].display_label` ("Sample checkout", "Sample arrival") and
  `tabs[].action_labels` ("Edit review provenance" → "Edit review source"); the stored names stay the grant keys. Refusal
  messages use the display names. Advisory notes no longer say "canonical".
- **`scripts/demo-cleanup.ts`:** lists (`--dry-run`) or removes test-looking Balita posts and comments, one audit row each.

## Unreleased: board series for the dashboard charts (GF-20 to GF-26)

Additive. Shapes: `implementation/sprint-plan/API-DASHBOARDS.md` v0.9, §6.
- **`series` on every overview reply** (incidents, evacuation centres, advisories, service-analytics, resident-analytics,
  payment-analytics): one daily series per board figure card, each under its block's gate; end-of-day figures with
  `value_7d_ago` / `value_30d_ago`; medians with `n` (null under 5); null points with `null_reasons`, never 0.
- **Payments P-k6:** `series.cards.matched_share` per reconciled day, matched ÷ (matched + discrepancies) as the
  reconciliation gauge; each point carries `matched`, `discrepancies` and `share`; a day not reconciled is a null point.
- **Chart data:** `series.filed_by_weekday_week` (GF-21), `within`/`over`/`no_target` on each release bucket (GF-22),
  `series.budget_cash_by_month` (GF-23), `timings.to_first_responding` (GF-24), `verification.data.waiting_by_day` and
  `channels.data.added_in_range` (GF-25), `series.net_by_method_by_day`, and the Sakuna summary blocks `preparedness`
  and `situation_reports` (GF-26).
- **Not stored:** capacity left per day (`CAPACITY_HISTORY_NOT_STORED`).
- **QA-5 graph fixes:** Tulong `series.cards.waiting` counts Approved + Mark to Release (QA5-02); new
  `series.cards.legacy_open` (older-app reports open per day, S-k1); the incidents `compare` lists a tally key as 0 in the
  previous period when the current one has it (S-k2).

## Unreleased: Dokyu limited to two documents (Kim, 11 Nov 2026)

Additive. The contract: `implementation/sprint-plan/DOKYU-TWO-SERVICES.md`, section "API".
- **Two documents:** `dokyu_mcro_live_birth` and the new `dokyu_mcro_death_certificate` (app key
  `mcro_death_certificate`), "Death Certificate (Certified Copy)", Office of the Municipal Civil Registrar. Its fee
  (assessed by the office, no amount), processing time and requirements read "Sample: confirm with the office";
  no processing-days target.
- **Switched off:** the other 19 Dokyu services are Archived (out of `GET /catalog`, history kept). Seeded that way in a
  new environment; existing data is migrated once at boot (and by `npm run seed`), each change a system audit row
  (`service.archive`, reason `dokyu_two_services`), the run recorded in the setting `catalog_dokyu_two_services`.
- **New error codes:** `409 DOKYU_SERVICE_NOT_OFFERED` for a new request (app or walk-in) under a switched-off Dokyu
  service; `403 SUPER_ADMIN_ONLY` when anyone but the Super Admin adds, copies, publishes or restores a Dokyu service.
  Tulong is unchanged.
- **New fields:** `switched_off`, `can_publish`, `can_restore`, `can_copy` on `GET /staff/services` items and on
  `StaffService`; `service_switched_off` on staff request rows and detail; `switched_off` on
  `service-analytics` `queue.data.services[]`, where a switched-off service is listed only while it has requests.
- **Re-vendored portal `nav.ts` (portal 7cb5dd9):** the Dokyu item "Death Certificate copy" (Civil registry) can be
  granted; the Civil Registrar role covers it. Dokyu now has 21 grantable items.
- **Who publishes (Kim, 11 Nov):** the managers of an active Dokyu service (Approve on it) publish its new versions;
  publishing a brand-new Dokyu draft or a switched-off service stays Super Admin only (403 `SUPER_ADMIN_ONLY`).
  `can_publish` follows.
- **Sample text (Kim, 11 Nov):** the live-birth fee and time read "₱155.00 · Sample: confirm with the office" and
  "3-5 working days · Sample: confirm with the office" (the amount stays 155); new `CatalogItem.sample`. Existing data
  is marked once at boot (system audit `service.mark_sample`).
- **QA6-01:** a manager's Dokyu publish needs LGU-wide scope (403 `LGU_SCOPE_REQUIRED`) and may change only the fee,
  processing time and requirements; any other field is 403 `SUPER_ADMIN_ONLY` with `details.fields`. `can_publish` on
  the detail is exact.
- **QA6-03:** a Dokyu service the Super Admin switches back on shows its fee and time as samples until the next publish
  (new `StaffService.sample_values`).

## Unreleased: Balita redesign, BE parts of B2 and B3 (BL-23, BL-25, BL-33, BL-34, BL-30)

The contract: `implementation/sprint-plan/API-BALITA.md` v0.2, §5 to §9.
- **Comment switch (BL-23):** `allow_comments` on posts; public `Post.commentsAllowed`; 409 `COMMENTS_OFF`.
- **Scheduling (BL-25):** `POST`/`DELETE /staff/posts/:id/schedule` (Publish), 10 minutes to 90 days ahead; a
  minute job publishes due drafts at their time and notifies then; a Write-only edit clears the schedule.
- **Changed behaviour (BL-33, Q-76):** the public feed, post, comments and commenting show a barangay post only to
  signed-in residents of that barangay (guests: Whole LGU posts only); hidden comments come back as `hidden: true`
  with no author or text (new `Comment.hidden`).
- **Notification wording (BL-34, Q-74):** "{kind}: {title}" with the first 90 characters of the text.
- **Export (BL-30, Q-73):** `POST /staff/balita/export` (pdf, xlsx, docx; Prepared for; audited, refusals too) and
  `GET /staff/balita/exports` (my last three).

## Unreleased: Balita redesign B0 (BL-01 to BL-04)

Additive. The contract: `implementation/sprint-plan/API-BALITA.md` v0.1.
- **`GET /staff/posts`:** `barangay` (name or `whole_lgu`), `kind`, `category` (key or `none`) and `sort=created`;
  `counts` follow the filters; new `total`. `StaffPost` adds `comment_count` (visible), `like_count`, `view_count`,
  `allow_comments`, `scheduled_at`, `scheduled_by`.
- **`GET /staff/balita/summary`** (new): the posts page figure cards, with the value 30 days ago and 30 daily points
  rebuilt from stored times and the audit log; Upcoming events denied without Events View.
- **`GET /staff/comments`:** `limit`, `cursor`, `since`; newest first; `post_status` on each item; `total`, `next_cursor`.
- **`GET /staff/posts/audience`** (new, Write): `registered` residents and `notify_on` (Balita notifications on).

## Unreleased: dashboards final fix round (QA-3, UX re-check)

Additive. Field list: `implementation/sprint-plan/API-DASHBOARDS.md` v0.8, "Changes".
- **"Active" means now (QA3-B02):** `command.data.active_now`, `legacy.data.open_now`; `active_events` counts cases active
  now. The incident sentence uses them ("… active now").
- **Sentences:** only from available (and, in exports, written) blocks (QA3-B03); filters named or the sentence left out
  (QA3-B04); never "₱0" (UX-43); "under 1 hour" (UX-40); never Draft as the stage (QA3-B05).
- **Channels (UX-42, QA3-B08):** `groups[]` of two labelled, non-summable kinds of record; past the household bound only
  the staff-entered split is null and the block `partial`.
- **Age × sex (UX-41, QA3-P10):** a combined table in which every count would be a range or hidden is hidden whole.
- **Export labels (QA3-P10):** enum keys print the portal's labels ("Flooding", not "flood").
- **Budget history (QA3-B07):** each change keeps its own note. **Exports (QA3-B06):** null reasons are left out.
- **Known limit (QA3-B01, Q-66):** tables published at different times are not linked; documented in §3.1.

## Unreleased: dashboards fix round (QA-1, QA-2, FE/UX requests)

Shapes and the field list: `implementation/sprint-plan/API-DASHBOARDS.md` v0.7, "Changes". Additive except where named.
- **Q-17 age × sex (QA1-01, QA1-02), changed shape:** suppression per barangay ("<5" for 1–4; every other count in its
  row and column hidden; totals with a hidden count hidden; the whole table hidden with "Too few residents in this
  selection to show safely" when a count could still be worked out). Tables over several barangays are summed from the
  published barangay tables (exact or a range). `suppressed` is now `under_5 | hidden | range`; new `range`,
  `hidden_table`, `sentence`.
- **No silent truncation (QA1-03, 04, 10, 11):** filters are in the query before every bound; a part over a bound is null
  with its reason and the block `partial`, a whole block `unavailable`.
- **Processing time ends at Mark to Release (QA1-05, interim):** no overdue at Mark to Release; "within published time"
  measured to it; new `ready_in_range`, `to_ready`.
- **Rules (interim):** Sakuna export needs Export reports per block (QA1-06); budgets and processing times only by a
  Super Admin or an LGU-wide approver (QA1-22, Q-57); only an Active card's first fetch is a claim (QA1-19).
- **Exports (QA1-08, 09, 12, 15, 21; QA2-02):** the endpoints' own filters; spec file name, header and data flag on
  every page; xlsx About sheet plus a sheet per block; Word tables and footer; every refusal audited; readable words.
- **Other fixes:** `service_key` validated (QA1-07); the claim in the data copy and erased with the account (QA1-16);
  weekly trends above 92 days (QA1-17); `unavailable` instead of `denied` on the dashboard (QA1-18); SOS from the stored
  type (QA1-14); Draft kept off the banner (QA1-20); registration channel returned, audited and correctable (QA1-13).
- **Summary wording:** waits under a day read in hours ("the oldest has waited 5 hours", UX-18); a true 0 reads "No …" and is never printed as "0 …" ("No payments failed, expired or were refunded."; only the non-zero problems otherwise); plurals and the singular follow the count.
- **Additions:** `summary` sentences on every overview reply; compare `n` for medians; `within_published_time` `{n: 0}`;
  `active_events`; relief `pending_review`; budget `note` and `history`, amount above 0, `cash_payouts_without_amount`;
  `filed_by_status`; `awaiting_release`; payment `method` filter; dashboard `test_data`; overdue candidates' target.
- **Storage:** index on `resident_ids.barangay` (migration `0004_dashboards_fix_indexes`).

## Unreleased: overview exports with "Prepared for" (Q-50, Q-56)

- **New `GET /staff/overview-exports/{page}?format=pdf|xlsx|docx`** for `sakuna`, `dokyu`, `tulong`, `residents`
  and `payments`, with the page's filters and an optional `prepared_for` (trimmed, at most 120 characters, escaped),
  printed in the header and recorded in the audit (`overview.export`). Built from the same reads and gates as the
  overview: denied blocks are written as not available, and age × sex keeps its suppression.
- **Who may export (interim, Q-56):** Sakuna, Export reports; Residents, the Export action; Dokyu, Tulong and Payments
  are 403 `EXPORT_POLICY_PENDING` for now. Refusals are audited (`overview.export_refused`).
- Word files are written with the repo's own zip (`src/lib/docx.ts`); no new dependency.

## Unreleased: the Merged dashboard's figures and urgent-task candidates (DB-40, Q-47)

Additive on `GET /staff/dashboard`; existing cards keep their shape and values. Shapes:
`implementation/sprint-plan/API-DASHBOARDS.md` §4.
- Every card gains `oldest_waiting_days` (null where it doesn't apply). New `mark_to_release` cards per kind, only for
  people with Release & pickup / Payouts.
- New `incidents` (oldest and newest unvalidated report), `requests.<kind>` (oldest open, Mark to Release, overdue
  against the published processing time; null fields where a page isn't open to the person), `verification`.
- New `urgent`: up to 10 candidates from the person's own sources, ranked safety → overdue → pickup → oldest open,
  oldest first, each with a fixed plain-words `why`; `state` is `has_tasks`, `all_clear`, `partial` or `no_sources`.

## Unreleased: Residents and Payments overview figures; Digital ID claimed and registration channel (DB-30, DB-32, Q-17, Q-20, Q-52, Q-53)

Additive. Shapes: `implementation/sprint-plan/API-DASHBOARDS.md` §3.
- **New `GET /staff/resident-analytics`** (contract `resident-analytics-v1`): `registrations` (registered now and per
  week, per barangay; counts only, **no population or census figure**, Q-52), `verification`, `funnel`,
  `digital_id`, `channels`, `households` and `demographics` (age × sex with cells 1–4 shown as "<5" and complementary
  suppression, applied on the server, Q-17).
- **New `GET /staff/payment-analytics`** (contract `payment-analytics-v1`): `collections`, `states`, `pending`,
  `reconciliation`; always `test_data` with `MOCK_PAYMENTS` and `test_payments_only: true` (Q-20).
- **Digital ID claimed (Q-53):** `GET /citizen/resident-id` records, once per resident, the first successful fetch
  (new collection `resident_id_claims`, migration `0003_resident_id_claims`). The reply is unchanged.
- **Registration channel (Q-53, Q-60):** `POST /staff/households/{id}/members` accepts optional
  `registration_channel: "walk_in" | "outreach"` (stored on the member). Omitted, it is recorded as not recorded.
  Resident accounts are all self-registered in the app and count as App.
- **Recording start:** the server stores once, at start-up, when it began recording these two
  (`system_settings` key `dashboards_recording_since`); the overview reports it as `recorded_since`.

## Unreleased: Dokyu and Tulong overview figures, processing days and programme budgets (DB-20, DB-21, Q-49, Q-58)

Additive. Shapes: `implementation/sprint-plan/API-DASHBOARDS.md` §2.
- **New `GET /staff/service-analytics?kind=dokyu|tulong`** (contract `service-analytics-v1`): blocks `queue` (status
  counts now, filed, decided and released in range, time to decide, turnaround in calendar and working days, time per
  stage, oldest per stage, the per-service table with its target and overdue count), `pickup`, Dokyu `fees` (paid net
  of refunds; test payments) and Tulong `cash`, `classes` and `budgets`. Each block has its own sub; scope as
  `GET /staff/requests`. Default range 30 days; `compare=previous`; `test_data`.
- **New `GET|PUT /staff/services/{key}/processing-days`:** an optional processing time in working days, entered by the
  service's managers (Approve on the item, or Super Admin; Q-57). The catalogue's "days" text is not parsed (Q-58).
  Audited `service.processing_days_set`.
- **New `GET /staff/tulong-programmes/{key}/budgets`, `PUT|DELETE /staff/tulong-programmes/{key}/budget`:** an
  optional budget per programme and period (centavos), same gate; overlapping periods are 409
  `BUDGET_PERIOD_OVERLAP`. Audited `tulong.budget_set` / `tulong.budget_removed`.
- **Storage:** two new collections, `service_targets` and `tulong_programme_budgets` (migration
  `0002_dashboard_targets_budgets`), and an index on `tulong_payouts.service_key` plus a sorted `paid_at`.

## Unreleased: dashboard conventions on the Sakuna analytics (DB-04, DB-10, DB-11)

Additive; the contract names are unchanged and a v1.5 client reads what it read before. Full shapes:
`implementation/sprint-plan/API-DASHBOARDS.md` §0–§1.
- **All three `GET /staff/sakuna-analytics/*`:** new query `compare=previous` and new reply fields `test_data`,
  `test_data_reasons` (`NON_PRODUCTION`, `MOCK_SIGN_IN`, …) and `compare` (null unless asked). `compare` holds the
  previous period of equal length (ending the day before `from`) as `blocks.<block>: Source<{<figure path>: number|null}>`
  with range-based figures only; a block denied now is denied there too, never 0.
- **Incidents:** `command.data.step_timings[]` (received → validated → dispatched → responding → closure review →
  closed; median and p90 minutes with `n`, null figures below `step_timings_min_n` = 5; adopted legacy cases excluded).
- **Advisories:** `in_effect_by_level {info, warning, danger}` (adds up to `in_effect_now`) and `published_in_range`
  on both blocks.
- **Evacuation centres:** `flows.data.totals` (the sums of the daily points). Only `flows` is compared.
- The analytics workbooks name the new figures in words ("Time per step: Received to validated").
- **New `GET /staff/sakuna-analytics/summary` (DB-12):** blocks `damage` (barangays with a submitted or validated
  assessment whose latest submission is in range; Damage & needs + damage office, else `denied`
  `DAMAGE_OFFICE_UNASSIGNED`), `stock` (lots at or below their item's low-stock line now, `authority: "test_only"`;
  lots with no declared opening make it `partial` `SOME_LOTS_UNKNOWN`) and `relief` (physical relief releases recorded
  in range); stock and relief need Relief & logistics and a relief office (else `RELIEF_OFFICE_UNASSIGNED`). Same head,
  `compare` and default range (90 days) as the other Sakuna analytics.

## Unreleased: fixes from the E2E-1 run (E2E1-04, E2E1-06, E2E1-14, E2E1-20)

- **Programme rules (E2E1-04).** A Tulong programme's office label now resolves to the office directory by key, exact
  name, or the same name without "Municipal", "Office", "of", "the", "and"/"&", "for" (only when exactly one office
  matches; never guessed). "Office of the Municipal Mayor", "Municipal Disaster Risk Reduction and Management Office" and
  "Municipal Public Employment Service Office" now resolve. `GET /staff/relief-program-rule-context` no longer fails with
  503 for everyone when one programme's office is not in the directory: that programme is listed with
  `can_open.allowed:false` and reason `RULE_OFFICE_SOURCE_UNAVAILABLE` (today: Social Pension, "Office for Senior
  Citizens Affairs", an LGU data fix). Opening such a programme still answers 503 `RULE_OFFICE_SOURCE_UNAVAILABLE`, now
  naming the office (`details.office`). The same resolution is used by relief QR binding and relief physical authority.
- **Evacuee assistance (E2E1-06).** `POST /staff/evacuation-families/{id}/assistance` names the field in
  `VALIDATION_FAILED` messages as the portal labels it ("Assistance kind is required", "Recorded provider is required",
  "Required follow-up is required", "Performed at" for the time, "Private staff note must be at most 4000 characters").
  What is accepted is unchanged.
- **Analytics workbooks (E2E1-14).** The `*-analytics` exports use readable block and figure names ("App and staff
  reports (Command & response)", "By phase · received", "Time to first validation · Median (minutes)", "By barangay:
  Matanglad"); stored status words are kept as stored; ids are no longer written.
- **Family profiling address (E2E1-20, with QA's follow-ups).** One family reads one way. The family address is the
  head's stored address, else the household form's, else the household's stored barangay with "Milagros, Masbate". The
  head and every member without an address of their own share it; a linked member whose own record names a different
  barangay (and no address) is left blank. Anyone with their own stored address keeps it.
- **Tulong refusal code (additive).** `POST /citizen/requests` now answers 409 `TULONG_ACTIVE_APPLICATION` ("You already
  have an active application for this assistance.") when the resident's latest application for that assistance is
  Approved or Mark to Release. `TULONG_RECEIVED` now means Released or Completed only; `TULONG_ACTIVE` is unchanged for
  open applications before approval. Which applications are refused is unchanged; all three carry `details.request_id`
  and `details.reference`. Clients that do not know the new code should treat it like `TULONG_ACTIVE`.
- **Family address barangay check:** members are compared against the barangay the family address was built from (the
  head's when it is the head's address; else the family record's).
- **Analytics notes and statuses in words:** the `not_available` reasons no longer quote field keys; workbook block
  statuses read "Not available to you: no readiness centre is assigned to you (READINESS_CENTRE_UNASSIGNED)".
- **Analytics workbooks** also write this module's own category keys as words ("Resident app", "Staff intake",
  "Adopted older-app report", "Not triaged yet"); stored status words stay exactly as stored.

## Unreleased: staff payments carry the fee level (`handled_by`)

Additive. `StaffPayment` (`GET /staff/payments`, `GET /staff/payments/{id}`, and the `mark-paid` and `refund` replies)
gains `handled_by`: `barangay` or `lgu`, the paid request's level, the value the cashier rule checks (a Barangay
Treasurer never takes or refunds an `lgu` fee: 403 `WRONG_LEVEL`). The portal can now offer "Mark paid" and refunds
only to the right cashier. Null only if the request no longer exists. The citizen `Payment` shape is unchanged.

## Unreleased: Dokyu fixes from the end-to-end regression (E2E2-06, E2E2-07, E2E2-10)

- **Claim code (E2E2-06).** `claim_code` and `claim_code_expires_at` on the citizen request replies (`GET
  /citizen/requests[/{id}]` and every other reply carrying a `ServiceRequest`) are set only while the request waits at
  Mark to Release; after Released or Rejected they are `null`. The status notices after Mark to Release no longer carry
  the code. The staff release check (`claim_code` on `POST /staff/requests/{id}/transition`) is unchanged. Clients that
  show the code only when it is non-null (the mobile app) need no change; the portal never reads it.
- **Fee-assessed notice (E2E2-07).** `POST /staff/requests/{id}/fee` now emits `request.fee_assessed` (payload adds `fee`
  and `corrected`) for a request with a resident account. The case notice stays **off** unless the deployment lists it
  in `resident_case_notices` (Q-06); wording: "a fee was added. Open the request to see the amount and pay." (a
  correction says "the fee was changed").
- **Mock checkout page (E2E2-10, server part; dev only).** `GET /dev/payment-checkouts/{providerRef}` answers a plain HTML
  page to a browser (Accept: text/html without application/json) with "Pay (simulated)" and "Cancel payment" buttons;
  API clients still get the JSON. New `POST /dev/payment-checkouts/{providerRef}/complete` (form post `outcome=paid|failed`)
  sends the signed mock webhook and answers a page saying what happened and to return to the app. No money moves; live
  gateways wait on Q-20.

## Unreleased: Sakuna v2 QA fixes after milestone 4

- Family profiling column V (Permanent Address) never duplicates or drops a part: the stored full address as entered
  (it holds the house, block, lot and street), followed only by the sitio/purok, barangay, municipality and province
  it does not already contain (case-insensitive). The barangay counts as present only as a whole comma-separated
  segment "X", "Barangay X", "Brgy. X" or "Brgy X" (a street named after it does not count), and the municipality and
  province only as whole segments; with no full address, the parts joined.
- `GET /staff/evacuee-profiling/centres/{id}/summary` `rooms[]` entries gain `room_id` (the value `room_id` accepts),
  counted over the people the caller may see.
- `GET /staff/evacuee-profiling/centres` counts only the people the caller may see (their evacuation offices and
  barangays); a centre with none in scope is not listed.
- Export file headers print a barangay filter by its name with the id in brackets (and an office filter likewise).
- The analytics endpoints (and their exports) default to the last 90 days when no range is given, as the register does
  (was 30).
- `SAKUNA_EXPORT_PERSONAL` adds reporter names to the incident-register export; the report description is never
  exported (wording corrected).

## Unreleased: Sakuna v2 evacuee family profiling (§5)

Additive. The LGU's `Pre-DisasterProfile` template (committed under `src/modules/evacuee-profiling/template/`, with only
the author, last-modified-by and local-path properties blanked; SHA-256 pinned) filled with the people recorded present
in one managed evacuation centre.
- `GET /staff/evacuee-profiling/centres`: the centre picker (Evacuee monitoring View with an evacuation office).
- `GET /staff/evacuee-profiling/centres/{id}/summary`: before download, without names: families, people, withheld,
  rows added, rooms, the age distribution by the template's header classes, `template_differences` (people the
  template's own formulas count differently: defects D-1, D-2, Q-25), `data_gaps` (including `member_name_unplaced`)
  and whether the caller may export. Needs View evacuee needs.
- `GET /staff/evacuee-profiling/centres/{id}/export`: the `.xlsx`. Needs View evacuee needs, Export reports on Evacuee
  monitoring (no built-in role, Q-17), the actual actor, the evacuation office and barangay scope of every family and
  the centre in scope. Families outside scope: 409 `PROFILING_SCOPE_INCOMPLETE` unless `accept_partial=true`; a partial
  file ends `-PARTIAL` and carries `SakunaExportPartial` / `SakunaExportWithheldFamilies` file properties (never in the
  sheet). Nobody present: 409 `PROFILING_EMPTY`; over 2,000 people: 409 `PROFILING_TOO_LARGE` (use `room_id`);
  synthetic-arrival centres: 409 `SYNTHETIC_SOURCE`; a changed asset: 503 `PROFILING_TEMPLATE_CHANGED`. Headers
  `X-Export-Rows`, `X-Export-Families`, `X-Export-Partial`. Audited: `evacuee_profiling.export` (counts, partial,
  template hash) and every refused attempt `evacuee_profiling.export_refused` (code only); no personal values.
- The sheet keeps every style, formula, merge, drop-down, conditional format and the Folio landscape setup. Over 30
  people, rows are copies of row 36 and the TOTAL row, its ranges, merges, formats, drop-downs, calcChain and dimension
  move with them. Columns waiting on the LGU and fields Sakuna does not store stay blank (FIELD-MAPPING.md).

`src/lib/zip.ts` gains `readZip`, a central-directory reader for ordinary zip files.

## Unreleased: Sakuna v2 exports (§4)

Additive. `GET /staff/sakuna-exports/{dataset}?format=xlsx|pdf` returns what a Sakuna page shows, as a file, with the
page's own filters, permission and scope (the same service functions the page reads). Datasets: `incident-register`,
`incident-analytics`, `evacuation-centres`, `centre-analytics`, `advisories`, `advisory-analytics`.
- Record datasets need the page's View plus `Export reports` on the same Sakuna sub (Incident reports or Command &
  response; Evacuation centres or Centre profiles; Advisories & alerts). No built-in role holds it (Q-17, Q-01). A source
  the caller cannot export is named under "Not included" in the file header, never silently dropped; none: 403
  `EXPORT_NOT_GRANTED`. Analytics datasets need only View and keep each block's status (a denied block is written as
  denied, not zero).
- Actual actor only: 403 `ACTUAL_ACTOR_REQUIRED` under view-as.
- More than 5,000 rows: 409 `EXPORT_TOO_LARGE` (`details: {rows, max}`), never truncated.
- Files: a header block (title, filters and dates, generated time in Asia/Manila, actor, scope, row count, included and
  not-included sources). `.xlsx`: inline text only (never a formula), real dates, frozen and filtered header, landscape,
  fit to width, print titles. `.pdf`: landscape A4, wrapped cells, header repeated per page, "Page x of y"; Helvetica
  (WinAnsi), so characters outside it print as "?".
- Reporter names are left out unless `SAKUNA_EXPORT_PERSONAL=on` (Q-17); the report description is never exported.
  Location description and title are resident free text and are included (Q-17 to confirm).
- Audited as `sakuna.export` with dataset, format, filters (the search text by its length only), rows, and sources
  included and not included. Headers: `Content-Disposition`, `X-Export-Rows`, `Cache-Control: no-store`.

## Unreleased: Sakuna v2 analytics (§3), and scope before existence on legacy reads

Additive. Three read-only analytics endpoints compute figures from stored records only, one block per data source
(`available`, `partial`, `denied` or `unavailable`, with reasons; a denied block carries no figures and missing data is
never zero). Ranges are inclusive Asia/Manila dates, default the last 90 days (the register's default), at most 366; daily buckets, weekly over
92 days.
- `GET /staff/sakuna-analytics/incidents`: `command` and `legacy` blocks: totals, by phase/status, type, barangay,
  source, reported urgency, reviewed severity, resolution, trend, and timings (median and p90 minutes with n) from server
  receipt to the first server-recorded validation, dispatch and approved closure. Adopted legacy cases are excluded from
  timings; "arrived" is labelled staff-reported. View without a command office: `denied` / `COMMAND_OFFICE_UNASSIGNED`.
- `GET /staff/sakuna-analytics/evacuation-centres`: `listing` (legacy centres; occupancy labelled as typed in by hand),
  `profiles` (managed centre profiles as reported; Centre profiles), `roster` (people recorded present per centre in the
  caller's evacuation scope), `managed` (assigned centres with approved readiness and a counter; others excluded with
  reasons) and `flows` (people arriving, checking out and transferring per day from the evacuation history). Empty
  assignments are `denied` with `EVAC_OFFICE_UNASSIGNED` / `READINESS_CENTRE_UNASSIGNED`. Synthetic-arrival centres are
  excluded.
- `GET /staff/sakuna-analytics/advisories`: `managed` (S04; `ALERT_OFFICE_UNASSIGNED` without an advisory office) and
  `legacy` blocks: state, level, audience, in effect now, publication trend. No scheduled state, no category and no real
  delivery exist (`not_available`).

`GET /staff/incidents/{id}` and `GET /staff/incidents/{id}/photo` now check barangay scope before answering
`COMMAND_ENDPOINT_REQUIRED`, so an out-of-scope caller gets 403 `OUT_OF_SCOPE` and cannot tell an app report from an
older one. `from`/`to` on the register (and the new endpoints) must be real calendar dates (`2026-02-31` is 400).

## Unreleased: Sakuna v2 incident register, legacy photo read, reporter contact (§2)

Additive. `GET /staff/incident-register` lists the incident reports of both stores for the Incident reports page,
newest first by server receipt time (`received_at`; for an adopted legacy case, the original report's time, with
`adopted_at` the adoption). Command & response cases (resident app, staff intake, adopted legacy) are read under the
same permission, office, event and barangay filters as `GET /staff/command-incidents`; unadopted legacy reports under
Incident reports and barangay scope, as `GET /staff/incidents`. Each item says its store (`kind`) and source
(`source.channel`: `resident_app`, `staff_intake` with `staff_channel`, `legacy_resident`, `legacy_adopted`). A store
the caller cannot read is `denied` in `sources` with its reason, never silently empty: no permission (`NO_ACCESS`), or
Command & response View without an office assignment (`COMMAND_OFFICE_UNASSIGNED`). Neither store is 403 `NO_ACCESS`.
Filters: `from`/`to` (inclusive Manila dates; with neither, the last 90 days, echoed in `range` with `defaulted:true`),
`source`, `phase`, `legacy_status`, `type`, `barangay_id`, `event_id`, `q`. More than 5,000 rows from one store in the
range is 409 `REGISTER_LOCAL_LIMIT` (never truncated; narrow the range). `GET /staff/incident-register/summary` gives the
counts per store for the same filters. Phases and statuses are returned as stored keys (Q-05). The register never
returns the reporter mobile or the description that the legacy mirror rows of command cases hold (Q-17).

`GET /staff/incidents/{id}/photo` returns a legacy report's photo as authenticated bytes under the report's own gate
(Incident reports + barangay scope); `{id}` may be the ref. 404 `NO_PHOTO` / `EVIDENCE_UNAVAILABLE`; 409
`COMMAND_ENDPOINT_REQUIRED` for command-managed rows. `GET /files/{id}/url` is unchanged.

`GET /staff/command-incidents/{id}/reporter` gives a resident reporter's name and mobile only, for a call-back, to
Command & response Respond on an in-scope case, and audits each read (`command.reporter_read`, fields not values). It
answers 403 `POLICY_PENDING` until `INCIDENT_REPORTER_CONTACT=on`. New settings, both default `off` and parsed strictly
(`on`/`off`; anything else stops start-up): `INCIDENT_REPORTER_CONTACT`, `SAKUNA_EXPORT_PERSONAL` (reserved for the
Sakuna exports), Q-17. Each applies to every holder of the permission. CORS now exposes `X-Export-Rows`,
`X-Export-Families` and `X-Export-Partial` for the Sakuna exports.

## Unreleased: placeholder push devices are not phones, and advisory field messages (Final-QA F-4, L-2)

A `push_token` starting with `placeholder-` (the stand-in older mobile builds sent where they had no push token: web,
iOS before Firebase, a build where Firebase did not start; the app now registers real FCM tokens only) is no phone. Pushes skip it: a resident with only such devices
is logged `no_device`, never `sent`, so `delivery.sent` ("sent to a phone") on `GET /staff/broadcasts[/{id}]` and the
delivery log count real devices only. It is not counted in `devices` on `GET /staff/advisories/audience-count`, and a
resident with only placeholders counts in `missing_device` of the S04 advisory audience. `POST /devices` keeps one
placeholder per account: registering any token removes the account's other `placeholder-` rows (a fresh web sign-in
left one behind each time; 2 residents showed "47 sent to a phone"). Real tokens are untouched, upsert by token and the
200/201 replies are unchanged, and `progress` already counted residents. No schema change; two descriptions changed.

Workflow effect: because a placeholder-only resident now counts in `missing_device`, publishing a community-targeted S04
advisory answers `409 COVERAGE_FOLLOWUP_REQUIRED` until a coverage follow-up is recorded whenever a targeted member has
no real device. Today that is every web- or iOS-only member, so most community advisories will need the follow-up until
real push tokens exist. Municipality-wide advisories are not affected.

The S04 advisory writes (`POST /staff/alert-advisories`, `PATCH /staff/alert-advisories/{id}` and the review,
approve, publish, withdraw, supersede, outreach and follow-up bodies, plus alert communities and memberships) give each field its own
`VALIDATION_FAILED` message in `details[].message` and the top-level message, named as the portal form labels it
("Authority verification source is required", "Title must be at most 140 characters") instead of zod's
"Too small: expected string to have >=1 characters". Code, `path` and `params` keep their shape; what is accepted is
unchanged.

## Unreleased: receiving inbox `restricted_incoming`, and the snapshot refreeze (I-11)

`GET /staff/normal-transfer/receiving-inbox` gains `restricted_incoming: {families, transfers}`: incoming transfers of
families outside the caller's office and barangay scope are counted there, across all pages and honouring the state
filter, instead of refusing the inbox (`403 EVAC_OFFICE_OUT_OF_SCOPE`). No family, member, label or transfer identity of
those families is returned; `items` lists only in-scope transfers. Additive.

`docs/openapi-v1.json` is refrozen. Besides `restricted_incoming`, it now records the centre-profile fields shipped
without a refreeze: `reported_services` (each service `unknown`, `available` or `unavailable`) on the staff
centre-profile reads and writes, and `reported_services` with `services_checked_at` on the public
`GET /centre-profiles` and `GET /centre-profiles/{id}`.

## Unreleased: the same target rules on every office assignment write (I-10)

`PUT /staff/alert-office-access/{personId}`, `/staff/damage-office-access/{personId}` and
`/staff/report-office-access/{personId}` refuse giving a turned-off staff member an office they did not hold
(`409 ASSIGNMENT_TARGET_DISABLED`), as the command write does; taking offices away still works.
`PUT /staff/evacuation-office-access/{id}` and `/staff/relief-access/{id}` now refuse an id whose account is not staff
(`404 NOT_FOUND`) and giving a turned-off staff member more offices, receiving centres or warehouses
(`409 ASSIGNMENT_TARGET_DISABLED`). They still accept the Super Admin, oneself included: relief stock and the evacuation
receiving flows need an explicit scope even for the Super Admin (pending Q-01).
`GET /staff/relief-access` refuses anyone but the actual Super Admin with `403 SUPER_ADMIN_ONLY` (it answered
`403 NO_ACCESS` to a caller without the relief permission), like `GET /staff/evacuation-office-access`. A refusal writes
nothing. No schema change.

## Unreleased: office assignment reads and write rules (IG-09)

Adds `GET /staff/command-office-access`, `/staff/alert-office-access`, `/staff/damage-office-access` and
`/staff/report-office-access` (View on Access control › Permissions, the view level of the Grant and Revoke the writes
need), plus `GET /staff/evacuation-office-access` and `/staff/relief-access` (actual Super Admin, like their writes).
Each pages the current rows (`person_id`, `office_ids`, the events, receiving centres or warehouses, `version` for
`expected_version`, `updated_at`) and returns the office catalogue; a person with no row sends `expected_version: 0`.
The command, alert, damage and report PUTs now refuse a write while viewing as someone
(`403 OFFICE_ACCESS_ACTUAL_ACTOR_REQUIRED`), a Super Admin target (`403 SUPER_ADMIN_IMMUTABLE`) and oneself
(`403 SELF_EDIT`); an unknown target is `404 NOT_FOUND` (command answered `400 INVALID_RESPONDER`). A turned-off staff
member's command offices and events can now be taken away; giving them more is `409 ASSIGNMENT_TARGET_DISABLED`.

## Unreleased: relief catalogue edits, office names and cycle list (P1 lane E)

Adds `PATCH /staff/relief-warehouses/{id}` (`editReliefWarehouseReference`), `PATCH /staff/relief-items/{id}` (`editReliefItemReference`) and `PATCH /staff/relief-cycles/{id}` (`editReliefCycleReference`), body `{client_uuid, expected_version, data}` with the full create `data`, answering the updated record. Same action and office scope as create (Manage relief catalogue plus explicit relief office), 409 `VERSION_CONFLICT` on a stale version, one audit row per change. Conservative in-use rule, pending an owner/LGU decision (Q-26, Q-13): 409 `RELIEF_ITEM_IN_USE` (unit, decimal places, office), `RELIEF_WAREHOUSE_IN_USE` (office) and `RELIEF_CYCLE_IN_USE` (office, code) once other records reference the row; `RELIEF_CYCLE_CODE_EXISTS` for a duplicate code. Adds `GET /staff/relief-cycles` (`listReliefCycleReferences`, optional `office_id`, cursor paged, caller's relief offices only). `GET /staff/relief-context` gains `offices: [{id, name}]` for the caller's relief offices (all for Super Admin). Lost warehouse create replies: Manage relief catalogue now reads an unassigned warehouse in the caller's own relief offices (stock use still needs the assignment), and resending `POST /staff/relief-warehouses` with the same `client_uuid` and data answers 200 with the stored record instead of 409; a differing resend stays 409 `RELIEF_REFERENCE_EXISTS`, now with `details.current`. Additive; no migration. See [BE-S07 catalogue reference edits](be-s07-integration.md#catalogue-reference-edits).

## Unreleased: 503 STORAGE_UNAVAILABLE (Phase 2b)

When object storage cannot be reached or refuses a request (network, timeout, credentials; `STORAGE=s3`), any route
that reads or writes file bytes now answers `503 STORAGE_UNAVAILABLE` ("File storage is unavailable; try again
shortly") instead of `500 INTERNAL` or a request that hung. A failed upload stores no file row. `DELETE /files/:id` and
wallet photo replacement still succeed during an outage; the object is removed later by the orphan sweep. A request
waiting on storage gets its 503 within about 20 s, also when it needs several stored objects (the first failure
ends it), and never holds up other requests (the database is never kept waiting on the bucket). A centre review
manifest with 10 or more required originals, which failed with `500 INTERNAL` earlier on this branch, now succeeds up
to the schema's limit of 50. No route,
schema or success response changed; like `500 INTERNAL`, the code is not listed per route.

## Unreleased: command cases in the dashboard and work queue

App-submitted incidents are command cases (`POST /citizen/command-reports`), which the legacy Sakuna cards and `incident` work items leave out (`command_managed`). `GET /staff/dashboard` now adds two `sakuna` cards, `command_received` ("New command reports", phase `received`) and `command_active` ("Active command incidents", phases `received`, `validated`, `dispatched`, `responding`, `closure_review`), and `GET /staff/work-queue` adds items of kind `command_incident` (`id` = command case id, `ref` = the case's `IR-` reference, `title` = assessed title, `who` = reporter, `status` = the command phase, `action` = `Verify` | `Dispatch` | `Respond` | `Close`, `link` = `/sakuna/command-and-response/incident/<id>`), counted under `counts.command_incident`. Both appear only for staff who may view Sakuna → Command & response, and use the same barangay, office and event assignment as `GET /staff/command-incidents`; an item appears only when the person holds its action. By default only the Super Admin has Command & response. Legacy cards and `incident` items are unchanged. No new route or schema change (`WorkItem.kind` and card keys were already free strings).

## Unreleased: readable validation messages

`400 VALIDATION_FAILED` from a request schema now has a readable top-level `message` that names the first failing field (for example `Add private triage notes`, `Password is required`, `Client uuid must be a valid UUID`, `From: YYYY-MM-DD` where a schema's own message does not name the field), with ` (and N more problems)` when there are several; it used to be `Invalid body` / `Invalid querystring` / `Invalid params`. `code` and `details[]` (`path`, `message`, `params`) keep their shape, and `details[].message` is unchanged except where a schema now gives its own sentence. The command triage body (`POST /staff/command-incidents/:id/verify`) gives field-specific sentences (`/triage/notes` → `Add private triage notes`). `TRIAGE_EVIDENCE_REQUIRED` and `DUPLICATE_REVIEW_REQUIRED` keep their codes and now name each missing item in the message and in `details[]` (`{path, message}`, the same shape as a validation issue). Clients still branch on `code`, never on the message.

## Unreleased: actual staff batch metadata creation

POST /staff/relief-lots explicitly rejects view-as with403 RELIEF_ACTUAL_ACTOR_REQUIRED before insertion/audit. Existing strict200 reference, current catalogue/scope guards, UUID-as-row-ID duplicate409 semantics and unknown opening/null stock readback remain. No idempotent command receipt, active-reference policy or item-version precondition is added. Opening/receiving remain separately authorized stock actions.

## Unreleased: assigned physical-count stock correction

Activates the existing unavailable lot adjustment path with the agreed strict total-count request, explicit assignment/current action for every actor including SuperAdmin, protected held/quarantine floor and signed immutable ledger. Durable no-change originals/audits have no stock movement or lot update; existing own stock recovery adds the correction variant. Existing opening/receive and citizen receipts remain unchanged; frozen reports stay frozen. Historical operationId preserved. See [stock correction](stock-correction.md).

## Unreleased: basic staff creation

POST /staff/users rejects view-as with 403 VIEW_AS_FORBIDDEN before identity creation. Its existing unsupported-provider 501 NOT_SUPPORTED response is now documented. Actual Admin users visibility and Permissions Grant remain required; created accounts have no grants. No invitation delivery, command recovery or cross-provider atomicity is implied.

## Unreleased: S09-2 basic current scoped reports

Adds opt-in current_scoped generation for situation, vulnerability/preparedness and evacuation/inventory, preserving default S09-1. Five pure bounded source adapters, independently rechecked saved source authority, safe aggregate lineage, exact unit groups and frozen JSON/CSV. Filing event/period are explicitly not source attribution/history. One additive families barangay index; no source initialization or migration. See [current scoped reports](current-scoped-reports.md). Compiled integration/UI/independent QA remain separate.

## Unreleased: S07 opaque QR distribution lookup

Adds four S07-RELIEF-QR-1 own/reference/original-recovery/staff-resolution operations and optional live reference guard on existing release/receipt bodies. Server-scoped canonical account-owner binding, original recovery, existing policy/approval/claim/action/stock protections and independent opaque audit identity remain; scan grants no authority. Two additive protected local collections and existing command journal, no new dependency, TTL or policy defaults. See [QR distribution contract](relief-qr-distribution.md). Actual compiled client integration/UI/independent QA remain separate gates.

## Unreleased: S03 operational command overview

Extends the existing staff command overview with `command-operational-overview-v1`, bounded active/affected-case counts and three independently authorized readiness, inventory and publication summaries in place of literal null placeholders. Explicit scope, evaluation/source times, unknown/partial/denied states, exact item/unit stock and canonical-community denominators preserve privacy and source semantics. No citizen/session/physical-write change, migration or new dependency. See [operational overview](command-operational-overview.md). Integration and independent QA remain separate gates.

## Unreleased after 1.8.1: S07 staff rules and assessment A

Adds actual-controller-only GET /staff/relief-access-targets/:person_id for normal setup discovery of the target profile UUID and current relief scope/version, without mutation. Existing PUT remains unchanged; no view-as access.

Adds ten S07-PROGRAM-RULES-2/S07-RELIEF-ASSESSMENT-2 staff routes for exact raw drafts, explicit immutable publication/revocation, originals, separate mapping and pure current evaluation. Actual assignment/fine/office/geographical checks, canonical rejection proofs and atomic audit/original persistence apply. Missing shared family/centre authority remains needs_verification; no citizen stage or stock mutation. Existing 396 API paths retain identical schemas. See [rules and assessment A](S07-RULES-ASSESSMENT-A.md).

## Unreleased after 1.8.1: S07 administrative draft review

Adds five S07-REVIEW-1 staff queue/detail/history/review/recovery routes, immutable administrative ledger and same-UoW original command/audit. Independent request/review concurrency, exact UUID body binding, current/historical scope, actual Approve relief and private citizen allowlists preserved. Neither outcome transitions a draft or changes stock/entitlement. See [administrative contract](be-s07-administrative-review.md).

## Unreleased after 1.8.1: narrow S10 permission catalogue

Adds GET staff/access/catalog with current Permissions View guard, actual registered grant catalogue, complete bounded barangay references and current Grant/Revoke capabilities (false in view-as). Overflow returns explicit503 rather than partial references. Existing user discovery and versioned full-tree grant replacement are unchanged. See [permission catalogue contract](be-s10-permissions.md).

## Unreleased after 1.8.1: normal S07 staff stock recording

Adds explicit one-time opening declaration, usable receive, scoped inventory/item ledger and own original/current command recovery, new fine Declare opening stock and immutable stock movements. Existing receive route now requires expected_item_version alongside lot version and returns StockOutcome; old incomplete bodies are rejected rather than inferring units. Downstream relief authority remains unavailable. FileStore gains durable multi-collection redo/fencing/restart recovery. See [normal stock contract/setup](be-s07-stock.md); no accepted data migration or deployment.

## 1.8.1 (16 Oct 2026): safe citizen draft edit recovery

Citizen relief PATCH requires quantity/need/citizen_note plus UUID/version, all recoverable from safe own GET. Protected references/source/private note remain server-side; optional legacy references are immutable assertions. Fixes the f631de0 editor reconstruction gap without exposing staff fields or adding citizen catalogue/creation discovery. New mobile server-draft creation remains unavailable, as do all operational relief flows. See S07 integration guide.

## 1.8.0 (16 Oct 2026): BE-S07 independent relief drafts; operational policy held

Adds proposed scoped warehouse/item/cycle/empty-lot metadata, explicit relief access, exact decimal quantity foundation, durable canonical-family staff/citizen drafts with versioned actor UUID receipts/current scope/history/privacy and safe ZIP/retention boundary. Availability is null, never fabricated zero. Formal submission/stock receive/adjust fail503 without side effects; no successful allocation/issue/receipt/return/entitlement authority is implemented or claimed. No S07 shared runtime/reset/deployment. See [S07 bounded contracts and operational dependencies](be-s07-integration.md). Existing v1 operations retained.

## 1.7.0 (16 Oct 2026): BE-S06 independent evacuation contracts; operational authority held

Adds26 scoped registry/identity/draft/attestation/physical-command/assistance/own-family operations with actor UUID recovery, current grants/field privacy, additive durable state/history and linked-person uniqueness. Independent registry/assistance and own-family HTTP contracts are runnable; physical admission/transfer/checkout default to503 until accepted S05 centre/room/capacity/accessibility authority exists. Synthetic success adapter is test-only and cannot be configured outside tests. No shared S06 runtime, real centre seed, deployment or operational readiness claim. Safe personal ZIP and coordinated retention boundary included. Existing v1 operations retained; see [S06 contract](be-s06-integration.md).

## 1.6.0 (16 Oct 2026): BE-S04 canonical advisories

Adds sourced communities/account membership, dedicated office/fine-action authority, canonical advisory content review/approval/publication/withdrawal/supersession/history, separate outreach/follow-up, targeted versus explicit municipality-public feeds and safe canonical notification recovery. Managed legacy IDs cannot bypass new scope. Default provider is unavailable503; explicit local sandbox tests cover attempt dedupe, unknown outcomes, safe partial retry and authenticated raw-byte receipt replay/order. No real provider delivery or native transport claim. See be-s04-integration.md; additive collections and own safe personal membership export, no shared reset/deployment.

## 1.5.0 (16 Oct 2026): BE-S03 command and response

Adds account-owned canonical incident intake/tracking, scoped command triage/dispatch/response/independent closure, resource readiness and atomic people/resource allocation, actual receiver acknowledgement, legacy adoption, private original evidence and immutable history. Dedicated actions and office/event scope confer no automatic historical grants. Original-preserving command evidence purposes require bounded actual MP4 decoding; signed/bearerless reads are denied. Legacy command bypasses, retention and personal export are guarded. See be-s03-integration.md. Centre admission/stock/alerts remain unavailable; no production migration or deployment.

## 1.4.0 (15 Oct 2026): BE-S09 reports

Adds report context/office ACL, generation/library/snapshot/authenticated CSV+JSON/comparison/provenance and accountable improvement create/read/save/close/history. Dedicated action/office/source permissions recheck downloads; exports contain frozen allowlisted aggregate/minimal status manifests. Current and historical knowledge modes are explicit, with missing historical currentness/dependencies withheld. See be-s09-integration.md. Existing S01/S02/S08 contracts retained.

## 1.3.0 (15 Oct 2026): BE-S08 damage and needs

Adds dedicated staff damage context/canonical references, disaster events, office ACL, assessment create/save/submit/validate/correction/history/original-byte routes and same-event consolidation. Adds private original-preserving damage_evidence upload purpose; generic signed URL access is denied for this purpose. No existing route is removed. See be-s08-integration.md for DTOs, errors, access and currentness semantics.

## 1.2.0 (15 Oct 2026): BE-S02 preparedness

Adds staff barangay preparedness GET/PATCH, publication PATCH, history and scoped priority list; citizen preparedness GET and own checklist PATCH. All writes require expected_version. Staff requires dedicated Barangay preparedness View/Edit/Publish. Explicit source/date/method/expiry and validation/publication gates protect the minimal public projection. Existing S01 contracts and corrections retained. See be-s02-integration.md for exact domain/currentness/invalidation semantics.

## 1.1.9 (15 Oct 2026): dedicated display-name projection

S01 bundle adds identity `{family_name,head_individual_id,members:[{individual_id,display_name}]}`; registry family summaries add family_name/head_display_name. Canonical IDs remain unchanged. Dedicated vulnerability View authorizes only this scoped projection, without requiring generic Households access. No new endpoint or permission widening.

## 1.1.8 (15 Oct 2026): explicit vulnerability permissions

Security correction INT-S01-001: existing S01 staff routes require Residents / Household vulnerability sub-function and View; PATCH requires Edit and validation/confirmation additionally requires Verify on that exact item. Households grants do not qualify. No existing grant is automatically widened. Schema shapes are unchanged; OpenAPI descriptions and integration guidance now state this policy. Citizen ownership rules and other S01 boundaries are unchanged.

## 1.1.7 (15 Oct 2026): BE-S01 additive family support APIs

Adds own-family GET/PATCH `/citizen/household/vulnerability`, scoped GET/PATCH `/staff/families/:id/vulnerability`, scoped history and household vulnerability registry. New PATCHes require `expected_version`; existing endpoint inputs remain compatible. See [BE-S01 contract](be-s01-integration.md) for IDs/contact mapping, aggregation, invalidation and readiness limits. Frozen v1 contract updated; existing operations remain compatible.

## 1.1.6 (4 Oct 2026): cashier roles and portal follow-ups (patch)

Patch on 1.1.5. `docs/openapi-v1.1.5.json` is kept as a seventh permanent baseline (1.0.0 through 1.1.5), and `api-freeze.test.ts` checks the live API against all of them. `docs/openapi-v1.json` is the 1.1.6 snapshot (303 operations, up from 302: `GET /staff/roles/:key`). One **fix** changes who may call four routes (cashier roles); everything else is additive. Mobile is not affected.

| # | Change | Details |
|---|---|---|
| 1 | **Fix:** counter payments are a cashier function | `POST /staff/requests/:id/payment`, `POST /staff/payments/:id/mark-paid`, `POST /staff/payments/:id/refund` and `pay_now` on `POST /staff/requests/walk-in` are limited to the Treasurer roles from core/roles.ts (`treasurer`, `treasurer-staff`, `barangay-treasurer`) and the Super Admin. A person counts by the role last applied to them (`role_key`); per-person grants neither add nor remove it. Anyone else: **`403 CASHIER_ROLE_REQUIRED`** (`details {required_roles, role}`). A Barangay Treasurer may take barangay-handled fees in their barangays only: a municipal fee is `403 WRONG_LEVEL`, another barangay `403 OUT_OF_SCOPE`. Recording no longer needs Process on the item or Reconcile: the municipal Treasurer takes any fee in scope. Refunds still need the Refund action too (so `treasurer-staff` and `barangay-treasurer` cannot refund). Walk-ins without `pay_now` are unchanged (Process on the item); the cashier then records the payment. **Unchanged:** reconciliation (`POST /staff/reconciliation`, `/notes`: Reconcile, i.e. Treasurer and Accountant; verifying the books is not collecting), Tulong payouts (`POST /staff/payouts`: MSWDO/PDAO Release; the spec puts payouts in Tulong, `docs/backend-sprint-plan.md:71`, `:203`, `:308`), and gateway payments. Demo: two synthetic Treasurers, `treasurer1@milagros-admin.test` (Municipal Treasurer, LGU-wide) and `tawadtreas@milagros-admin.test` (Barangay Treasurer, Tawad), password `demo`. |
| 2 | `expected_version` on branding | `PUT /staff/settings/branding` takes optional `expected_version` (`409 VERSION_CONFLICT`, `details {expected, actual}`, 0 checked); `Branding` (GET and PUT) adds `version`; a no-op keeps it. Office hours already had this in 1.1.5 (`versions` on `GET /staff/directory/hours`, `version` on `GET`/`PUT /staff/directory/hours/:schedule`); nothing else was missing. `GET /app-content` branding is unchanged. |
| 3 | `GET /staff/roles/:key` | New `getRole`: one `RoleDto` (grant, holders, version, built_in), same access as `GET /staff/roles` (Access control › Roles); unknown key `404`. |
| 4 | Delivery log paging | `GET /staff/delivery-log` takes `cursor` and returns `next_cursor` (null on the last page). Keyset on (created_at, id), newest first, so rows arriving meanwhile do not shift later pages. `limit` default 100 and max 500 are unchanged, and without `cursor` the first page is what it always was. `summary` still counts every matching row. Unknown cursor `400 INVALID_CURSOR`. |
| 5 | `progress` on the create reply | `POST /staff/broadcasts` (send now or scheduled) and `POST /staff/broadcasts/:id/cancel` already returned `progress` in the `GET /staff/broadcasts/:id` shape (since 1.1.5, `queued` until the send job splits the audience); now documented in the operation and pinned by a test. |

## 1.1.5 (4 Oct 2026): M3 mobile asks and portal A5 (patch)

Patch on 1.1.4. `docs/openapi-v1.1.4.json` is kept as a sixth permanent baseline (1.0.0, 1.1.0, 1.1.1, 1.1.2, 1.1.3, 1.1.4), and `api-freeze.test.ts` checks the live API against all of them. `docs/openapi-v1.json` is the 1.1.5 snapshot (302 operations, up from 297: five single-record GETs). New response fields and optional inputs are additive; one input became optional. Three **fixes** change behaviour (transition conflict code, Onsite settlement, signed file link headers). `AppContentItem.photo {live, draft}` stays, with no deprecation.

| # | Change | Details |
|---|---|---|
| 0 | **Fix:** request transition conflict code | `POST /staff/requests/:id/transition` with a stale `version` returns `409 VERSION_CONFLICT` (was `409 STALE`), `details {expected, actual}` like every other versioned write. For one version, `details.legacy_code: "STALE"` and `details.version` (the current one) are kept so older readers still work; **both are removed in 1.2.0**. No other route returns `STALE` now (program windows moved in 1.1.4). |
| 1 | Assessed fee on citizen requests | `ServiceRequest` (every citizen request reply: submit, list, detail, cancel, resubmit, appeal) adds `fee_assessed` (true once the office set the fee with `POST /staff/requests/:id/fee`), `fee_centavos` (the fee as it stands; null while a fee "Assessed by the office" is not set, and for free requests), `amount_due_centavos` / `amount_due` (still to pay: null while not set; 0 / "₱0" when free or receipted), `fee_status` (`free` \| `awaiting_assessment` \| `due` \| `paid`) and `payment_instructions` (unpaid Onsite only). `fee` already held the assessed amount once set; the app showed the catalogue fee instead. The model has no fee breakdown (the office sets one amount), so there is no breakdown field. |
| 2 | Absolute `checkout_url` | `Payment.checkout_url` (citizen intent and list, staff payments) is an absolute URL: `PUBLIC_BASE_URL` (new env, optional, `http(s)://host[:port]`) when set, else the protocol + Host the request came in on, so under `npm run dev:lan` a phone gets its LAN address. The mock used to return a server-relative path. Signed file URLs (`/files/:id/url`) honour `PUBLIC_BASE_URL` too (they were already absolute from the request). |
| 3 | **Fix:** Onsite is receipted only at the counter | Filing with `payment_method: "Onsite"` no longer settles at once under `PAYMENT_CONFIRM_ON_SUBMIT=true` (it issued an onsite receipt backed by a `paid` "instant" payment). It now waits as a `pending` `counter` payment (`receipt: null`, `fee_status: "due"`, `payment_instructions`), and the receipt is issued when staff record it: `POST /staff/requests/:id/payment` or `POST /staff/payments/:id/mark-paid` (Process on the item, or Reconcile). GCash/Maya keep the simulated instant receipt under the flag. Spec: Onsite is "handled manually by staff" (see the v1.1.5 report for citations). |
| 4 | ERPAT published | `tulong_erpat_registration` (ERPAT Program Registration, MSWDO, fee `Free`) is now in `GET /catalog` (11 Tulong programs). Its grant item is `ERPAT`. That item is not in the portal's `TAB_ITEMS` yet (the server vendors `nav.ts` verbatim), so until the portal adds it under Tulong › Social welfare, office roles do not cover it: only the Super Admin, or staff granted on the service through the service builder, can work ERPAT applications. Existing data: an untouched seed draft is published on boot; a draft staff edited is left alone. Portal gap: add `ERPAT` to `TAB_ITEMS`; the server then re-syncs its copy. |
| 5a | Verification respond message | `POST /citizen/verification/respond`: `message` is optional when `id_scan_file_id` or `selfie_file_id` is sent; with neither it is required (`400 MESSAGE_REQUIRED`, `details.field: "message"`). An omitted message is stored as `""`. Request resubmission (`POST /citizen/requests/:id/resubmit`) takes no message, so it has no such rule. |
| 5b | Dev accounts | `GET /auth/methods` adds `dev_accounts {note, items: [{kind, identifier, mobile, name, role, barangay, scenario}]}` listing the seeded demo users, **only** with `AUTH_PROVIDER=mock` and `NODE_ENV` other than `production`. No passwords; `note` says every demo password is `demo`. The config already refuses mock auth in production, and the route checks both again. |
| 6 | **Fix:** signed file links cross-site (portal A5) | `GET /files/:id/raw?exp&sig` (the URL from `GET /files/:id/url`) answered with `Cross-Origin-Resource-Policy: same-site`, `X-Frame-Options: DENY` and `frame-ancestors 'none'`, like every API response, so a portal on another site could not show it in `<img>` (blocked by CORP), fetch it as a blob, or preview a PDF in a frame. It now sends `Cross-Origin-Resource-Policy: cross-origin` and `frame-ancestors <CORS_ORIGINS>` (no `X-Frame-Options`), `Vary: Origin, Referer`. A request that names another origin (`Origin`, else `Referer`; `Origin: null` too) keeps `same-site` and gets no CORS grant, so the browser refuses the bytes to that page. CORS was already right (`@fastify/cors` grants `CORS_ORIGINS` on every route, `credentials: false`: fetch the link **without** credentials). The HMAC signature, `FILES_URL_TTL_S` expiry (default 300 s), `private, max-age=60` and the `/files/:id/url` access check are unchanged; every other response keeps `same-site` and `DENY`. The URL host comes from `PUBLIC_BASE_URL` when set (item 2); before 1.1.5 it was the request's protocol + Host, which behind a TLS proxy without trusted forwarding is `http://<internal host>` (mixed content or unreachable from the portal), so **set `PUBLIC_BASE_URL` in every deployed environment**. |
| 7 | `expected_version` on settings-type writes | Optional `expected_version` (`409 VERSION_CONFLICT`, `details {expected, actual}`, 0 checked) on `PATCH`/`DELETE /staff/directory/offices/:id` and `/officials/:id`, `PATCH /staff/directory/halls/:id`, `PUT /staff/directory/hours/:schedule`, `PATCH`/`DELETE /staff/faq/:id`, `PATCH /staff/notification-templates/:key` and `PUT /staff/settings/retention/:record` (body on PATCH/PUT, query on DELETE). Responses carry `version`: `StaffDirectoryOffice`, `StaffOfficial`, `StaffBarangayHall` already did; `FaqEntry`, `NotificationTemplate` and `RetentionRule` add it (a rule never set is `0`; one set before 1.1.5 reads `1`). Office hours: a week's `version` is the sum of its day rows' versions (`GET /staff/directory/hours` adds `versions {standard, five_day}`, the PUT reply adds `version`); a no-op keeps it. Without `expected_version` writes behave as before. |
| 8 | Single-record directory GETs | New `GET /staff/directory/offices/:id` (`staffGetOffice`, id or key), `/officials/:id` (`staffGetOfficial`), `/halls/:id` (`staffGetBarangayHall`, id or barangay name, any casing) and `/hours/:schedule` (`staffGetOfficeWeek`, with `version`). Same View access as the lists; unknown `404`. |
| 9 | Broadcast progress | `Broadcast` adds `progress {status: queued\|sending\|done\|cancelled, total, sent, skipped, failed, pending, chunks_total, chunks_done, chunks_failed, percent}`, on the list and on the new `GET /staff/broadcasts/:id` (`getBroadcast`, poll it while sending). Counters are written by the split job and by each chunk (nothing is counted live): `total` residents picked, `sent` inbox notices written, `skipped` opted out of the (opt-in) channel, `failed` residents in a chunk that failed on its last attempt; when done, sent + skipped + failed = total. A chunk failing for good no longer leaves the broadcast `Scheduled` forever: it is counted and the broadcast completes. Per-device push results stay in `delivery`. Broadcasts sent before 1.1.5 show `total` = `sent` once Sent. |

## 1.1.4 (4 Oct 2026): portal follow-ups (patch)

Patch on 1.1.3. `docs/openapi-v1.1.3.json` is kept as a fifth permanent baseline (1.0.0, 1.1.0, 1.1.1, 1.1.2, 1.1.3), and `api-freeze.test.ts` checks the live API against all of them. `docs/openapi-v1.json` is now the 1.1.4 snapshot (297 operations, up from 296: the advisory audience count). Nothing from 1.1.3 is removed or renamed: `AppContentItem.photo {live, draft}` and purpose `welcome_screen` stay. Three **fixes** change a status or code (pickup scope, program window conflict code, draft media access); one new validation (upload aspect ratios).

| # | Change | Details |
|---|---|---|
| a | **Fix:** pickup barangay scope | `GET /staff/pickup?barangay=` / `barangay_id=` outside your scope is `403 OUT_OF_SCOPE` (it returned an empty list), matching `GET /staff/payments` and `/staff/payouts`. Unknown barangay stays `400`. |
| b | **Fix:** program window conflict code | `PUT /staff/programs/:key/window` with a stale `version` / `expected_version` returns `409 VERSION_CONFLICT` (was `409 STALE`), like every other versioned write. `details` carry `expected` and `actual`, plus `version` (the current one, as before). The request transition's own `STALE` is unchanged (not in scope). |
| c | `id_checked` deprecation | `id_checked` on `POST /staff/requests/:id/transition` and `POST /staff/payouts` is `deprecated: true` in the OpenAPI (it already was since 1.1.3), and its description now says it **will be removed in 1.2.0**. Send `id_type` + `last4`. Behaviour unchanged until then. The `method: "id_checked"` value in release responses is a label, not the input, and stays. |
| d | **Fix:** draft media for Balita posts and events | `post_media` files (post media and event images) are readable by residents only once the post or event is `Published`. Until then (and while unattached) only Balita staff (in scope) and the uploader can open them: `/files/:id`, `/files/:id/url` → `403 FILE_FORBIDDEN`, `/public-files/:id` → `404`. Same rule as app content pictures in 1.1.3. |
| e | Upload aspect ratios | `POST /files` checks the normalised (downscaled) image: `banner` 16:9, `poster` 3:4, `welcome_screen` 9:19.5, within ±`IMAGE_ASPECT_TOLERANCE` (default `0.03` = ±3%, relative to the expected ratio; env, 0–0.5). Otherwise `422 IMAGE_ASPECT_RATIO`, `details {purpose, expected: "16:9", expected_ratio, actual_ratio, width, height, tolerance}` (ratios rounded to 3 decimals). Other purposes have no ratio. **`welcome`** is accepted as an upload alias of `welcome_screen` (body field or `?purpose=`); the file is stored and returned as `welcome_screen`. **Banner files on welcome screens:** still accepted, but when app content attaches a file uploaded under another purpose (banner on a welcome screen, poster on a banner, …) it is checked against the target kind's ratio: `422 IMAGE_ASPECT_RATIO` with `details.field: "photo_file_id"`, `file_purpose`. In practice a 16:9 banner upload no longer attaches to a welcome screen; banner-purpose files already in the 9:19.5 shape still do. Pictures already attached are not re-checked. |
| f | Advisory audience count | New `GET /staff/advisories/audience-count?level=&barangays=` (`staffAdvisoryAudienceCount`; View on Sakuna › Advisories). `barangays`: comma-separated names or ids; empty = all barangays (LGU-wide staff only, else `403 OUT_OF_SCOPE`); unknown `400`. `level` defaults to `info`, any casing. Returns `AdvisoryAudienceCount {level, emergency, audience_barangays, audience, residents, inbox, push_recipients, devices, muted, template_paused}`: residents = non-blocked accounts in those barangays (same audience as publish); everyone gets the inbox notice; `push_recipients` leaves out residents who turned General advisories off, except `danger` (Emergency, the locked channel: pushed to all); a Paused `advisory.published` template holds non-emergency pushes (`push_recipients: 0`); `devices` = registered push devices of the push recipients. Reads are column projections on indexed keys (accounts by barangay, preferences and devices by user). |

## 1.1.3 (4 Oct 2026): portal A4 (patch, additive)

Patch on 1.1.2. `docs/openapi-v1.1.2.json` is kept as a fourth permanent baseline (1.0.0, 1.1.0, 1.1.1, 1.1.2), and `api-freeze.test.ts` checks the live API against all of them. `docs/openapi-v1.json` is now the 1.1.3 snapshot (296 operations, up from 287: nine new single-record GETs). New inputs are optional; new response fields are additive. One deprecation (`id_checked` at release) and one read-access **fix** (unpublished app content pictures).

| # | Change | Details |
|---|---|---|
| 1 | Optimistic concurrency | Optional `expected_version` (409 `VERSION_CONFLICT` on mismatch; **0 is checked**, no falsy skip) on: posts and events (PATCH body; publish, archive, DELETE query), advisories (PATCH body; publish, archive query), resident IDs (reissue and suspend body; reinstate query), banners, posters, welcome screens and app texts (PATCH body; publish, discard, hide, DELETE query), hotlines and evacuation centres (PATCH body; DELETE query). `StaffHotline` and `EvacuationCentre` now return `version` (the public `/evacuation-centres` list too). Shared fragments in `src/lib/http-schemas.ts`; the check is `assertVersion` from 1.1.2. |
| 2 | Single-record GETs | New: `GET /staff/posts/:id`, `/staff/events/:id`, `/staff/advisories/:id`, `/staff/hotlines/:id`, `/staff/evacuation-centres/:id`, `/staff/banners/:id`, `/staff/posters/:id`, `/staff/welcome-screens/:id`, `/staff/app-texts/:id` (app content by id or key). Same shape and access as the list: the page's sub, centres in barangay scope (403 `OUT_OF_SCOPE`), advisories addressed to all or one of my barangays. `GET /staff/resident-ids/:id` already existed. |
| 3 | Paging | The nine lists above plus `GET /staff/resident-ids` take `limit` + `cursor` and return `next_cursor` (opt-in, `optionalPageAfterId`: without either the whole list comes back as before, `next_cursor: null`). `counts` stay over the whole filtered list. A bad cursor is `400 INVALID_CURSOR`. |
| 4 | Severity casing | Canonical form is **lowercase**: incident `severity` (`low`/`medium`/`high`) and advisory `level` (`info`/`warning`/`danger`). Responses already used it everywhere, so they are unchanged. On input any casing and surrounding spaces are accepted (`"High"`, `" HIGH "`) on `POST /citizen/incidents`, `POST` and `PATCH /staff/advisories`; the OpenAPI enums stay lowercase. |
| 5 | Release ID check | `POST /staff/requests/:id/transition {to:"Released"}` and `POST /staff/payouts` take `id_type` (enum: `philsys`, `drivers_license`, `passport`, `umid`, `sss`, `gsis`, `prc`, `postal`, `voters`, `philhealth`, `tin`, `pagibig`, `senior`, `pwd`, `nbi`, `resident_id`) and `last4` (exactly 4 digits; spaces/dashes ignored). A full ID number in `last4`, `remarks` or `released_to` (5+ digits once digit groups are joined; dates ignored) is `400 FULL_ID_NOT_ALLOWED`. The release stores `id_check {id_type, last4}` only, and `StaffRequestDetail.release` adds `id_check {id_type, last4, label}`. **Deprecated:** `id_checked: true` + remarks (≥10 chars) is still accepted during a deprecation window, screened for full ID numbers, and stored with `id_check: null`. |
| 6 | Release needs pickup verification | No behaviour change. It was already enforced: Released needs the claim code, or an ID check (now structured). There is no path that releases with neither (`CLAIM_CODE_REQUIRED`). See the v1.1.3 report for the spec citations. |
| 7 | App content pictures | Existing since Sprint 23 and reused: `photo_file_id` on banners, posters and welcome screens (live and draft copies), upload through `POST /files` (sniffed type, per-purpose size), purposes `banner`/`poster`, and token-free `/public-files/:id` for live pictures. Added: purpose `welcome_screen` (images, 10 MB, staff; `banner` still accepted). `AppContentItem.photo {live, draft}`: each is `{file_id, url, expires_at}`. A live item's live picture is its public path (`expires_at: null`); a draft picture or a hidden item's picture is a short-lived signed URL. **Fix:** banner/poster/welcome pictures are readable by residents only once live (`/files/:id/url` 403 before); app-content staff and the uploader can always read them. |

## 1.1.2 (4 Oct 2026): portal A3 (patch, additive)

Patch on 1.1.1. `docs/openapi-v1.1.1.json` is kept as a third permanent baseline (next to 1.0.0 and 1.1.0), and `api-freeze.test.ts` checks the live API against all three. `docs/openapi-v1.json` is now the 1.1.2 snapshot (287 operations, up from 286). Mobile is not affected.

| # | Change | Details |
|---|---|---|
| 1 | Walk-in form access | `GET /staff/services/:key` also answers staff who lack the catalogue page but have the request queue page and **Process** on the item (scope rules unchanged; a Barangay role still cannot load an LGU-handled service). Those callers get `access: "walk_in"`, the live (published) form, `draft: null`, `draft_version: null`, `can_manage: false`. Catalogue staff get `access: "catalogue"`. Staff with no View on the item still get `404`. |
| 2 | **Fix:** no-op staff edits | Every staff `PATCH`/`PUT` whose body changes nothing returns `200` with the current record: no `version` bump, no audit row. Previously some (e.g. `PATCH /staff/households/:id/members/:memberId`) returned `500` from the audit invariant, and others wrote an empty audit row or bumped the version. One shared helper (`src/modules/audit/no-change.ts`). A stale `expected_version` still returns `409`. **Fix:** `PATCH /staff/directory/officials/:id` no longer resets omitted `photo_file_id`, `term`, `shown` and `sort` to defaults. |
| 3 | Resident flags | `GET /staff/residents` rows (`ResidentListItem`) add `info_requested` and `has_open_duplicate`. `GET /staff/residents/:id` adds `info_requested`, `info_request` (`VerificationInfoRequest`, same shape as the citizen one, or null), `has_open_duplicate`, `duplicate_status` (`open`/`settled`/null) and `duplicate_id`. |
| 4 | Appeal filter | `GET /staff/requests?appeal=open\|decided\|any\|none`. When `appeal` is given without `status`, all statuses are searched. |
| 5 | Catalogue `expected_version` | `StaffService` and catalogue list items add `version`. Optional `expected_version` on `PUT /staff/services/:key/draft` (body) and as a query parameter on `POST …/publish`, `…/pause`, `…/resume`, `…/archive`, `…/restore` and `DELETE /staff/services/:key`. Mismatch: `409 VERSION_CONFLICT`. |
| 6 | **Fix:** program window version 0 | `PUT` program window: `version` (or the new alias `expected_version`) `0` is now checked on the first save; it used to skip the check. Mismatch stays `409 STALE`. An unchanged window is a no-op. Swept for the same falsy-zero skip: none left. |
| 7 | Payments barangay | `GET /staff/payments` adds `barangay` / `barangay_id` (`403 OUT_OF_SCOPE` outside scope, `400` unknown). |
| 8 | Money lists | `GET /staff/payments` adds opt-in `limit` + `cursor` and `total`, `next_cursor`. `GET /staff/payouts` adds `barangay` / `barangay_id` (scope-checked), `q`, `limit` + `cursor`, `total`, `next_cursor`. `GET /staff/pickup` adds `limit` + `cursor` and `next_cursor`. Without `limit`/`cursor` the full list comes back as before. |
| 9 | Reconciliation notes | New `POST /staff/reconciliation/notes {date, provider_ref? \| payment_ref?, note}` (`noteReconciliationDiscrepancy`; Reconcile, LGU-wide). Errors: `409 NOT_RECONCILED`, `404` unknown discrepancy, `400` no ref. Each discrepancy in `GET /staff/reconciliation` gains `note {text, by, at} \| null`. Audited as `payment.reconcile_note`. |

## 1.1.1 (4 Oct 2026): M2 mobile fixes and portal A2 (patch, additive)

Patch on 1.1.0. `docs/openapi-v1.1.0.json` is kept as a second permanent baseline next to `openapi-v1.0.0.json`, and `api-freeze.test.ts` checks the live API against both. `docs/openapi-v1.json` is now the 1.1.1 snapshot (286 operations, up from 278). The only behaviour change that is not purely additive is the oversize-upload status code, a **fix** (below). The freeze tooling did not need a fix exception: `413` was added and `422` stays documented on `POST /files` for wrong types.

**Mobile (M2: Rhowel)**

| # | Change | Details |
|---|---|---|
| 1 | Profile PATCH casing | `PATCH /citizen/profile` is documented in snake_case (`personal.first_name`, `family_name`, `household.number_of_rooms`, `emergency_contact`, …; schema `ProfilePatchRequest`). The mobile camelCase keys are still accepted at every level (`personal.firstName`, `isPWD`, `familyName`, `emergencyContact`). **If both forms of one field are sent, snake_case wins** and the camelCase value is ignored, in any order. Body casing is now normalised at nested object levels for every route (only where the schema declares the snake key and not the camel one). The response shape is unchanged. |
| 2 | **Fix:** oversize upload → 413 | `POST /files`: a file over its purpose limit is `413 FILE_TOO_LARGE` with `details: {purpose, max_bytes}` (was `422`). This covers the purpose given in the query (stream limit), as a form field (checked after reading), and a multipart file over the server-wide limit (`details.purpose: null`, `max_bytes` = largest purpose limit). A type not allowed for the purpose stays `422 FILE_TYPE_NOT_ALLOWED`. |
| 3 | Sex values | One enum (`SEX_VALUES`): `Male`, `Female`, `Prefer not`. Register, profile PATCH, staff resident edit, family members and the options list all use it, so the profile now accepts `Prefer not`. |
| 4 | Own verification files | New `GET /citizen/verification/files` returns `{items:[{submission_id, attempt, status, kind: id_scan\|selfie, file_id, mime, size, url, path, expires_at}]}` for the signed-in resident only. `GET /files/:id` and `/files/:id/url` already worked for the owner; other residents still get `403 FILE_FORBIDDEN`, and staff scope rules are unchanged. |
| 5 | Emergency contact and version | Changing only the emergency contact now bumps the profile `version`. `GET` and `PATCH /citizen/profile` send `ETag: "v<version>"`. A stale `expected_version` returns `409 VERSION_CONFLICT`. An unchanged contact does not bump the version. |
| 6 | Sign-out body | `POST /auth/sign-out` `requestBody.required: false` in OpenAPI. No body, `{}`, or an empty body sent with `Content-Type: application/json` all return `200`. |
| 7 | Session sweep | Daily job `auth.sessions.sweep`. It drops a revocation row once no token of that session can still be presented (past its `expires_at` and `created_at + AUTH_TOKEN_TTL_S`). It drops refresh tokens that are expired, or spent/revoked more than 7 days ago (kept that long so a replay still answers `REFRESH_REUSED` / `REFRESH_REVOKED`). The last run is stored in system setting `auth_sessions_sweep`. Dev trigger: `POST /dev/jobs/auth-sessions-sweep` (with `/dev/clock` to move time). The auth port gains `pruneRefreshTokens(now, spentBefore)`. |

**Portal (A2: Gaston)**

| # | Change | Details |
|---|---|---|
| 8 | Duplicates list | `GET /staff/duplicates` adds optional `barangay` / `barangay_id` (`403 OUT_OF_SCOPE` outside your scope), `q` (pair ref, or either side's name or resident number), and `limit` + `cursor` with `next_cursor` in the reply (standard shape). Without `limit`/`cursor` the whole list comes back as before, and `total` is always the full filtered count. |
| 9 | Households list | `GET /staff/households` adds `cursor` and `next_cursor`. The first page and the default limit (50) are unchanged. |
| 10 | Staff household writes | New: `POST /staff/households {head, family_name?, household?}`, `PATCH /staff/households/:id {family_name?, household?, other_families?, expected_version?}`, `POST /staff/households/:id/members {…member fields, full_name?, linked_account_id?, expected_version?}`, `PATCH /staff/households/:id/members/:memberId {…, linked_account_id?: id\|null, expected_version?}`, `DELETE /staff/households/:id/members/:memberId?expected_version=`. Each returns the `StaffHousehold` page (now with `version`, and `version` on each member). They need **Edit** on Residents › Households and the household's barangay in scope. Citizen-side rules apply: relationship list, 30 members (`MEMBER_LIMIT`), same name + birthdate (`MEMBER_EXISTS`), no future birthdate. Linking adds `HEAD_CANNOT_BE_MEMBER`, `ALREADY_LINKED` (one household per resident) and `HEADS_HOUSEHOLD`. `HOUSEHOLD_EXISTS` applies on create. One audit row each (`household.create`, `household.update`, `household.member_add`, `household.member_update`, `household.member_remove`). Changes also go into the head's profile history (source `staff`). |
| 11 | Request more info | `POST /staff/verification/:id/decision {decision:"request_info", reason, message, checks?}`. **No new status label:** the submission closes as `Rejected` (account status `Rejected`) with `info_request {reason, message, requested_at, requested_by}`, and `rejection` carries the same text so older apps show it. The resident gets inbox kind `verification.info_requested` (new template, level actionRequired, `milagros://verification`). They answer with new `POST /citizen/verification/respond {message, id_scan_file_id?, selfie_file_id?}`, which opens a `Resubmitted` attempt with `response` and carries photos over, or with a normal resubmission. `GET /citizen/verification` adds `info_request` and `can_respond`; `VerificationSubmission` adds `info_request` and `response`. Audited as `verification.request_info`. |
| 12 | Latest verification | `GET /staff/residents/:id` adds `latest_verification_id` (null if none). |
| 13 | Save reply history | `PATCH /staff/residents/:id` returns `ResidentSaveResult`: the `ResidentRecord` plus `history`, the same list and shape as the detail endpoint, including this save's entries. |
| 14 | Demo residents | Eight synthetic residents (`MM-RES-2024-91xx`, `@example.com`, password `demo`) in **Tawad** and **Bacolod** (the MSWDO demo user `mswdo2` covers both; `tawad1` covers Tawad). In each barangay: a verified head of a household with a linked member, a pending resident, and a duplicate pair (verified + pending second sign-up). |

## 1.1.0 (4 Oct 2026): auth sessions and portal access (additive)

Additive only. `docs/openapi-v1.0.0.json` is kept as a permanent baseline: `api-freeze.test.ts` checks that the live API still has every 1.0.0 operation, operationId, status code and 2xx response field, and that no input became required. `docs/openapi-v1.json` is now the 1.1.0 snapshot (278 operations, up from 269).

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
