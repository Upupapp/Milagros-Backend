# Historical BE-S06 foundation at9236688 — superseded

This is the historical internal-only9236688 checkpoint. For the implemented API1.7.0/S06-1 contracts and current S05 operational dependency, use [be-s06-integration.md](be-s06-integration.md). Statements below about unimplemented HTTP/persistence refer exclusively to that earlier checkpoint.

2026-10-16. **Not integration ready. No enabled S06 endpoints or runtime.** Accepted screen inputs: web db504dbfce29309321f503e55ecc235292fecf71; mobile 76dfff3881b144f5201a8ac247db0fb7f2cc3525. Backend baseline 6c553ed886452a6e9c5ee589395743908adb5570, isolated branch codex/be-s06-evacuees. This document describes implemented internal rules and proposed boundaries, not an API acceptance or final S06 delivery.

## Existing source audit

- `residents/households.ts`: canonical household, family, head individual and family-member references already exist. Do not create a second resident identity table. Household `other_families` is a summary, not canonical registered individuals, and cannot inflate selected arrivals.
- `residentid/service.ts`, `ports/id-signer.ts`: signed resident-card number, generation and expiry exist. A resident QR is neither a household pass nor evidence of physical arrival. `ID_QR_APPROVED=false` is an explicit demo boundary. New internal resolver also rechecks current account verification/block, card status/generation/expiry and canonical family consistency; no household creation on lookup. Staff manual confirmation remains explicit, never fabricated QR success.
- `residents/vulnerability.ts`: existing private needs source and dependency revision, with invalidation/history, must be reused under field permissions. Do not copy medical text into public evacuation data or QR payloads.
- `sakuna/service.ts:227-316,488-505`: legacy centre total capacity and manually editable occupancy/sample seeds are not authoritative S05 room/readiness/admission contracts. No legacy centre/counter/schema changes in this foundation.
- Memory/file repositories expose transaction, optimistic version and unique-key primitives; these are available but **not wired to the S06 pure rules yet**. Passing a pure reducer does not demonstrate concurrency, atomic commit, persistence or sync.

S05 owner evidence: `design-memory/section-reports/S05/web/S06-DEPENDENCY-AUDIT.md` in workspace. Accepted local S05 intake c3e0609cdf3a09fd5b30e4d75935fa08bdef0299 / map b203962d61c86fce87c37554ba2224683ba98318 contain local profile/review/import contracts, not operational authority. Manual/CSV provenance is the intended data source; external GIS is not assumed as a prerequisite. No BE-S05 or split-gate expansion.

## Implemented internal foundation

`modules/evacuees/identity.ts` resolves current canonical member IDs and a SHA256 dependency fingerprint containing monotonic source versions. QR identity lookup explicitly returns `arrival_confirmed:false, admission_authorized:false`. Current blocked account or inconsistent household links fail closed. These are internal functions, **not authenticated endpoints**; caller must establish staff scope or exact own-account relationship before returning data, and re-resolve inside mutation transactions.

`modules/evacuees/transitions.ts` validates current member/transfer states and returns an immutable new state plus per-room present/reserved deltas:

| Event | Source present | Destination present | Destination reserved |
| --- | --- | --- | --- |
| Physical selected-member arrival | +N at arrival room | — | — |
| Reserve transfer | unchanged | unchanged | +N |
| Depart reserved transfer | -N | unchanged | unchanged |
| Receive departed transfer with actual actor | unchanged | +N | -N |
| Cancel before departure | unchanged | unchanged | -N |
| Selected-member checkout | -N at each current room | — | — |

One member has one current state globally. An active transfer locks selected members against competing placement/checkout/transfer. Terminal transfer IDs cannot be reused through a new reserve call. Family counts derive from distinct physically present families per centre; reservations/transit never count as present persons. Partial arrivals and checkouts preserve remaining members. No cancellation after departure silently fabricates a return: explicit recovery policy is still required. Same-centre room moves are outside this cross-centre transfer model. Checkout requires destination and follow-up text.

