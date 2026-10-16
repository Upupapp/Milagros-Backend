# BE-S06 / S06-1 API contract and operational dependency

S06-I additive contract: see [be-s06-independent.md](be-s06-independent.md), API1.7.1/S06-I-1. It authorizes a separate default-unavailable-authority environment for independent identity/administrative assistance/own-family integration. This supersedes the earlier blanket runtime hold only for that bounded slice; physical operational authority remains pending. Exact source/test/environment evidence is in the workspace readiness packet. Five GETs, current minimal identity/office labels and an additive canonical family scope index are documented there.

2026-10-16. API1.7.0. Supersedes the internal-only9236688 checkpoint. **Independent registry, drafts, assistance and own-family contracts are implemented. Full operational S06 integration readiness remains pending S05 authority.** No production deployment/shared S06 runtime. Accepted screen sources webdb504dbfce29309321f503e55ecc235292fecf71 / mobile76dfff3881b144f5201a8ac247db0fb7f2cc3525. Workspace backend report records exact tested revision/results.

## Current boundaries

Reuse canonical household/family/head/member IDs, resident-card QR and private vulnerability source. `other_families` summaries never count as canonical arrivals. QR lookup returns arrival/admission false. Unapproved `ID_QR_APPROVED=false` returns503; explicit staff manual identity/physical attestation remains separate. No household pass or fictional centre authority.

Runtime `evacuationAuthority` defaults to unavailable503 before counter/member/draft-consumption/ledger/audit commit. No config flag enables synthetic authority. createDeps rejects an override outside NODE_ENV=test. The success-capable adapter is only in `test/evacuation-fixtures.ts`, marked `test_only`; its synthetic policy is not an LGU safety decision. Relief linkage is always unavailable; recorded assistance/request never proves stock issue, relief delivery or grants staff authority.

Concrete S05 dependency: workspace `design-memory/section-reports/S05/web/S06-DEPENDENCY-AUDIT.md`, accepted local intakec3e0609/mapb203962. Manual/bulk provenance is intended; external GIS is not an inferred prerequisite. Need authoritative centre/room IDs, person capacities/revisions/currentness, room accessibility/needs policy, readiness/expiry/admission/exception rules, reservation expiry/receiving ownership and in-transit recovery from the identified LGU/MDRRMO/centre/safety/accessibility authorities. Legacy sample/manual occupancy cannot supply this. No BE-S05/split gate expansion.

## Current authorization

Staff require Sakuna / **Evacuee monitoring** and View, plus named action:

| Action | Scope |
| --- | --- |
| Register evacuees | identity/QR lookup and registry |
| Manage evacuation | own drafts/physical confirmation, arrival/reserve/depart/cancel/checkout |
| Receive evacuation | own receipt drafts/confirmation and actual receipt |
| Record evacuee assistance | assistance/follow-up |
| View evacuee needs | private vulnerability and private assistance note |

Historical role defaults do not inherit the new capabilities. Explicit evacuation_office_access assigns offices and receiving-centre IDs without granting actions. Actual Super Admin assigns access. Both recorded/current canonical barangay scope and registry office are required. The authority assertScope port checks every current/historical centre reference before detail/history/UUID recovery and before registry pagination, including cancelled/finished transfers and checked-out placements. Revoked centre scope withholds original results. Unavailable authority returns503 for private historical centre results; empty identity-only registries remain usable independently. Physical attestation/actions forbid viewing-as; actual receiver additionally needs destination assignment. The apply port rechecks every affected centre/room, including unchanged source placements, current versions/needs and positive capacity/accessibility/readiness.

Private notes require the needs grant to write/replay and are redacted in history/lists otherwise. Common audit omits QR bytes/private medical data. Own-family routes require exact current canonical owner, active session/nonblocked account, allowlist only current own members and explicitly citizen-safe assistance summaries; no private notes/actors/other residents. Linked account references do not grant access to another family's data. Responses are private/no-store.

