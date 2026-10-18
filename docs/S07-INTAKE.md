# S07 normal need intake and review assignment

This increment saves a citizen's own free-text need, submits it for assessment, and records an assigned staff member starting review. It implements the frozen V3/V4 shared shapes with the V5 assignment foundation and V6 need-only edit/hash rules. It emits `draft`, `requested` and `under_review` only. Review start is a recorded fact, not an exclusive staff claim. There is no eligibility, entitlement, approval, reservation, delivery or stock movement in this increment.

Request/response schemas are in `src/modules/relief-intake/schemas.ts` and exported through the normal `/openapi.json`. Every response is private/no-store. All paths below have the `/api/v1` prefix.

| Method and path | Contract |
| --- | --- |
| GET `/citizen/relief-intake-context` | query `S07-INTAKE-1` |
| GET `/citizen/relief-programs` | query `S07-INTAKE-1` |
| POST `/citizen/relief-intakes` | body `S07-INTAKE-1` |
| PATCH `/citizen/relief-intakes/:id` | body `S07-INTAKE-1`, need only |
| POST `/citizen/relief-intakes/:id/submit` | body `S07-INTAKE-1` |
| GET `/citizen/relief-intakes` | query `S07-OWN-RELIEF-1` |
| GET `/citizen/relief-intakes/:id` | query `S07-OWN-RELIEF-1` |
| GET `/citizen/relief-intake-commands/:uuid` | query `S07-INTAKE-1` |
| GET `/staff/relief-intake-context` | query `S07-ASSESSMENT-1` |
| GET `/staff/relief-intakes` | query `S07-ASSESSMENT-1` |
| GET `/staff/relief-intakes/:id` | query `S07-ASSESSMENT-1` |
| POST `/staff/relief-intakes/:id/start-assessment` | body `S07-ASSESSMENT-1` |
| GET `/staff/relief-assessment-commands/:uuid` | query `S07-ASSESSMENT-1` |
| GET/PUT `/staff/relief-intake-assignments/:person_id` | query/body `S07-INTAKE-ASSIGNMENTS-1` |
| GET `/staff/relief-intake-assignment-commands/:uuid` | query `S07-INTAKE-ASSIGNMENTS-1` |

List limit is 1–20, default 10. Scope/filter-bound opaque cursors are rejected after relevant scope/filter changes. `complete_page` is true only after the full scoped local result is available; an overflow beyond the existing 500-record local bound returns 503. Staff queue filters are `stage=requested|under_review`, optional `program_key` or `unassigned_only=true` (mutually exclusive), and `q` up to 100 characters. No totals are inferred.

## Normal local integration setup

Use a fresh, separately reviewed synthetic file data/upload root. Preserve accepted and failed cohorts. Set `NODE_ENV=development`, `HOST=127.0.0.1`, `PORT=3397`, `DATA_ADAPTER=file`, explicit fresh `DATA_DIR`/`UPLOADS_DIR`, `CORS_ORIGINS=http://127.0.0.1:4497,http://127.0.0.1:4498`, `SEED_DEMO_ON_BOOT=true`, `SEED_DEMO_REQUESTS=false`. Use the existing cached dependencies and `node --import tsx src/server.ts`; no package installation, remote operation or production action is needed. Generated signing secrets stay in the protected data root. Normal sign-in is `POST /auth/sign-in`; keep account credentials and returned sessions private. The development mock adapter is local synthetic infrastructure.

