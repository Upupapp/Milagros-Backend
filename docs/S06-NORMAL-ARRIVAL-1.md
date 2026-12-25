# S06 normal arrival-only and versioned own-family read

BE-S06-NORMAL-ARRIVAL-01. This release extends accepted b080 in isolated source. Normal manual-attested selected-member arrival is separate from the legacy generic physical-operation port. Transfers/reservations/depart/receive/cancel/checkout stay unavailable. No synthetic source/authority, seeded presence, professional rule, new operator assignment, mandatory source expiry or different-user rule is introduced. Existing physical confirmation120seconds is retained.

The authoritative strict wire schemas are `src/modules/normal-arrival/schemas.ts` and exported OpenAPI. API prefix `/api/v1`; all responses are private/no-store. Normal lifecycle endpoints refuse synthetic lifecycle/planning/review environments and test-only authority overrides. Runtime remains local mock/file-backed; no production infrastructure or deployment is included.

## Routes, identity and scope

| Method/path | Required existing actions | Purpose |
|---|---|---|
| GET `/staff/normal-arrival/context` | Evacuee monitoring View, View evacuee needs | Actual identity/office IDs, action capabilities and contract discovery; source_checked=false |
| GET `/staff/normal-arrival/aggregates/{id}` | Same | Current canonical aggregate/display, own normal drafts/conflicts, recorded counters and their authority availability |
| GET `/staff/normal-arrival/aggregates/{id}/options?member_ids=<comma-separated UUIDs>&limit=10&cursor=...` | Same + Manage evacuation | Bounded actual managed-centre/active-room choices for exact selected members |
| POST `/staff/normal-arrival/registry` | Same + Register evacuees | Canonical identity-only registration; no presence |
| POST `/staff/normal-arrival/drafts` | Same + Manage evacuation | Save/edit exact reviewed owned selected-member/one-room/source draft |
| POST `/staff/normal-arrival/confirmations` | Same + Manage evacuation | Actual manual identity source and physical attestation for exact draft/selection |
| POST `/staff/normal-arrival/arrivals` | Same + Manage evacuation | Exact confirmation execution and atomic canonical/counter commit |
| GET `/staff/normal-arrival/commands/{client_uuid}` | Same + original command's Register or Manage | Own typed immutable original and fresh current, never a POST replay |
| GET `/citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1` | Active exact own citizen/account/family/session | Complete canonical roster, safe recorded state/centre labels and arrival-only history |

Actual person is mandatory, including recovery; view-as cannot submit or impersonate receipts. Current session revocation/token version is rechecked in the UoW. Existing office assignment and current/original/historical aggregate-family/centre barangay scope apply. Existing SA office-scope convention remains, but SA/title/manager text does not produce S05 approval. Arrival operator need not be a readiness manager/MDRRMO or designated receiving actor; receiving-centre assignments concern the excluded receive operation.

The original normal office/family picker, registry/assistance and household-vulnerability APIs remain. The new registry wrapper requires the normal private-needs view because its response is the versioned private staff projection. It does not silently grant any permission. Setup/admin assignment editing is separate; no new editor UI is part of this slice.

## Options and source binding

Select1–31 distinct canonical member IDs (existing operation bound). Options return full current canonical family display, identity fingerprint, selected needs statuses/revision, centre person limit/current counts, active room person limits/support facts/counts, reasons and a server-built `selection`/`selection_hash` for each usable room. Unknown/unavailable limits and counts are null, not invented0. Raw assessor/evidence/manager/medical-help text is not included. Selected support statuses require View evacuee needs; full readiness evidence retains its separate grant.

Managed-centre/current-and-historical scope is checked; candidates are indexed/bounded500 with explicit503 overflow, page limit20 and an identity/selection/actor/scope-bound cursor. `complete_page=true` describes that page, not absence of subsequent pages. No silently partial population calculation is allowed. A source must be a current approved declaration/decision bound to current managed profile/configuration/inventory/policy/evidence/dates and a normal reconciled opening. Missing needs, unknown support, alias/active-transfer overlap, synthetic mix or incomplete index stays unavailable.