## HTTP routes under /api/v1

| Method and route | Contract |
| --- | --- |
| GET /staff/evacuation-context | current assignment/dependency state |
| PUT /staff/evacuation-office-access/:staffProfileId | actual Super Admin; expected access version0 if absent, office_ids/receiving_centre_ids |
| GET /staff/evacuation-family-identities/:canonicalFamilyId?office_id=UUID | scoped current identity and fingerprint, no arrival |
| POST /staff/evacuation-qr-lookup | token + office_id; current card checks, no QR bytes retained |
| POST /staff/evacuation-families | client_uuid,family_id,office_id; identity registry only, empty stays |
| GET /staff/evacuation-families | scoped paged bundles |
| GET /staff/evacuation-families/:id | current scoped bundle/private needs field grant |
| GET /staff/evacuation-families/:id/history | immutable scoped history; physical destination/follow-up retained |
| POST /staff/evacuation-families/:id/drafts | own durable selected-member draft |
| GET, PUT /staff/evacuation-drafts/:id | own draft; edit/revert clears attestation |
| POST /staff/evacuation-drafts/:id/confirm | actual staff physical attestation,120second expiry |
| POST /staff/evacuation-families/:id/arrive, /depart, /receive, /checkout | atomic physical action; default503 |
| POST /staff/evacuation-families/:id/transfers, /cancel-transfer | reservation/pre-departure cancellation; default503 |
| GET, POST /staff/evacuation-families/:id/assistance | provider/time/follow-up, separate safe summary/private note |
| GET /staff/evacuation-assistance/:id/history | original follow-up revisions with current private-field redaction |
| POST /staff/evacuation-assistance/:id/complete | expected assistance version + completion source |
| GET /staff/evacuation-families/:id/assistance-requests | scoped requests, no admission authority |
| GET /citizen/own-evacuation | fresh allowlisted own-family state; version0/empty if not yet registered |
| GET /citizen/own-evacuation/history | paged own current members only |
| POST /citizen/own-evacuation/assistance-requests | client_uuid/request; existing registry required;3new/minute |

Paging uses `limit` default25/max50 and opaque cursor. Narrow local scope bounds are explicit409, not silent truncation. Registry and physical actions return `{snapshot,current}`: original immutable result and fresh bundle. Draft/assistance replay returns original result; re-read current draft/detail before acting.

## Payloads and retry behavior

Draft create: `{client_uuid,expected_version:<aggregate>,fields:{purpose:'arrival'|'departure'|'receipt',member_ids:[UUID],placement:{centre_id,room_id}|null,transfer_id:UUID|null,destination,follow_up}}`. Edit uses **draft** expected_version. Every edit increments server selection_revision, including a revert, and clears confirmation.

Confirm: `{client_uuid,expected_version:<draft>,physical_confirmed:true,identity:{kind:'manual',source:'recorded actual identity source'}|{kind:'resident_qr',token:'current signed token'}}`. Server stores manual evidence as manual, never fabricated verified QR; no QR bytes retained. Confirmation binds actual actor/family/members/purpose/aggregate version/selection revision/current identity fingerprint/needs revision and120second expiry; single-use consumption joins successful transaction. Attestation/QR is not independent proof of physical truth or a receiving actor.

Physical action: `{client_uuid,expected_version:<aggregate>,draft_id,centre_versions:{[centreUUID]:<authority version>}}`. Reserve adds new transfer_id/member_ids/destination instead of draft_id. Cancel uses transfer_id instead of draft_id. Transfer IDs cannot be reused; departure/receipt selected IDs must exactly match reservation. Same-centre room moves and post-departure cancel-to-return are rejected pending explicit policy.

Assistance: `{client_uuid,expected_version:<aggregate>,fields:{kind,provider,occurred_at:<ISO offset>,follow_up,citizen_summary,private_note}}`; future performed time rejected. Complete: `{client_uuid,expected_version:<assistance>,source}`. A human recorded provider is not independently verified delivery.

