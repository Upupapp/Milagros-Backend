# S05-READINESS-1 normal sourced declaration and opening contract
> This document describes the accepted b080 declaration boundary. In the S06 normal-arrival extension, see docs/S06-NORMAL-ARRIVAL-1.md: current source advertises arrival_only support through a separate versioned command contract; declarations still never move people and downstream physical operations remain unavailable. Strict clients must apply that paired migration.


Request: BE-S05-READINESS-OPENING-01. API prefix `/api/v1`. This contract implements the accepted manager **or** MDRRMO preparation/submission decision, followed by explicit designated MDRRMO approval. Approval cannot admit, move, reserve or check out anyone. `physical_execution` is always `unavailable`; the existing normal evacuation authority remains unavailable. S06 movement is a separate downstream handoff.

## Routes and actions

All routes require authenticated staff, the `sakuna` / `centre-readiness` subfunction and `Centre readiness` → `View`. Responses use `Cache-Control: private, no-store`. There are no role-title grants or automatic grants to historical staff roles.

| Method and path | Additional requirement | Result |
|---|---|---|
| GET `/staff/centre-readiness/context` | Current authenticated staff | Actual/viewed identity, permitted fine actions, canonical MDRRMO office reference |
| GET `/staff/centre-readiness-centres?limit=20&query=...&cursor=...` | Current explicit centre assignment, or LGU-wide Sakuna scope (Sakuna review, 23 Dec 2026: every managed centre, to open; acting still needs an assignment) | Bounded centre page under current/historical scope |
| GET `/staff/centre-readiness/{centre_id}` | Current/historical centre scope | Current assignment/capabilities, declaration and applicability; private fields withheld independently |
| POST `.../{centre_id}/material` | `Prepare centre readiness`, `View readiness private`, actual actor, explicit manager OR MDRRMO assignment | Exact new material revision, immutable history/receipt, draft |
| POST `.../{centre_id}/submit` | `Submit centre readiness`, private action, actual assigned manager OR MDRRMO | Exact draft submission; unresolved facts cannot be submitted |
| POST `.../{centre_id}/decisions` | `Approve centre readiness`, private action, actual designated MDRRMO | Approved or changes requested for exact submission |
| POST `.../{centre_id}/assignments/{personId}` | Actual Access/Permissions View plus Grant and/or Revoke as applicable; readiness View | Explicit centre roles, independent of fine grants |
| GET `.../{centre_id}/history?limit=20&cursor=...` | `View readiness history`; private action separately controls payload | Immutable history, descending declaration revision |
| GET `/staff/centre-readiness-commands/{client_uuid}` | Actual own actor, original current actions/assignment and current/historical scope | Original immutable namespaced receipt plus fresh current view |

Fine actions are exactly: `View`, `View readiness private`, `Prepare centre readiness`, `Submit centre readiness`, `Approve centre readiness`, `View readiness history`.

`context.actions` contains permitted fine actions. Per-centre capabilities also require the assignment and actual-actor conditions. An API-authorized administrator can assign another staff member through the assignment route; self-assignment is forbidden. Assignment administration is governed by existing normal Access Permissions checks. `{personId}` accepts an existing person ID or auth-user UUID through the existing target resolver, never a profile-row UUID. `expected_version: 0` creates an assignment; updates use its current row version. Enabling a role requires Grant, disabling requires Revoke, and replacing an enabled MDRRMO office requires both. An unchanged assignment still requires Grant or Revoke. Assignments do not grant fine actions. A manager text field, proposed policy approver, title, synthetic designation or Super Admin status cannot substitute for an assignment. Super Admin must also receive an explicit centre assignment to prepare/approve, administered by another permitted actor.

Assignment body:

```json
{
  "client_uuid": "<new UUID>",
  "expected_version": 0,
  "manager": true,
  "mdrrmo": false,
  "mdrrmo_office_id": null
}
```