1. Sign in a Permissions controller, operational reviewer, citizen owner and unrelated citizen through the normal auth API. The existing sample identities are defined by repository seed sources; do not copy credentials into public evidence. Call the ordinary citizen household screen/API once if the synthetic account has no canonical family. Intake context is read-only and never creates a family.
2. Discover the reviewer's actual `person_id` using normal `GET /staff/users?include=access`. Its `id` is a user UUID, not the assignment route's person string. Use existing `PUT /staff/users/:person_id/grants` to grant Relief & logistics `View` and `Approve relief` with the appropriate geography. This is separate from assignment control.
3. Controller GETs assignment control. PUT one `{contract,client_uuid,attempt_id,expected_version:0,scope:{kind:'tulong_overall'},active:true}`. Use fresh UUIDs for a new logical invocation. The overall option works with an empty program catalogue. Program-specific scopes use `{kind:'program',program_key}` from current labeled options. Subsequent activation/revocation requires that same binding's exact version; revocation uses `active:false`. There is no bulk replacement or direct data-row setup.
4. Citizen creates `{contract:'S07-INTAKE-1',client_uuid,attempt_id,need,program_key:null,catalogue_choice:null}`. It returns `{original,current}` with draft version 1. Need is trimmed, length 1–2000. Missing published rules/items/ration configuration does not block this path. Optional published program labels are available, but relief item choices currently remain empty; a non-null unsupported choice is rejected explicitly.
5. Need-only PATCH is `{contract,client_uuid,attempt_id,expected_version,need}`. It preserves program/catalogue snapshots. Submit uses the same key fields and `expected_version` only, producing `requested`. Staff cannot read drafts, including by direct ID.
6. Assigned reviewer uses the normal scoped queue/detail and POSTs `{contract:'S07-ASSESSMENT-1',client_uuid,attempt_id,expected_version}` to Start assessment. The result records actual actor, applicable binding/version and time, increments the intake version once and exposes `stock_effect:'none'`. Citizen reads safe Under review history with all later quantities/decision/variance null.
7. Execute the separately enumerated integration manifest, then sign out every created session and close listeners normally. Do not silently reuse or reset a consumed cohort.

Every operation and recovery rechecks current account/session, action and canonical owner or staff geography. No role title creates an operational assignment. Controls reuse existing Admin users/Permissions visibility, Grant/Revoke, no-self-edit and immutable-super-admin target protections. Assignment does not grant fine powers. Disabled targets cannot gain activation; authorized revocation remains possible. Citizens receive no staff actor, assignment, family-member display, warehouse or stock fields.

## Commands and uncertainty

Writes bind actual actor, route/resource, namespace/kind and exact raw parsed JSON body hash before normalization. Same UUID/body returns immutable original plus independently authorized current without another version/history/audit event. Changed invocation returns 409 `IDEMPOTENCY_CONFLICT`. Stale version returns 409 `VERSION_CONFLICT`. A first definite service rejection may include `error.details.rejection` with the exact V6 body hash and actual invocation fields. Match every field in memory. A proof never resolves an older original UUID or licenses automatic redispatch.

GET unknown commands return 404 `INTAKE_COMMAND_UNRESOLVED`, `ASSESSMENT_COMMAND_UNRESOLVED` or `ASSIGNMENT_COMMAND_UNRESOLVED`, without rejection proof. Missing/malformed input, 401/403, timeout, 5xx and unmatched proof retain uncertainty. Restore minimal owner/environment pending metadata before new writes, recover through GET only, and clear private request text on logout. Never persist a body/hash/token in the pending marker.

## Additive storage and checks

The existing file/memory adapters lazily create these new collections; no destructive migration or backfill is needed: `relief_intakes`, `relief_intake_history`, `relief_intake_commands`, `relief_intake_assignments`, `relief_intake_assignment_history`. The schema registry declares owner/stage/program/barangay, intake-history and person indexes, and unique actor+UUID, intake+version, person+scope and assignment+version constraints. Intake/binding writes, history, command originals and staff audit share one durable transaction. Existing stock/admin review records and tables are unchanged.

`node scripts/run-tests.mjs relief-intake` exercises normal workflow, exact replay, privacy, scope/cursors, assignment controls/revocation, all four canonical hash vectors, stale proof, concurrent winner, failed durable commit, normal HTTP CORS and fresh-process recovery. `npm run check` is the required full type/lint/test/OpenAPI gate. Evidence and exact ready revision belong in the external readiness packet after these checks pass. Client integration, actual UI renewal and independent QA acceptance are separate pending gates.
