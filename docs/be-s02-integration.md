# BE-S02 integration contract — API 1.2.0

Approved inputs: web a0de62c, mobile 038435b and single BE-S02-consolidated packet. This adds local-adapter backend behavior; frontend/native integration, renewed UI approval and final QA remain separate. S01 permission/identity corrections at 23f77d6 are retained. No preview fixtures are imported.

## Canonical identity, scope and authorization

Use stable barangay UUIDs from existing GET /api/v1/barangays; do not use BRGY-EX/ACTION-EX/device keys. Assessment id is deterministic per barangay; the five action IDs are returned by the server and must be echoed unchanged. Head/family/household/account relations are existing records. Citizen account/location is resolved from the authenticated principal and stored records; citizen APIs accept no target account/family/barangay ID.

Staff requires **Sakuna / barangay-preparedness sub-function + Barangay preparedness View**. Every staff PATCH also requires that exact item's Edit. Validation changes and publication additionally require its Publish. Generic Incident reports/Sakuna Respond, Households or S01 vulnerability grants do not qualify. Existing barangay scopes apply before list filtering/aggregation/pagination and to individual reads/writes. Office-role restrictions are represented by explicitly assigned action/scope grants; no new unrestricted office-wide role is fabricated. Real Super Admin retains its established authority; existing view-as/revocation rules apply.

Feature catalog registration adds this sub-function and Edit action without automatically upgrading historical broad sample/default-role grants. Use the existing authorized staff grant API, preserving unrelated grants when replacing a tree. Example atoms:

```json
{"scope":["Tawad"],"tabs":{"sakuna":{"subs":["barangay-preparedness"],"items":{"Barangay preparedness":["View","Edit","Publish"]}}}}
```

The existing grant API supports expected_version. /staff/me returns the actual Person grant/sidebar. Citizens can only read their own checklist/public risk and explicitly save their own self-checks; never staff evidence or municipal planning checks.

## Routes

All paths follow /api/v1. Exact schemas: docs/openapi-v1.json and src/modules/preparedness/schemas.ts.

| Method/path | Purpose |
| --- | --- |
| GET /staff/barangays/:id/preparedness | Canonical barangay assessment and five independent planning checks |
| PATCH /staff/barangays/:id/preparedness | Versioned partial fields/actions and explicit validation |
| PATCH /staff/barangays/:id/preparedness/publication | Explicit publication or withdrawal |
| GET /staff/barangays/:id/preparedness/history | Scoped append-only history; limit default50/max100, cursor |
| GET /staff/barangay-preparedness | Scoped recorded-category priority list; q, risk, validation, group, limit/default50/max100, cursor |
| GET /staff/preparedness-actions | Scoped planning checks; domain, status, unresolved=true, q across barangay/owner/evidence; limit default8/max100, cursor; filters before total/pagination |
| GET /citizen/preparedness | Own checklist plus minimal approved registered-barangay public risk |
| PATCH /citizen/preparedness/checklist | Explicit own self-check save |

Staff bundle: `{assessment, freshness, group, planning_only:true}`. Assessment carries id/version/timestamps, canonical barangay identity, fields below, validation, publication and actions. Initial rows are blank/unknown, not synthetic risk records. exposure/capacity default **null**, not zero. Zero is an explicit recorded count.

## Assessment and priority

Writable `fields`: hazard, risk (`high|moderate|low|unassessed`), source, assessed_on, method, expires_on, exposed_households, vulnerable_groups, household_refs, assets, assets_source, capacity, capacity_source, gaps. Text limits and nonnegative integer/null counts are in schemas. household_refs must be unique existing household IDs in the same barangay. They are staff-only planning references, not public household exposure/medical data.

```json
{"expected_version":1,"fields":{"hazard":"<recorded hazard>","risk":"moderate","source":"<authoritative evidence reference>","assessed_on":"2026-10-15","method":"<recorded category method>","expires_on":"2026-10-31","exposed_households":null,"capacity":null}}
```