For MDRRMO the office must be the canonical office with key `mdrrmo`, obtained from context; no generated office ID or proposed office is accepted. Both flags may be true. MDRRMO alone may prepare/submit. Since 24 Dec 2026 (Sakuna data review) no one decides their own submission: the preparer, by person or account, is refused with 403 `READINESS_SELF_DECISION` for both approval and changes requested, and another assigned approver decides. No professional rule, mandatory expiry or quota is inferred.

## Source, scope and current view

The source of truth for wire schemas is `src/modules/centre-readiness/schemas.ts`, exported in the normal OpenAPI document. Every command returns `{original, current}`. `original` is a small `S05-READINESS-1` receipt containing actor, UUID, kind, resource IDs and recorded versions. It contains no sourced material/member payload. `current` is re-resolved, not a replay of the old projection.

The current view contains:

- `centre`, `actor`, the caller's `assignment`, and current `capabilities`.
- `basis`: current profile/configuration/inventory/dependency/policy revisions; source/membership/needs/population hashes; an exact `basis_hash`; current opening generation/counter version; active rooms; selectable canonical `evidence`; canonical present people and incoming reservations; distinct-family and person counts; current/historical scope references; `checked_at`.
- `declaration`: row version, material version, source/facts, saved basis, immutable submitted identity and latest decision. Source material and private basis/submission/decision are null without `View readiness private`; history actors are also withheld. Counters are withheld from this projection without private access. No private access means unavailable applicability, not inferred usable authority.
- `counter`: approved normal opening generation, rolling row version, canonical population binding and counts, or null before approval.
- `in_force` (28 Dec 2026): the last approved declaration, which arrivals and moves go by until the next one is approved, with its numbers as they count now; `src/modules/centre-readiness/in-force.ts` holds the rules. A newer draft, submission or return does not end it, and a changed setup only narrows it. `newer_reasons`: what the newer version still lacks.
- `applicability`: `available`, explicit `reasons`, `source_authority: approved_current | unavailable`, and `physical_execution: unavailable`.

Current and all historical centre-profile barangays are checked. Saved/current family barangays, all current/historical placements and transfer centres are checked before private current/history/command results are returned. Populated canonical scope additionally requires Evacuee monitoring View and View evacuee needs plus an existing evacuation office assignment (the existing Super Admin office-scope convention is preserved). Missing permission/scope is a denial, never a silently omitted person or invented zero. A bounded local limit returns503 rather than a partial opening. No role/office scope is inferred from a material body.

## Material and submission

Save body contains `client_uuid`, `expected_version` (declaration row version, initially0), `expected_material_version` (initially0), `expected_basis_hash` from a deliberate fresh GET, and `material`:

```json
{
  "source": "Explicit sourced readiness declaration",
  "source_revision": "Source revision reference",
  "evidence": [{"id": "<existing configuration evidence UUID>", "version": 1}],
  "effective": "2026-10-17T00:00:00Z",
  "expires": null,
  "centre_limit": 10,
  "ready": "yes",
  "rooms": [{"room_id": "<existing room UUID>", "limit": 10,
    "ready": "yes", "accessible": "yes", "medical": "yes", "assisted": "yes"}],
  "opening": {"intent": "establish", "source": "Explicit canonical reconciliation source",
    "remaining_present": 0, "remaining_reserved": 0,
    "basis_reviewed": true, "non_overlap": true}
}
```

Facts are `unknown | yes | no`; limits and remaining values are nullable nonnegative person-unit integers. Unknown/null survives saving a draft. All active rooms must have exact known facts before submission/approval; an inactive, foreign, duplicate or omitted room cannot become applicable. Centre and room capacities are independently checked against canonical presence plus reservations. Canonical unknown person needs block applicability; required mobility/medical/assisted needs require corresponding available room support. Reported profile capacity/status, proposed room `people`, bed/family counts, unverified evidence claims and original evidence bytes do not independently establish authority. Explicit sourced material plus actual designated decision is required.