Physical confirmation comparison binds server-issued token to actual actor, family, selected members, purpose, aggregate expected version, monotonic server draft revision and expiry. Selection edit/revert must increment server draft revision, so a former token cannot revive. **Durable draft/token issuance, single-use consumption, actor authorization and request ledger are not implemented by this helper.** Never trust a client-supplied token object as proof.

`ports/evacuation-authority.ts` proposes same-transaction S05 capacity/room/accessibility checks and counter application with expected centre versions and canonical needs revision. Default implementation throws503 `EVAC_CENTRE_AUTHORITY_UNAVAILABLE` before repository access. It is deliberately not registered in the container. No success-capable synthetic adapter is supplied. Any remote authority requires a separate durable reservation/outbox design; an HTTP200 is not an atomic commit.

## Proposed API boundary (not implemented or frozen)

| Scope | Proposed operation | Required enforcement |
| --- | --- | --- |
| Staff | scoped family identity/QR/manual lookup | current named action + office/centre/barangay scope; no arrival side effect; no broad resident search leak |
| Staff | list/detail/history | full record scope before pagination/direct read; sensitive-needs action controls fields; no unrestricted nested history |
| Staff | confirmation draft update/physical attestation | expected draft version; monotonic revision; current selection/source fingerprint; short server expiry; actual staff identity |
| Staff | arrive, reserve/depart/receive/cancel, checkout | UUID command ledger; aggregate and centre versions; current scope/needs/identity; fresh arrival/departure/receipt confirmation; capacity policy; one transaction; one staff audit |
| Staff | record assistance/follow-up | current action/scope; provider, performed time and follow-up; assistance is not relief issue/delivery proof; relief link unavailable until canonical dependency exists |
| Citizen | own-family current evacuation/history | exact current authenticated owner relationship; allowlisted fields only; no private needs/staff notes/unrelated residents; no-store; freshness/source version |
| Citizen | own assistance request | own-family only, UUID idempotency/rate bound; request only, never staff allocation/receive/checkout authority |

Permission names, routes and response DTOs must be frozen with owners before integration. Proposed errors:401 missing/revoked auth;403 denied/current scope;404 inaccessible or absent family;409 expected-version/UUID-reuse/active member/stale confirmation;422 invalid current QR;503 missing centre/relief dependency. Preserve user draft for conflict comparison; no success toast or automatic unsafe retry for503/409.

## Persistence/atomicity work still required

Proposed additive tables: current family evacuation aggregate; globally unique current member placement; transfer/reservation; actor+UUID command ledger with request hash and replay result; monotonic draft+single-use confirmation; append-only action history; assistance/follow-up/request. Reuse canonical identity and needs tables. No new live collections, migrations or seeds are activated in this foundation; no production/shared data changed.

Actual service must load current authorization before replay, so a revoked actor cannot recover private results. Same actor+UUID+same payload returns prior result; changed payload409. Check expected versions, canonical membership/needs/current capacity and consume attestation inside **one** transaction with placement/counter changes, command result, history and audit. Failed capacity/conflict must roll back every effect. Departure releases source present count while preserving destination reservation. Actual authorized destination actor/physical receipt required before receive. No `X-View-As` or claimed receiver ID may substitute for authenticated receiving identity. Track unknown/lost response via UUID recovery; never replay success as a new admission.

File/memory tests cannot establish distributed/power-loss production guarantees. Future database adapter needs uniqueness, transaction isolation and crash/restart/rollback evidence. Actual web + own-family second-client reads, counter reconciliation, access revocation, private projection and concurrent requests remain unverified.

## S05 decisions required from responsible authority

Canonical centre/room identity; authoritative person capacities and provenance/revision/currentness; room accessibility/features and current needs policy; operational readiness/expiry; positive/negative admission permission and authorized exception rules; reservation validity/expiry/receiving owner and in-transit recovery. Evidence from S05 owner names the LGU/MDRRMO/centre management, safety/engineering and accessibility/MSWDO decisions. Frontend local labels and manually entered totals cannot supply these decisions implicitly.

Until this contract is available, preserve unavailable admission. Continue independent scoped registry/assistance/service authorization/idempotency implementation and tests; do not announce complete integration readiness from this checkpoint. No shared S06 runtime, S03/S04 restart/reset, real centre seeds, deployment or destructive operation authorized here.
