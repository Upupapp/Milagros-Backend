# BE-S08 damage and needs integration — API 1.3.0

Scope: accepted S08 web screens at `9c62c0bc9ffc3668183e32624549b8aa3826e2fc`. Backend readiness is separate from integrated QA acceptance. This does not implement S07 resource allocation, S03 command response, a citizen staff UI or a production deployment.

The authoritative typed DTOs are `src/modules/damage/schemas.ts` and the generated `docs/openapi-v1.json`. All paths below have `/api/v1` prefix and use Bearer authentication, including evidence bytes. Errors use `{error:{code,message,details?}}`.

## Access and canonical references

Every assessment route needs Sakuna sub `damage-and-needs` plus item `Damage & needs` / `View`. Historical broad/default roles receive no new grants. Additional actions are exact strings:

| Operation | Additional action | Restrictions |
| --- | --- | --- |
| GET context/events/families/owner/assessment/list/history/evidence | View | Current office + barangay scope on assessment, identity and bytes |
| POST assessment, PATCH assessment, POST /files?purpose=damage_evidence | Edit assessment | Assigned office; drafts/corrections only for content changes |
| POST assessment/:id/submit | Submit assessment | Assigned office + barangay |
| POST assessment/:id/validate or /correction | Validate assessment | Municipal (`lgu`) scope + assigned office |
| POST damage-events, GET event/:id/consolidation | Consolidate assessments | Municipal scope; consolidation filters offices before aggregation |
| PUT damage-office-access/:personId | Access / Permissions Grant AND Revoke | Explicit expected_version, canonical staff/office IDs |

Super Admin is universal under the existing access engine. View-as applies the viewed person's dedicated actions, office and barangay scope while auditing the signed-in actor and acting person separately. Citizens cannot access any S08 route or file metadata/bytes, including another household's data. This module does not change public/citizen projections.

`GET /staff/damage-context` returns canonical allowed offices, barangays and acting person ID. `GET /staff/damage-barangays/:id/families?office_id=...&limit=50&cursor=...` returns minimal scoped family/head/member references; linked identities share `canonical_key`. `GET /staff/damage-owners/:personId?office_id=...&barangay_id=...` resolves a canonical eligible accountable owner. `GET /staff/damage-owners?office_id=...&barangay_id=...` lists every eligible owner by name, for a picker. It deliberately uses a registered person ID, rather than treating arbitrary text as a staff identity. Context's own person can be resolved this way. Office ACLs are explicit per person, independent of role action grants; both are needed. `PUT /staff/damage-office-access/viewer` body `{expected_version:0,office_ids:[canonicalOfficeId]}` initializes one; later use its returned version. Removal takes effect on the next request, including evidence bytes.

`GET/POST /staff/damage-events` manages a minimal immutable disaster event registry, distinct from public calendar events. POST body `{client_uuid,name,started_on:'YYYY-MM-DD',source}`. A normalized name + Philippine start day is unique; a duplicate returns 409 rather than silently creating a second event. Select the exact returned UUID. Events are not dispatch/hazard records. No prototype identifiers are imported as canonical data.

## Assessment lifecycle

`GET /staff/damage-assessments?event_id=...&limit=50&cursor=...` returns scoped current rows. `POST /staff/damage-assessments` creates one draft per canonical event/barangay globally:

```ts
{ client_uuid, event_id, barangay_id, office_id, data? }
```

Omitted data initializes explicit unknown counts, four unknown category estimates and empty references. The office/event/barangay identity is immutable; there is no staff delete or reassignment route. Conflicting creates return 409 `ASSESSMENT_ALREADY_EXISTS`; outside-office existing records never open through that error.

`GET /staff/damage-assessments/:id` returns `{assessment,evidence,evidence_digest,validation_current,currentness_reasons,resource_handoff}`. `PATCH` replaces the complete `data` object and requires `{client_uuid,expected_version,data}`. Missing fields are errors, rather than silently clearing unsent values. Save does not submit. No-op saves retain version/content revision and create no audit/history event.

The four category entries are exactly `housing`, `infrastructure`, `agriculture`, `livelihood`, once each. Fields are `estimate_php` (decimal string or null), `description`, `source`. Known amounts need description/source. Other content fields:

```ts
{
  observed_at: string | null, source: string, method: string,
  families: number | null, people: number | null,
  family_ids: string[], person_ids: string[], complete_coverage: boolean,
  houses_total: number | null, houses_partial: number | null,
  categories: CategoryEstimate[],
  needs: {description, quantity: string | null, unit,
          owner_person_id, proposed_resource_ref: string | null}[],
  evidence_ids: string[]
}
```

`houses_total` means totally destroyed houses; `houses_partial` means partially damaged houses. They are distinct categories, not an all-houses total and subset. Counts are nonnegative integers, max 10 million. Null means unknown; zero means observed zero. Money/quantity transport is an unsigned decimal string with up to 12 whole digits and 2 fractional digits (no float/exponent/commas). Money aggregates use integer centavos (`BigInt`), returned with two places. Units: families/persons/kg/litres/units/packs. Needs remain individual source entries, never added across incompatible units or descriptions. Owner is a registered staff identity accountable within the selected office and barangay; proposed resource text never asserts actual S07 existence, stock, allocation or delivery. All resource handoffs remain `{state:'pending',verified:false}`.

Dates: `observed_at` accepts an explicit UTC/offset ISO timestamp, stored as UTC. It must not exceed the server clock and its Philippine day must be on/after event.started_on. The client must convert datetime-local explicitly using the intended Philippine timezone; do not append Z to a Philippine local value. A future event start is rejected.

