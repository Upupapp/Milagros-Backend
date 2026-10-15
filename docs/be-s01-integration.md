# BE-S01 integration contract (API 1.1.9)

Scope: household vulnerability, member practical support, citizen preferences, staff proposal/verification and invalidation. This is local-adapter integration work following web c343d7f and mobile abd2829 screen acceptance; integrated QA remains pending.

## Routes and identities

All paths below follow `/api/v1`. JSON schemas and exact replies are in `docs/openapi-v1.json`; TypeScript/Zod source is `src/modules/residents/vulnerability-schemas.ts`.

| Method/path | Purpose |
| --- | --- |
| GET /citizen/household/vulnerability | Own family bundle, lazily initialized with Unknown assessments |
| PATCH /citizen/household/vulnerability | Member support and unconfirmed preferences only |
| GET /staff/families/:id/vulnerability | Scoped family bundle |
| PATCH /staff/families/:id/vulnerability | Scoped member needs, preferences, staff proposal, needs validation and supported checks |
| GET /staff/families/:id/vulnerability/history | Append-only history, limit 1–100/default 50, cursor |
| GET /staff/household-vulnerabilities | Scoped household registry, family summaries, aggregate assistance, limit 1–100/default 50, cursor |

Bundle fields: `state`, `assisted`, `contact`, `location`, `member_ids`, `identity`. Identity is `{family_name,head_individual_id,members:[{individual_id,display_name}]}` and includes the head plus own-family members. Dedicated staff readers do not need generic Households access to resolve these names. Registry family summaries also include `family_name` and `head_display_name`. `state` has its own `id/version`, `owner_account_id`, `family_id`, `household_id`, `members`, `preferences`, `plan`, `validation`, `checks`, `dependency_revision` and UTC timestamps. Registry family summaries include `family_id`, `assisted`, `validation_state`, `version`. Use this dedicated minimal identity projection for staff display; do not require or grant generic Households access. Do not adopt screen fixture IDs.

- Owner is the stored resident account for the authenticated user, never a client-selected account ID.
- Family and household IDs are the existing `families`/`households` IDs. Real families may share a household. Name-only `other_families` acknowledgments are not fabricated real family/member identities and are excluded from this registry's assessment aggregation.
- `member_ids` includes the head's `individuals.id`, plus existing `family_members.id` values (the same IDs returned as mobile `individualId`). Requests cannot introduce unknown/foreign/duplicate member IDs. Members submitted in a PATCH are upserts by ID; omitted members retain their assessments. Use explicit Unknown values to clear an assessment.
- Emergency contact is the existing account-owned `emergency_contacts` row, projected as `{id,version,name,relationship,number}` or null. This maps to mobile emergencyContactName/Relationship/Number. Edit through existing profile/contact APIs; no CONTACT-EX identity or contact import is added.
- Missing legacy boolean flags are not interpreted as assessed No. S01 assessments start Unknown. S01 flags are assessed tri-state values, independent of legacy profile convenience booleans; relevant later legacy demographic changes invalidate validation and reset affected S01 flags to Unknown.

## Requests

Every new PATCH requires the latest `state.version` as `expected_version`. Member entries have this shape (replace the ID with a returned `member_ids` value):

```json
{
  "expected_version": 1,
  "members": [{
    "individual_id": "<returned-member-id>",
    "medical": {"status":"unknown","help":""},
    "mobility": {"status":"required","help":"Help board accessible transport"},
    "assisted": {"status":"required","help":"Two-person transfer assistance"},
    "senior":"unknown", "pwd":"unknown", "infant":"no"
  }],
  "preferences": {"pickup":"Proposed pickup location","transport":"Accessible vehicle requested","support":"Ramp assistance","centre":"Preferred receiving centre"}
}
```

Practical support values: `unknown / none / required` (UI Not sure / No / Yes). Required medical, mobility or assisted needs require trimmed nonblank actionable `help`; do not submit diagnoses or scans. Demographic flags: `unknown / yes / no`. Family assisted aggregation: any Required → Required; otherwise any Unknown or missing member assessment → Unknown; otherwise all None → None. Senior/PWD/infant alone do not imply assistance. Household aggregation uses the same precedence across authorized real families. The citizen bundle includes only that citizen's family.

Staff can additionally PATCH `plan` (same fields as preferences plus `team`), `validation:{state,source}`, or `confirm:[...]` with nonblank `source`. All text fields are bounded by the schemas. Example after saving dependencies and reloading the latest version:

```json
{"expected_version":4,"confirm":["location","pickup"],"source":"Recorded location observation","validation":{"state":"confirmed","source":"Current practical-needs interview"}}
```

Validation keys map to UI `needs_validation` → Needs validation, `confirmed` → Confirmed, `needs_correction` → Needs correction. These are S01 assessment keys, not new global resident/application status labels. Confirmation needs current verified location and no Unknown practical medical/mobility/assisted needs; Unknown demographic flags do not block it. Location requires registered barangay and nonblank address, not GPS. Pickup also needs current location verification and nonblank staff pickup text.