`selection` is the exact server-built immutable review tuple: aggregate/family/original family barangay/version, canonical fingerprint/needs revision, sorted selected IDs/labels, one centre/room and their labels, plus every affected centre's configuration/profile/inventory/dependency/policy/declaration/material/decision/source/opening/counter/population binding. Copy it unchanged from the actual options response. It includes no raw attestation or medical-help text. `selection_hash` is server-provided; callers do not reconstruct it from a changed draft.

Full aggregate state/needs hashes affect other occupied centres for split families. Their normal source/counter versions are included even with zero person delta. Arrival rebinds all such counters atomically while preserving their counts and opening generation. Unknown/missing/expired affected source, mixed synthetic placement or scope loss blocks the operation, not a partial update. A different family/counter arrival invalidates an older draft's expected tuple; refresh/review/edit/reconfirm deliberately.

## Command bodies and original/current

Every POST body begins with `{contract:"S06-ARRIVAL-1",client_uuid:<new UUID>,attempt_id:<new UUID>}`. Both IDs remain fixed for that invocation. Unknown fields fail strict validation. Every success returns `{original,current}`.

Additional fields:

| Command | Exact additional fields |
|---|---|
| registry | family_id, office_id |
| drafts | aggregate_id, expected_version (aggregate), draft_id (null for new), expected_draft_version (0 for new), selection (whole server tuple) |
| confirmations | aggregate_id, draft_id, expected_draft_version, selection_hash, physical_confirmed:true, manual_source (nonblank≤2000) |
| arrivals | aggregate_id, expected_version (aggregate), draft_id, expected_draft_version, confirmation_id, selection_hash |

Draft save/edit changes only draft metadata/history/audit/command; edit/revert clears confirmation. Confirmation is owned actual in-person manual attestation, not arrival or QR inference. Exact aggregate/identity/needs/source/counter/draft versions must still match. It issues a server token UUID with the existing120-second limit. Execution checks the exact token and draft-row version, preventing another tab's newer attestation from silently replacing the reviewed one. Manual source is retained privately in the existing draft, never returned in the immutable projection/markers/common audit. QR/provider expansion is excluded.

`original` is an immutable S06-ARRIVAL-1 receipt: actual actor/person, UUID/attempt/kind, aggregate/family/office/result versions, draft ID/version/confirmation ID, safe immutable **original selected-member/placement/source tuple** and post-commit affected counter results. Registry has no selected tuple. It never reconstructs old selection from a mutable current draft. `current` separately resolves the current aggregate/display, own drafts, counters, authority reasons and actual action capabilities. Recorded counters are not permission to execute; check current authority/options and exact source tuple. Current source expiry/changes do not erase a recorded physical arrival.

If a legacy endpoint edits a normal draft, current projection lists its ID/version in `draft_conflicts` with EXTERNAL_CHANGE and withholds an invalid mixed draft/source projection. Known original GET still returns its unchanged original. The caller can then deliberately refresh options and save a new bound draft revision; it must not fabricate old confirmation validity. Unclassified old evacuation ledger entries are not converted into new typed receipts: normal GET returns unresolved404; a POST UUID collision returns ARRIVAL_LEGACY_COMMAND409 with no fresh-rejection proof.

Someone who left a center and was then removed from the household is history and stops nobody (25 Dec 2026; check-in, check-out and moves alike). Their ended stay and finished moves stay in the record, its counts and its history, but the `current` answer leaves them out: its `aggregate.state` names only people who are in `display`. An own draft that names them is left out once it was used; an unused one can't be used any more and is listed in `draft_conflicts`. Someone still inside or on the way who isn't in the family stays a refusal: 409 ARRIVAL_IDENTITY_CHANGED here, CHECKOUT_RECONCILIATION_REQUIRED for check-outs and moves.

Own UUID GET rechecks original action, actual actor/current and recorded scope/member authorization. A known result proves that original commit, not current eligibility. Same exact body/path/actor/UUID replay is idempotent and returns original+fresh current without history/audit churn; changed body/attempt/kind conflicts. This is a tested backend property, **not** permission for clients to POST-retry uncertainty.

## Definite fresh rejection versus uncertainty

For a valid authenticated actual actor with valid common metadata and no known own typed/legacy command, a schema/service/repository **precommit**400/403/404/409/422 can carry:

