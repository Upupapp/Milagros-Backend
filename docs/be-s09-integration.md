# BE-S09 reporting contract — API 1.4.0 / schema S09-1

Authorized seven staff S09 views at frontend `9c678b8ab86556ca14ccc0314bdb141f4936348e`. This backend reuses authentication, canonical office/role/barangay/disaster-event references, audit, store/storage and the existing CSV encoder. Existing dashboard/queued exports remain current-data features; they are not silently relabelled as historical disaster reports. New report routes below use `/api/v1` prefix and Bearer auth. No citizen report administration, ungated S03–S07 service, official report approval or deployment is introduced.

## Routes, access and object scope

All routes require Sakuna sub `reports-and-executive` and item `Reports & executive` / View. New actions are exact strings: `Generate reports`, `Export reports`, `Edit improvements`, `Close improvements`. Historical role/sample defaults receive no new grants. An explicit report office ACL is also required for non-SA staff. Full requested/frozen office and barangay scope must remain authorized on every read, compare, working-plan/history access, source resolution and export. View-as uses the viewed person's scope/actions while recording the real actor separately. No signed/bearerless export URLs exist.

| Route | Action beyond View | Contract |
| --- | --- | --- |
| GET /staff/disaster-report-context | — | Canonical allowed offices/barangays, minimal role refs, recent100 events; role refs bounded500 |
| GET /staff/report-office-access | Access / Permissions View | Current rows with `version` and `updated_at`, plus the office catalogue; paged |
| PUT /staff/report-office-access/:personId | Access / Permissions Grant AND Revoke | `{expected_version,office_ids}`; initial version0; no self, Super Admin or view-as writes (403) |
| POST /staff/disaster-reports | Generate reports | Immutable snapshot; 201; UUID-idempotent |
| GET /staff/disaster-reports | — | Exact full scope/event library, cursor pagination |
| GET /staff/disaster-reports/:id | — | Frozen DTO after current authorization |
| GET /staff/disaster-reports/:id/export?format=json\|csv | Export reports | Deterministic authenticated attachment bytes; audited, no-store/nosniff |
| GET /staff/disaster-reports/:id/compare/:otherId | — | Both report scopes rechecked; unavailable differences are null |
| GET /staff/disaster-reports/:id/provenance/:ref | — | Resolve opaque source ref to currently authorized S08 assessment/history route |
| POST /staff/report-improvements | Edit improvements | Create evidenced accountable working finding, 201 |
| GET/PATCH /staff/report-improvements/:id | View / Edit improvements | Current conflict-recovery DTO or versioned full plan replacement |
| POST /staff/report-improvements/:id/close | Close improvements | Separate explicit completion |
| GET /staff/disaster-reports/:id/improvements | — | Current working plans; distinct from frozen minimal manifests |
| GET /staff/report-improvements/:id/history | — | Immutable private working history under report scope |

When a frozen report contains S08 source provenance, its current reader/exporter must additionally retain dedicated Damage & needs View/sub access and S08 office ACL for the report's offices. Revoking these source grants blocks access even if report permission remains. A generator without current source access gets an explicit Unknown/unavailable projection and no source records; a permission denial is never treated as a real zero. Super Admin retains existing universal access semantics. Canonical source IDs are resolved only through the guarded provenance endpoint; exports contain opaque refs, not family/person/contact/medical/media identity fields.

Library query: `event_id=<uuid>&office_ids=<comma-separated-uuids>&barangay_ids=<comma-separated-uuids>&limit=25&cursor=...`. Exact sorted full scope is hashed/indexed before pagination. Other scopes are not merged into the page. Default25/max50; working lists/history share this pagination. Events are the existing S08 canonical registry, not calendar posts. Existing `/staff/damage-events` provides its dedicated paginated source registry when that source access is granted. No S09 event creation or new disaster workflow is invented.

## Generation DTO, dates and cutoff modes

```ts
{
  client_uuid: string,
  kind: 'executive'|'situation'|'vulnerability'|'evacuation'|'damage'|'afteraction',
  event_id: string, office_ids: string[], barangay_ids: string[],
  from: string, through: string,
  cutoff: string | null
}
```