Dates in this example illustrate the format, not official currentness advice or real hazard evidence. Assessment date cannot be future-dated; expiry cannot precede it. **Policy decision:** staff must record an explicit evidence review expiry before validation/publication. No automatic hazard-specific lifespan or scoring formula is invented. Currentness is inclusive assessed_on ≤ current Asia/Manila calendar date ≤ expires_on; missing dates = unknown, outside = stale. Timestamps are UTC. Frontend must surface the expiry/currentness contract and obtain renewed UI review for visible additions.

Validation states are internal assessment keys `draft|pending|validated`, separate from global resident/request status labels. After saving evidence and reloading its new version, an authorized reviewer can PATCH `validation:{state:"validated",source:"<review evidence>"}`. Validated requires recorded category, hazard, source, method and current assessment/expiry dates. Evidence changes and validated confirmation cannot be combined into one action; 409 REVALIDATION_REQUIRED. Any validation-state change requires Publish authority, including returning to pending/draft. Validation is an independent review (E2E, 10 Dec 2026, as the incident closure review): the user who recorded the current evidence (`recorded_by_user_id`, the last field change) cannot validate it, and nobody validates while viewing as someone else; 403 INDEPENDENT_VALIDATION_REQUIRED.

Recorded-category ordering uses provenance groups **validated current → pending → stale → unassessed**, then High→Moderate→Low, then stable barangay-name/id ties. This is not an official hazard score or geographic ranking. Search/risk/validation/group filters run within scope before counts/pagination; total/groups refer to those filtered authorized records. The bounded canonical barangay reference set is initialized without importing screen fixtures. Stale assessments remain visibly separate from current validated evidence.

## Five independent staff planning checks

Domains: assistance, response, centres, relief, communication (labels map to assessment/assistance, response/transport, centres, relief, communication). Each returned action has stable id/domain, owner, evidence, status `unknown|open|complete`, confirmed actor/time or null. Complete requires nonblank owner and evidence. Partial actions PATCH is by returned ID, with no foreign/duplicate IDs or arbitrary domain replacement.

```json
{"expected_version":3,"actions":[{"id":"<returned-check-id>","owner":"<accountable planning owner>","evidence":"<planning review evidence>","status":"complete"}]}
```

**Complete is a planning review, not operational availability.** S03 response/transport, S04 delivery, S05 capacity/safety and S07 stock sources remain pending. No readiness check reserves teams/vehicles/places/stock, proves safe navigation, or confirms notification delivery. Every staff bundle declares planning_only:true.

Atomic invalidation:

| Changed dependency | Effect |
| --- | --- |
| Any assessment field | validation → pending; public publication withdrawn |
| Hazard/category/source/date/method/expiry/gaps | All completed planning checks reopen |
| Exposure/vulnerable group/household refs | Assistance check reopens |
| Asset proposal/source | Response check reopens |
| Capacity/source | Centre check reopens |
| Completed check's owner/evidence | Only that check reopens |

Reopening preserves useful text and clears prior confirmation actor/time. A dependency edit cannot simultaneously restore Complete; save/reload then explicitly complete against current evidence. Reverting text never restores old checks. Unchanged fields preserve checks/version. Relief and communication depend on common evidence plus their own owner/evidence; no unavailable operational relation is pretended to exist.

## Explicit publication and public projection

An assessment is not public just because it was validated. Publish uses its latest version and `{published:true}` on the publication route, with dedicated View/Edit/Publish. Requires validated, current, complete provenance. `{published:false}` withdraws. Publication retains actor/time and revision. Staff-only planning changes do not change public fields; changes to evidence immediately withdraw publication and require validation/publication again.