**Supported readiness boundary:** `location` and `pickup` can be explicitly confirmed. `resources`, `centre`, `handoff` always return `409 READINESS_DEPENDENCY_UNAVAILABLE` in this S01 implementation. Resource availability, centre capacity/accessibility and coordinated handoff cannot be verified without later operational records. Plan/preference text persists as proposals. No reservations, SMS, push delivery or operational acceptance are implied. Citizen preferences never write staff plan/checks/validation.

## Integrity, authorization and errors

Bearer session and existing resident sessions and dedicated Household vulnerability staff permissions apply; staff family and current owner barangays are checked. Staff reads require Residents / Household vulnerability View plus the household-vulnerability sub-function. Changes additionally require Household vulnerability Edit; any validation state or readiness-confirmation write additionally requires Household vulnerability Verify. Generic Households View/Edit/Verify never substitutes for this item. Real Super Admin authority remains; view-as uses the viewed person. No existing role or ordinary broad viewer automatically receives the new grant. Assign it explicitly using the existing staff grant API; /staff/me returns the grant and sidebar capability. Other-family IDs cannot be substituted. Staff sensitive reads/history are audited; staff changes have one existing audit row per action plus separate append-only S01 history. History records before/after versions, request/actor, timestamps and invalidation reasons; no history mutation endpoint exists.

All errors use `{error:{code,message,details}}`. Validation failures are 400; missing/invalid/expired authentication follows existing 401 session rules; denied role/scope is 403; unknown family is 404. Conflicts use 409 `VERSION_CONFLICT`, with expected/actual versions in details. Mandatory compare-and-save serializes concurrent changes. A repeated successful PATCH with the old version returns 409 and causes no duplicate write/history; reload and compare desired values before deciding whether to retry. Repeating unchanged values with a current version is a no-op. No new `client_uuid` create endpoint or idempotency-token store is needed: the family state is uniquely keyed by family ID and lazily initialized transactionally.

Additional errors: 400 `INVALID_FAMILY_MEMBER`, `SOURCE_REQUIRED`; 409 `LOCATION_REQUIRED`, `UNRESOLVED_NEEDS`, `REVERIFY_REQUIRED`, `READINESS_DEPENDENCY_UNAVAILABLE`. Unknown citizen fields, including plan/confirmation/validation/owner IDs, are rejected instead of silently granting staff powers. Existing auth rotation, rate limits and error guidance remain applicable.

Dependency edits are observed atomically at the shared data-port boundary, including legacy citizen/staff profile, household, member and contact writes that omit an S01 payload/version:

| Changed dependency | Cleared checks |
| --- | --- |
| Effective location / family location relation | location, pickup, resources, centre, handoff; needs validation reset |
| Pickup | pickup, resources, handoff |
| Centre proposal | centre, handoff |
| Team / transport | resources, handoff |
| Plan or preference support | resources, centre, handoff |
| Member needs/flags/assisted or roster/link | resources, centre, handoff; needs validation reset |
| Contact identity/value | handoff |

Both citizen preferences and staff proposal edits invalidate applicable checks. Useful text is preserved. Reverting a dependency never restores checks. Unchanged effective values preserve checks. Checks retain source/actor/time and dependency revision; unaffected checks can remain valid across unrelated revisions. Dependency changes and confirmation must be separate actions: save/reload, then explicitly reverify. The data change and history commit in the same local unit of work. Direct manipulation of JSON files or bypassing the configured data port is unsupported.

## Local setup and persistence

Use the specified backend commit in the readiness report, in its own checkout. `npm ci` installs locked dependencies; `npm run check` is the required gate. Manifest requires Node >=20.19; tested runtime is recorded in the report. Run `npm run dev` for loopback port 3000 and `/docs`. Portal proxy `/api` → `127.0.0.1:3000` is compatible. Follow the existing README for synthetic demo actor setup; do not copy tokens or secrets into integration packets. For a deliberate local phone test, existing `dev:lan` is available; it is not a hosted/staging deployment.

Additive persistence only: `family_vulnerability.json` and `family_vulnerability_history.json` are created lazily in configured local DATA_DIR. No SQL migration, backfill, reset, separate medical dataset or preview-data migration. Existing rows remain unchanged except normal authorized edits. Start S01 assessments Unknown. Stop the server before manipulating its data directory; use a separate DATA_DIR per process. Tests use memory plus fresh synthetic temporary file stores and close/reopen them. File adapter is single-process local development storage, not production durability or a shared database. Existing auth/storage/notify/payment providers remain mock/local; production auth, Postgres and staging are unimplemented prerequisites outside this scope.

## Integration and acceptance

Web must add member-assisted capture and use derived assistance, mapping canonical IDs/contact fields. Mobile must map tri-state values and distinguish server state from isolated preview storage. Both must show actual conflict/unavailable responses and unconfirmed proposals. Visible changes return to UI/UX; each frontend owner verifies real two-client persistence/synchronization then submits exact integrated revisions to Milagros QA. Backend tests do not constitute final frontend/mobile integration acceptance.