Evidence IDs and exact revisions must exist on the current configuration even for a saved draft. Submission and approval also check nonwithdrawal, current profile/inventory/policy bindings and any sourced evidence dates. The material applicability start is mandatory; end is nullable. A future start or reached/invalid sourced end blocks applicability. No TTL is added.

Fresh private readiness GET exposes `basis.evidence` before any declaration exists: exact ID/version, kind/room reference, subject, status, source/revision, optional dates, withdrawal, source bindings, explicit `authorization: unverified`, and derived `current/reasons`. Select references from this normal scoped projection. `current` means source binding/date currentness, not approved facility authority. The entire basis is withheld without the readiness private action. No extra configuration grant, fixture metadata, manual/generated UUID or new evidence-discovery endpoint is needed. Existing original-file access retains its own independent permissions.

Save increments declaration and material revisions, clears submission, returns to draft and retains prior decision only as historical information. It invalidates applicable approval even when content is reverted. Submit accepts only draft and exact current material/basis. Changes requested must be followed by deliberate material save and new submission; direct resubmission is refused. Submit body has `client_uuid`, `expected_version`, `expected_material_version`, `expected_basis_hash`. Decision adds `submission_id`, `decision: approved | changes_requested`, and nonblank `reason`. Approval checks that the preparer is still active, assigned at the submitted assignment version, permitted to submit and able to access the complete current/historical basis. No different material silently activates.

## Canonical opening and counters

An opening never creates placements. All existing canonical family state/projections, actual present people in every active room and active incoming reservations are reconciled. Identity aliases and active overlaps are rejected, active-room projections are verified, and distinct-family counts are derived from canonical family IDs across rooms. Incoming reservations are included even while their people remain physically at another centre. External aggregate totals cannot be added to these counts. Remaining unregistered/unreconciled presence and reservations must be explicitly sourced as zero with reviewed/nonoverlap attestations; missing/null/nonzero stays unavailable. An empty canonical registry is not itself an attestation of a physically empty facility.

The derived `evacuation_state_index` and `evacuation_centre_refs` collections locate affected canonical aggregates. They are updated inside existing normal registration/state-transition and synthetic arrival/checkout transactions. They confer no authority and do not alter movements. Existing stores with incomplete index coverage return `READINESS_INDEX_INCOMPLETE`; GET does not migrate/backfill or assume zero. Mismatched state/projection returns unavailable. These checks cover the maintained application index contract; they are not certification of arbitrary out-of-protocol database edits.

| Opening intent | Approval behavior |
|---|---|
| `establish` | Only when no normal counter exists; creates generation1 / counter row version1 from canonical counts |
| `preserve` | Requires an existing counter with exact current population binding/counts; preserves generation and counter row/version/bytes |
| `reconcile` | Requires an existing counter; explicitly approves the current canonical opening and increments generation and rolling row version |

Opening generation represents an explicitly approved opening/reconciliation. Counter row version represents serialized rolling population/reservation changes. Applicability binds the decision's opening generation, current source/material, current canonical population/counts and person suitability. It deliberately does not require the rolling counter version to equal its historical approval value: a future accepted normal S06 movement must atomically update canonical state/projections/index and the matching counter binding/counts under the same generation and expected versions. That downstream adapter is not implemented/enabled here. An unrelated or stale population/counter mismatch remains unavailable until legitimate reconciliation; a counter cannot license movement by itself. No normal route here modifies a placement, admits a person or exposes S06 transfer execution.

## Transaction, recovery and errors

Each successful new write commits declaration/assignment, any opening counter establishment, immutable history, own command and exactly one audit together through the normal unit of work. Concurrent stale versions choose one complete winner. Failed writes roll back all those collections. Replays use the identical UUID/body/resource/actual person and return the original receipt plus current view without another audit/history/command. Changed body/kind/resource under that actor's same readiness UUID returns409. Namespacing is explicit to this module, not a global UUID-existence oracle.