Citizen public_risk is only for stored registered barangay. Current approved state is `published`, with canonical barangay id/name, hazard/risk, source/assessed_on/method/expires_on, publication revision and freshness. No private ranking, staff checks/owners, household refs, exposed counts, vulnerable group, assets or capacity is returned. Unapproved/draft/pending/unassessed risk returns unavailable and null hazard/category/provenance; reasons identify unassessed/not_published. Invalid/missing registered barangay returns location_unavailable. Expired published evidence returns state stale/review_expired, withholds hazard/category and identifies expiry/revision; do not display it as current risk. No fallback risk is synthesized.

## Citizen self-checks and context invalidation

Checklist has id/version, stored owner_account_id/family_id/household_id/barangay_id, tasks and context_revision/risk_context. Fixed task IDs: contact, support, plan, essentials, centre. Each is `unknown|todo|done`. Initial state Unknown. Visiting/opening a related screen never marks a task Done. This is an own-family self-check, not LGU validation or a safety guarantee.

```json
{"expected_version":1,"tasks":{"contact":"done","essentials":"todo"}}
```

Other task keys retain values. No account/family substitution, private evidence or staff-state fields are accepted. Concurrent or stale saves return 409 VERSION_CONFLICT; reload with unsaved-input handling. Identical current-version values are no-ops.

Authoritative changes reopen affected Done → To do, leave Unknown unchanged, preserve unrelated tasks, advance version/context_revision and record history:

- Contact identity/value → contact.
- Member demographics/roster/link or S01 practical needs → support and plan.
- S01 citizen preference or staff proposal → plan and centre.
- Effective household/profile/registered location → plan and centre; real families sharing a changed household are covered.
- Family/household/head context changes → all five tasks.
- Approved public-risk publication/revision/currentness change → plan and centre, reconciled transactionally when that citizen next reads/saves. This avoids municipal per-recipient fan-out and still prevents stale saves. A published expiry or reverted/re-published source never restores old Done automatically.

Multiple authoritative writes in one action can advance context more than once; compare versions, do not assume increment-by-one. Legacy profile/household/member/contact and S01 routes participate through the configured data port. Direct JSON-file editing/bypassing that port is unsupported. Citizen checklist remains wholly separate from staff readiness and cannot influence staff validation/completion.

## Errors, persistence and setup

Existing error envelope `{error:{code,message,details}}`. All new PATCHes require expected_version of their own returned entity. 409 VERSION_CONFLICT has expected/actual details. Stale retries cannot duplicate writes/history; read back before deciding whether to retry. Unique canonical barangay/account keys make lazy initialization transactional/idempotent; no new client_uuid create is needed. 403 NO_ACCESS/MISSING_ACTION/OUT_OF_SCOPE are real authorization failures, never mock-success fallbacks.

Other errors: 400 INVALID_ASSESSMENT_DATES, INVALID_HOUSEHOLD_REFERENCE, INVALID_READINESS_CHECK, READINESS_EVIDENCE_REQUIRED and validation failures; 409 ASSESSMENT_EVIDENCE_REQUIRED, REVALIDATION_REQUIRED, VALIDATION_REQUIRED. Missing/invalid/expired auth follows existing 401 session behavior; unknown barangay 404. Histories are append-only; staff reads/actions are scoped and audited with exactly one audit row for a successful changed staff write.

Use readiness report's exact commit/checkout. npm ci, npm run dev (:3000, /docs, /openapi.json); existing README/client guide documents synthetic mock actors. Separate DATA_DIR per instance. Additive lazy file collections: preparedness_assessments.json, preparedness_checklists.json, preparedness_history.json. No SQL migration, reset, backfill, device-preview migration or shared-data operation. Memory/file adapters and mock/local providers remain; real DB/auth, hosted staging, geographic/resource data, push/SMS/stock/availability are outside this section. File adapter remains local single-process development storage, not a production database.

Web/mobile integrate canonical IDs and these states, independently verify durable two-client readback, scope/versions/publication/expiry/context invalidation, obtain renewed UI approval for visible changes, then submit exact integrated revisions to Milagros QA. Backend local tests are not frontend/native synchronization or final section acceptance.