```json
{"error":{"code":"VERSION_CONFLICT","message":"...","details":{
  "rejection":{"namespace":"S06-ARRIVAL-1","client_uuid":"<UUID>","attempt_id":"<UUID>",
    "kind":"draft","actor_user_id":"<UUID>","acting_person_id":"<person>",
    "request_hash":"<SHA256>","invocation":"rejected_no_commit",
    "original_uuid":"not_resolved_by_this_proof","first_dispatch_only":true},
  "reason":{"expected":1,"actual":2}}}}
```

`request_hash` is SHA256 of JSON.stringify of the parsed JSON request recursively sorting object keys in UTF16 codepoint order (array order/string whitespace preserved). The actual in-flight body can be hashed in memory; never persist raw source/member/attestation data in a marker. Proof is produced only for validation before the handler or callback failure **after UoW rollback**. Persist/journal/response-serialization failures have no such proof. Existing UUIDs have no proof. Malformed common metadata/JSON, anonymous/revoked sessions or unsupported failures may lack proof and remain unresolved.

The client may clear **only its newly generated UUID's first, sole, never-uncertain dispatch marker** after validating every proof identity/namespace/kind/UUID/attempt/request-hash field against the in-flight invocation. It can then correct input/permissions/version and make a new deliberate command. The proof means **this invocation did not commit**, never global/terminal original-UUID absence. It must not clear an older uncertain command, even if somebody submits a later rejected request with that UUID. Server prevalidation/serialized checks do not certify that no other invocation existed or will arrive.

GET recovery missing404/denied403/401, unknown/malformed/mismatched/withheld response, network loss or5xx does **not** carry this first-dispatch proof and must not clear uncertainty or trigger a replacement UUID/POST. Retain only namespace/kind/actor/resource/UUID metadata, offer GET-only recovery, clear private UI state on authority loss and ignore late-actor results. No synthetic fence/terminal-cancel endpoint was imported. Truly unresolved absence requires a separately reviewed effect/reconciliation procedure; it is not simulated success or automatic abandonment.

## Atomic normal authority and counts

The generic EvacuationAuthority remains unavailable for physical apply, so enabling normal arrival cannot enable transfer or checkout. Its default NormalRecordedScope only supplies current/historical access to canonical/historical managed placement references without conferring admission; old test-only overrides remain forbidden outside tests. Arrival-specific source precheck and finalization run inside the existing store.run:

1. Actual action/session/office/current+histscope; exact body/source/identity/needs/draft/confirmation; pure selected-member `arrive` and alias/transfer guards.
2. Verify centre and room present+reserved **person** limits/support. No whole-family implicit movement.
3. Stage canonical aggregate, selected member projections/alias updates and derived centre index.
4. Rebuild full canonical affected-centre post-state basis, verify support/capacity/source and exact expected counter/generation, update counts/population binding and rolling version at every affected normal centre. Preserve approval/material/decision and opening generation; zero-delta counts remain exact.
5. Consume confirmation/draft and append history, one audit and own typed command together. Final current checks are before UoW publication. Any failure rolls back state/index/counter/consumption/history/ledgers/audit. Normal FileStore validated redo/fencing remains unchanged; strict synthetic seal/quarantine is preserved.

Distinct centre and room families derive independently from canonical IDs. Second person/same family/same room adds0families; another room adds1room-family but0centre-family. Reservations are conserved. Two last-capacity contenders serialize to one complete winner with no losing partial placement/consumption/receipt. Existing identity-only registration and assistance version changes remain their separate facts, not physical events.

## Citizen migration and safe legacy behavior

New companion must explicitly use `GET /citizen/own-evacuation/arrival-status?contract=S06-OWN-ARRIVAL-1`; unsupported versions fail400, no legacy fallback. Success is a complete authorized current canonical roster (head plus family-member rows), not a selected-stay count. Missing registry is registered=false/version0; each member then has record_present=false/recorded_state=null/centre=null. Missing stay is **no recorded stay**, not physical absence or a new global status.

Recorded states remain present/in_transit/departed. Present requires actual canonical centre `{id,label}`; transit/departed have no current physical placement. Full membership/cardinality is explicit; unknown/inconsistent ownership/state/centre or excessive history fails closed rather than a partial complete response. Availability means readable records, not citizen check-in or current physical observation. There is no citizen mutation here.