After a lost response, retain only namespace/kind/centre/UUID/acting identity in the client recovery marker. GET the own-command route; do not store evidence, members or decision notes in the marker. A known receipt proves that original command committed; fresh `current` controls subsequent actions. Missing404 means unresolved own-command absence, not global nonexecution. Current action/assignment/scope/session loss blocks replay and recovery. Neither a replacement UUID POST nor an automatic retry is authorized by404/403/401, timeout, malformed/withheld response or a transport error. Explicitly resolve uncertainty before a new deliberate command. An application-generated validation/version/scope denial means that particular invocation did not commit, not that no earlier invocation committed.

| Status | Meaning/examples |
|---|---|
|400|Strict request/schema validation; no trimmed or ignored material fields|
|401|Missing/expired/revoked authenticated session|
|403|STAFF_ONLY, missing fine action, OUT_OF_SCOPE, READINESS_ASSIGNMENT_REQUIRED, READINESS_ACTUAL_ACTOR, READINESS_SELF_ASSIGNMENT|
|404|Unknown resource or READINESS_COMMAND_NOT_FOUND (unresolved own absence)|
|409|VERSION_CONFLICT, IDEMPOTENCY_CONFLICT, READINESS_MATERIAL_CONFLICT, READINESS_BASIS_CHANGED, READINESS_SUBMISSION_CHANGED, READINESS_RESUBMISSION_REQUIRED, READINESS_PREPARER_CHANGED, READINESS_NOT_APPLICABLE, READINESS_OPENING_EXISTS/UNKNOWN, READINESS_RECONCILIATION_REQUIRED|
|422|READINESS_EVIDENCE_REFERENCE or READINESS_MDRRMO_OFFICE|
|429|Existing rate-limit guard|
|503|READINESS_LOCAL_LIMIT or unavailable persistence/runtime|

GET's applicability reasons can additionally include incomplete/inconsistent canonical index, stale source/configuration, synthetic source, missing explicit approval, source dates/evidence currentness, unknown facts/needs, unsupported person, capacity, overlap, generation or canonical counter mismatch. Some invalid identity/scope conditions are denied rather than projected. Responses retain the shared `{error:{code,message,details?}}` envelope.

## Storage and local integration preparation

Five separate normal collections store assignments, declarations, counters, commands and history; two store derived canonical lookup indices. UUID row envelopes use the existing file/memory repository. There is no SQL adapter/schema migration on this local lineage. No existing store is promoted to authority; incomplete old indices require a separately reviewed reconciliation. There is no destructive migration/backfill.

Normal file transactions use the accepted validated redo journal/fencing convergence. Startup validates every pending collection/row before publishing any, and completes a durable normal commit after restart. Existing strict synthetic stores preserve their signature, integrity seal and interrupted-store quarantine; their pending work is never promoted to normal recovery. Storage remains the existing local single-process adapter, not a new production persistence approval.

`scripts/prepare-readiness.ts <NEW absolute path inside this checkout's data/>` prepares a fresh private local normal fixture through normal password/handler calls, without listener/background jobs. It creates managed profile/configuration/zone/two rooms/evidence, explicit fine grants and centre assignments for manager, MDRRMO, both and reader. It creates **no declaration, counter, family registry or placement**. All preparation sessions are signed out and checked401. After close it privately copies the complete baseline and keys; public collection hashes exclude key material and key digests. The script refuses any existing root. Never run it against a consumed cohort.

The integration owner must inspect the fixture/source pins, configure the same fresh root with seeding disabled, coordinate a finite test window and exact mutation budget, and start the normal API only after the web artifact/actors are ready. Credentials remain in the fixture's restricted private file. Initial opening is explicitly reconciled through the real manager/MDRRMO workflow, not prepared authority. Freeze before/after collection evidence, revoke stage sessions, close API/browser/ports and preserve the consumed cohort. UI/UX acceptance of working screens and independent integrated QA remain separate required gates. Production deployment/destructive real-data operations require separate user authorization.