Unique ledger `(actual actor_user_id,client_uuid)` binds route/acting role/payload/family. Same successful request returns original result; changed route/payload/family409. Authorization is checked before replay. Failed transaction has no success ledger; preserve drafts and recheck current versions before corrected retry. Successful staff command appends exactly one audit; UUID/no-change ACL replay none; domain history separate.

## Atomicity, identity and source currentness

One physical state per member and canonical linked-account identity across different family-member aliases. Active member deletion/reparent/unlink is blocked at repository wiring until checkout/reconciliation. Name/address/needs corrections invalidate confirmation through source versions. Source fingerprint includes monotonic versions so edit/revert cannot revive earlier confirmation.

Arrival adds selected persons; reservation changes destination reserved only; departure releases source present while preserving reservation; actual authorized receipt converts reserved into destination present; pre-departure cancel releases reserved without movement. Checkout reconciles selected members/rooms and keeps remaining family members present. Present family count is distinct physically present families per centre; transit/reservations never count as occupancy. Pure count helper is implemented; no operational centre counter read is fabricated while S05 is unavailable.

One transaction includes authority scope/currentness/counters, aggregate/member locks, confirmation consumption, immutable history, command result and audit. Local memory/file store serializes competing requests and checks aggregate/draft/centre versions. Test synthetic post-counter fault proves rollback. Fresh OS process proves local reopen and preserved UUID results: unavailable centre scope initially withholds private recovery503; restoring the test-only scope adapter allows the original authorized result to be recovered. A remote authority needs an accepted reservation/outbox protocol; HTTP200 cannot join a local transaction. No distributed/power-loss/production guarantee.

Errors:401 missing/disabled auth;403 current named action/office/barangay/private-field/actual-receiver denial;404 absent/inaccessible own draft/family;409 stale version/source/confirmation, duplicate active identity, UUID mismatch or transition;422 invalid/noncurrent QR;429 request rate;503 authority dependency. Clients preserve input, compare snapshot/current, honor server expiry, and explicitly reload/retry. Never present503 as successful placement, queue or delivery.

## Additive setup and validation

New collections: evacuation_families, evacuation_members (unique member_id/identity_key), evacuation_drafts, evacuation_commands, evacuation_history, evacuation_assistance, evacuation_assistance_history, evacuation_requests, evacuation_office_access. JSON files materialize on use; no old row rewrite/reset/real centre seed. No SQL adapter exists; future SQL must preserve uniqueness, scoped indexes, isolation/rollback. Never open an already locked data directory from another process.

Privacy ZIP adds allowlisted evacuation.json, excluding raw drafts/commands/private needs/notes/other residents. Erasure records evacuation accountability retention (including linked person locks) and keeps required profile; no complete erasure claim. No sweep deletes active placement/history.

Reproduce with cached `npm ci --offline --ignore-scripts --no-audit --no-fund`, then `TEST_CONCURRENCY=1; npm run check`. Windows sandbox temp rename/loopback restrictions may require approved isolated execution. Focused files: evacuees.test, evacuees-http.test, evacuees-persistence.test, evacuees-identity.test, evacuees-transitions.test, audit-coverage.test. Tests create/close their own synthetic memory/file data and ephemeral127.0.0.1:0 listener; no3003/3004/shared fixture writes. Actual HTTP staff write/own-citizen fresh read is separate from app.inject tests; neither is browser/native paired UI proof.

An eventual integration runtime needs own port/data/uploads/CORS, accepted S05 adapter and canonical provenance; test adapter cannot replace them. No persistent S06 runtime launched. Full readiness is held for the concrete S05 authority dependency, then exact web/mobile integration/refresh/reload evidence, renewed visible UI review and final QA fix/retest. Developer tests do not constitute UI or QA acceptance.