ISO timestamps require UTC/explicit offset and are normalized to UTC. Intervals are inclusive. Validate `from ≤ through ≤ effective cutoff ≤ server now`, max366 days, nonempty unique scope IDs (max27 each). Period end must not precede canonical event start on the Philippine day. A requested historical cutoff before event registration returns409 `EVENT_NOT_KNOWN_AT_CUTOFF`; it is not populated with today's event metadata as if it had been known then. Presentation timezone is explicit `Asia/Manila` in each manifest; client datetime-local must be converted intentionally, not suffixed with Z.

**cutoff:null is explicit current knowledge**, captured by the server inside one store transaction (`current_atomic`). Current S08 assessment content is eligible for Validated classification only if the existing S08 bundle confirms current revision validation, canonical membership fingerprint and available original bytes. Unvalidated or changed/unavailable sources remain separately Preliminary with reasons; counts are not asserted operationally ready.

**An explicit cutoff is historical known-at mode**. S08 immutable assessment snapshots recorded at/before cutoff are considered. Highest known source version is selected before observed-period filtering; late corrections are excluded even if their observation predates the cutoff. A correction whose observation moves beyond the period removes that observation rather than falling back to an older in-period revision. Same-version inconsistent source snapshots are ambiguous and withheld. Snapshot observations carry in from before from if observed at/before through; they are not Flow counts. Complete historical canonical membership and byte-currentness cannot be reconstructed from the current S08 registry alone: historical reported values therefore remain **Preliminary** with `historical currentness unavailable`, even when recorded_status was validated. They never masquerade as current validated totals.

No current S01/S02 values are backdated or assigned to an event they never canonically referenced. Their event-linked historical aggregate/identity dependency is explicit Unknown. Situation/evacuation/relief operational sources from unaccepted S03–S07 remain Unknown/unavailable, not seeded as zero and not implemented by this request. Flow counts, cross-time canonical population deduplication, resource/needs-unit totals and combined economic loss are explicit unsupported dependencies. These boundaries are intentional and must remain visible in all seven integrated views.

## Frozen DTO, units, privacy and exports

Response `{id,version,created_at,updated_at,manifest,manifest_sha256}`. No update/delete route exists for report snapshots. The manifest contains schema/kind/normalized params, effective cutoff/mode/generated time, canonical event label, scope key, timezone/interval/unit policy, aggregate metrics, safe source provenance, dependency reasons and minimal improvement manifests. `manifest_sha256` is SHA-256 of JSON.stringify on the parsed allowlisted manifest. Source provenance includes opaque ref, S08 revision/content revision, observed versus recorded time, recorded status, content digest and office/barangay. It omits raw assessment/person/family/media IDs from exported source links. Canonical assessment/history resolution is a separate current-authorized endpoint.

Metrics have domain/metric/label/kind/unit/validation/value/known/unknown/coverage/qualification. Values are decimal **strings or null**; known zero is `"0"`, money has two decimals. S08 reported family/person/house damage counts and category PHP estimates remain separate, partitioned by Validated/Preliminary/Unknown. All-unknown stays null. Missing barangay coverage is an Unknown group, not zero. Reported sums may overlap and are never labelled deduplicated population. Housing/infrastructure/agriculture/livelihood estimates are separate; no combined economic-loss total is constructed. No incompatible units/statuses are added together. The current implementation exposes no verified resource stock, delivery, safe routes or risk algorithm.

JSON bytes equal the GET DTO, including its exact frozen parameters, values and hash. CSV is a sectioned export: metadata key/value records, metric table, provenance table, minimal improvement table, unavailable-dependency table and timezone/interval records. Column headers identify each section; preserve those records on import. Every displayed frozen value/provenance record reconciles to the same manifest/cutoff. CSV representation escapes spreadsheet formula prefixes, including whitespace/control prefixes, then uses the existing CSV quoting/BOM encoder; it does not change frozen JSON values. Both formats are rebuilt deterministically from the immutable parsed allowlist, not current source rows. Source changes never rewrite existing report bytes. Unexpected source/private/working fields are stripped during generation and again during export projection. Exporting rechecks current authority and audits report hash/format/byte count; a past generation grant is insufficient.

Comparisons require same template/event/exact scope, equal interval duration and same cutoff mode. Per-metric deltas additionally require matching units, kind, validation, qualification, full identical barangay coverage, no unknowns and known values. Otherwise delta is null. PHP/count arithmetic uses integer BigInt, including negative differences. A comparison is a compatible observation difference, never a causal performance claim or approval.