Canonical family/household barangay membership is checked. Person references must be heads/members of selected families. Duplicate IDs and repeated canonical people (including linked account/head aliases) are rejected. Reported counts cannot be less than identified coverage. `complete_coverage:true` requires exact identified family/person counts and the entire selected family roster. A source membership fingerprint binds submission and validation; later membership changes cause `identity_source_changed`, block validation and exclude consolidation until explicit correction/resubmission. Contact-only changes do not alter membership.

Commands POST `/:id/submit`, `/:id/validate`, `/:id/correction`:

```ts
{ client_uuid, expected_version, source,
  reason?, evidence_attested?, evidence_digest? }
```

Draft/correction → submit requires observation/source/method and at least one available original evidence object. Submitted → validate requires current content, unchanged canonical coverage and explicit evidence attestation with the current digest returned by GET. Submitted/validated → correction requires municipal validation authority and an actionable reason; it remains available when bytes are missing. Correction increments content revision and clears validation. Material saves also increment content revision; reverting values never restores validation. A new submit and explicit validation are required. There is no auto-validation by save, tests, silence or previous review.

All creates/material commands produce immutable history snapshots with signed-in actor, acting person, server occurred/recorded UTC times and source. `GET /:id/history` is paginated. Submission/validation bind exact content_revision, independent of transport version. The historical `status:'validated'` is not by itself proof of currentness: use `validation_current` and reasons, especially after canonical source drift or byte loss.

UUID retries: create UUIDs cannot be reused for another assessment; same create payload resolves its current canonical row. Commands are keyed by signed-in actor + UUID and hash action/target/body/acting person. An identical replay returns the original command result version, with fresh access/currentness/byte checks and no duplicate audit/history; reload GET before editing further. Different payload/target/action with that UUID returns `IDEMPOTENCY_CONFLICT`. Idempotency is checked before optimistic version so a successful lost response can be recovered. A new UUID with unseen/stale expected_version returns `VERSION_CONFLICT` with actual/expected. Preserve client input and reload/resolve explicitly; never silently retry against a new version.

## Original media and retention

POST multipart `/files?purpose=damage_evidence`, file part only (or purpose field before file). Staff Edit assessment + an allowed office are required. Magic bytes and decodability are checked; JPEG/PNG/WebP/PDF only, 10 MiB per object. Empty, corrupt, encrypted PDF, unsupported and oversized uploads fail. Images are fully decoded for validation but ORIGINAL bytes, dimensions and SHA-256 are retained; evidence may retain EXIF/device metadata and remains staff-scoped. Other upload purposes keep their existing normalization behavior. Malware scanning is `skipped` by the current local adapter; no malware-clean claim is made.

Use returned file ID in the full data payload. First attachment requires the signed-in uploader; it cannot attach to another assessment later. Existing attached evidence can be reused in that assessment. Every ever-attached reference is retained across replacements and immutable history. No attached deletion API exists. Unattached uploads retain existing orphan cleanup TTL. Attached objects have no automatic expiry; there is no new destructive retention job.

`GET /staff/damage-assessments/:id/evidence/:fileId/raw` rechecks current office/action/barangay scope for each request and returns original bytes with attachment filename and no-store/nosniff headers. Fetch using Bearer, inspect/download the returned Blob, revoke client object URLs afterward. Historical file IDs use this same route. Generic signed URL issuance and bearerless raw access reject this purpose, preventing stale signed links after revocation. Metadata availability includes actual storage existence/size/hash; metadata alone never permits submission or validation. Deleted/missing/corrupt bytes return honest 404; correction stays possible. Never fabricate bytes or backfill hashes as review evidence.

Metadata/history/commands/audit are committed in the existing unit of work. The object store and data files are not a distributed/crash-atomic database: upload writes the object inside the row transaction, but a later metadata commit failure can leave an orphan, handled by existing cleanup. The local file adapter provides its existing single-process logical rollback and restart durability, not multi-host transactions or guaranteed crash-atomic commits across multiple JSON files. A production database/object migration needs its own plan and authorization.

## Consolidation and migration

`GET /staff/damage-events/:id/consolidation` uses one coherent store transaction, scoped offices and the exact canonical event. Only current validated content with unchanged membership and available original evidence enters sources. Draft/submitted/correction/stale/unavailable records are counted in scoped excluded_count and do not contribute. Current sources carry ID/version/content_revision and server cutoff. This is a current snapshot, not a historical arbitrary-as-of report.

Reported count known_sum includes known reported values and has unknown_record_count. When all values are unknown (including no included rows), known_sum is null. These reported sums can overlap; unique_identified_families/people are canonical unions/lower bounds. `deduplicated_totals_complete` only becomes true for nonempty wholly complete identified coverage. Use canonical unions for deduplicated totals, not reported sums. Housing/infrastructure/agriculture/livelihood estimates are reported separately; `economic_loss_total:null` is intentional because categories may overlap. Resource needs preserve each source and unit without fabricated deduplication of distinct needs.

Five additive local collections: damage_events (unique client_uuid/key), damage_assessments (unique event/barangay and client_uuid; event/barangay/office indexes), damage_office_access (unique person_id), damage_commands (unique actor/UUID), damage_history (assessment index). Existing data needs no rewrite or reset. No new historical grants are inherited, no legacy data is imported as validated assessments. New collections start empty. Production migrations and deployment remain unapproved.

Validation: `npm run check`; focused `npm test -- damage.test audit-coverage.test`. The latter covers dedicated access, all new staff-write audits/no-ops, transition/idempotency/conflict rules, media bytes and revocation, null/zero/PHP limits, scope, canonical membership drift, originals for all formats and a fresh-process file-adapter restart. Evidence report records exact outcomes and pinned revision separately.