History contains actual `arrive` events only, immutable event ID/aggregate version/recorded_at, selected currently authorized own member IDs and safe centre label with `centre_label_source:current_lookup`. Labels are current names, not invented event-time names; recorded_at is recording time, not a fabricated observation time. Bounded complete history returns history_complete=true or503 rather than truncation. Room IDs, needs/help, staff identities/notes, raw evidence/attestation/QR/aliases/grants/commands are excluded. Own export keeps its existing explicit allowlist; assistance/relief contracts remain independent.

**Legacy M4 is not globally fed a new admission_dependency enum.** The old current/history endpoints preserve their original DTO for families without a committed normal arrival. Once that family has a normal arrival command, those two endpoints return **426 EVAC_CLIENT_UPDATE_REQUIRED with no state payload**, preventing the old unavailable-only parser/unconditional "not checked in" screen from receiving real presence. Source review confirmed old M4 clears current/private state before fetching; it shows its error path on this response. Old assistance endpoints remain callable under their existing contract. New mobile navigation must opt into the reviewed companion; enum relaxation alone is insufficient. A fresh staff-arrival→citizen refresh and actual UI gates are still required before synchronization claims.

S05 readiness `physical_execution` now recognizes **arrival_only** for current approved source, unavailable otherwise; its context advertises arrival_only mode. This is operation support, **not** action authorization/admission from approval. Existing strict web S05 DTO validators/copy must be migrated on the new integration branch; do not relabel accepted067/b080 as testing this new value. New normal context explicitly reports transfer/checkout false and source_checked=false until actual selection checks. Legacy generic admission dependency stays unavailable for that generic physical path. No blanket availability or separate different-user rule is introduced.

## Storage, errors and fresh preparation

Two new collections: normal_arrival_commands unique(actual user,client_uuid), indexed aggregate/kind; normal_arrival_drafts unique draft_id, indexed aggregate/actor, storing exact selection/hash/draft version. Existing canonical/readiness collections and file journal are reused. No SQL migration, destructive backfill, old receipt promotion or consumed-store upgrade. Old typed-free ledgers remain unchanged and unresolved in the new namespace.

Shared envelope statuses400(validation/selection),401(session),403(actual/action/office/history),404(unresolved/not own),409(version/source/selection/confirmation/capacity/legacy collision),422(source validation),426(client update),429(existing limiter),503(incomplete source/index/local bound/synthetic environment/runtime). First-dispatch proof rules above are more restrictive than status alone. Source/identity/suitability reasons are explicit; no withheld value is treated as zero.

`scripts/prepare-normal-arrival.ts <NEW absolute root inside this checkout/data/>` prepares a private disposable local cohort with normal password/handler calls: profile/configuration/two rooms/evidence, manager/MDRRMO readiness assignments, ordinary operator action+office access (no readiness/receiver assignment), reader, generated citizen canonical family/known needs. No declaration/counter/evacuation registry/normal draft/arrival/presence is seeded. Six prep sessions are revoked and checked at registered auth/me; complete baseline/key copies follow close. Credentials remain restricted and public collection hashes exclude keys. Existing root is refused.

After readiness, coordinate a NEW finite paired owner stage and exact actor/auth/command budgets with web/mobile/QA. Actual source declaration/approval and physical attestation/arrival occur through reviewed normal UI, not fixture metadata. Freeze source/artifacts/scripts/manifest before execution; stop on ambiguity, preserve failures/current UUIDs and separately book remaining effects. Capture staff original/current counters→citizen read/reload, legacy update-required, privacy, restart GET-only recovery, strict baseline/session/key conservation and closure. Both actual UI renewals then ONE consolidated independent QA are required. Production and all downstream physical operations remain excluded.
Independent assistance compatibility amendment (same S06 scope): GET /api/v1/citizen/own-evacuation/assistance, operationId getOwnFamilyEvacuationAssistance. Exact response is OwnBundle.pick(family_id,version,assistance,server_time,freshness), with the identical existing citizen-safe assistance item allowlist. No member state, admission enum, placement, private fields or entitlement inference. Reads current canonical owner/household, active account/user/current session; indexed bounded501 read fails503 on overflow. Nonblank citizen summaries only. No registered aggregate returns version0/assistance[]. Read does not need source counters/physical authority. Legacy426, mutations, requests and UUID recovery unchanged. Assistance UI must load this projection and requests independently of legacy physical reads and arrival companion. Backend amendment alone does not verify actual frontend/native behavior.