## Accountable after-action plans

Create `{client_uuid,report_id,barangay_id,office_id,plan}`. Office/barangay must be in the authorized report. Plan:

```ts
{ finding, observed_at, evidence, owner_role_id, due:'YYYY-MM-DD', success_measure }
```

Finding/evidence/measure are required bounded text; owner role and office must be canonical registered references, and the role's registered office must exactly match the selected canonical office name. Ambiguous/custom mismatches are rejected rather than guessed. This records an accountable office/role, not a claim that a particular employee has accepted assignment. Observation is nonfuture and on/after the event start; due day cannot precede observation's Philippine day. Due can be future. No completion is inferred by save or due date.

PATCH `{client_uuid,expected_version,plan}` replaces the full plan. Material edits clear completion evidence/time and reopen to in_progress, even if values later revert. No-op saves preserve version/history/audit. Close requires a separate `{client_uuid,expected_version,evidence,attested:true}`, current Close improvements authority and valid recorded dependencies. Working internal stages are open/in_progress/completed, independent of request/mobile status catalogs and independent of QA acceptance.

Immutable history records signed-in/acting person, server recording time, action and full private plan snapshot. Conflict recovery GET returns current working input; preserve local input until explicit comparison/resolution. Report manifests freeze only latest improvement revisions known by cutoff, then apply observed-period filtering; moved-out observations never fall back to old in-period plans. Exports include only ID/version/stage/barangay/office/due and presence flags. Raw finding/evidence/completion/owner-role/success-measure text never enters reports/exports. Working plans/history are separately permission-scoped staff data.

## Retry, limits, persistence and migration

Errors use `{error:{code,message,details?}}`. New command UUIDs with stale expected_version return409 VERSION_CONFLICT with expected/actual. Same actor/UUID/body/target/acting-person replay returns the original result without duplicate snapshot/audit/history; changed payload/target returns IDEMPOTENCY_CONFLICT. Read-current permissions are checked before replay. A replayed old result is not a new working version; reload before another edit. Full snapshot generation with the same UUID resolves the saved report, including original cutoff/hash, instead of silently generating newer data.

Bounded local contracts: scope max27 offices/barangays, report interval366 days, current canonical S08 assessments max27, past history max100 known revisions per assessment, improvement history max1000 scoped known revisions, frozen manifest max1MiB, library limit50. Exceeding historical source limits produces explicit unavailable provenance rather than selecting from a truncated plausible history. Exceeding improvement/manifest limits returns409 and requires narrower scope. Reference context caps roles500/events100. This is a municipal local-adapter contract; broader production volumes require a separately tested job/database design.

Five additive collections: disaster_report_snapshots (unique actor/UUID, event+scope index), report_office_access (unique person), report_improvements (report/event/barangay/office indexes), report_improvement_history (improvement/event/report/office/barangay indexes plus recorded time), report_improvement_commands (unique actor/UUID). Adds read indexes to S08 history.recorded_at and assessment.barangay_id in this checkout only. No existing data reset or field rewrite is necessary. No historical backfill is fabricated; no new grant is automatically assigned. Local file adapter restart persistence is tested, retaining its existing single-process logical transaction and multi-file crash-atomicity limits. No production migration/deployment is authorized.

Synthetic setup: dedicated checkout/data/uploads only, `node --import tsx scripts/seed-s09-integration.ts` with DATA_ADAPTER=file, DATA_DIR=`<original-s09-checkout>/data/integration-support`, STORAGE=local, UPLOADS_DIR=`<original-s09-checkout>/uploads/integration-support`, development/mock auth. It refuses other checkouts/data paths/production, never resets existing snapshots and uses explicitly synthetic test builders to add independent S08/report/plan fixtures. Stop only that isolated S09 server before seeding (file lock). Never point it at3001/3002/3008 or their data. Evidence packet provides exact fixture IDs/runtime/revision and test outcomes.

Validation: npm run check; focused npm test -- executive.test audit-coverage.test; node --import tsx scripts/bench-s09.ts. Benchmark uses1000 saved synthetic snapshots, one office/barangay/source and ten API samples for generation/library/JSON/CSV. It is a local reference measurement, not a production capacity guarantee. Final readiness must identify the exact pinned clean revision and preserve separate web/UI/QA gates.
