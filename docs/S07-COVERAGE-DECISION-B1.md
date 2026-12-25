# S07 B1 — shared coverage and manual decisions

Implementation scope: `BE-S07-COVERAGE-DECISION-B1-01`, on `codex/s07-coverage-decision-b1`, based on accepted A `bfbbc7878c8d3a1a4eac84f62ea933e7d09125c4`. Normal S05/S06 dependencies come from locally available accepted source `c2ec438563a8a4447ae8949cbccc6c2d2828b80e`. This is an isolated candidate. Its readiness evidence and final revision are recorded under `design-memory/section-reports/S07/backend/normal-distribution-v1/` in the parent workspace.

Approval allocates coverage. It creates no stock reservation, issue, delivery or receipt. S07 physical APIs remain a separate required slice. The imported normal arrival/checkout/transfer APIs concern S06 evacuation placement, rather than relief stock. Existing local-reference/test-only relief execution does not become an operational S07 provider.

## API contracts

All paths below have `/api/v1` prefix. Every GET requires its matching `contract` query. Runtime Zod schemas are in `src/modules/relief-coverage/schemas.ts` and `own.ts`; the registered OpenAPI snapshot is `docs/openapi-v1.json`. Frozen proposal files V7, B1, R2, R3 and mapping recovery R1 remain unchanged outside this repository.

| Contract | Routes |
| --- | --- |
| `S07-RELIEF-COVERAGE-1` | GET `/staff/relief-operations/:intake_id/coverage-context`, `/coverage-sources`, `/coverage-entries`; POST `/coverage-entries`, `/coverage-entries/:entry_id/corrections`, `/coverage-reviews`; GET `/staff/relief-coverage-commands/:uuid` |
| `S07-RELIEF-DECISION-1` | GET/POST `/staff/relief-operations/:intake_id/decision`; GET `/staff/relief-decision-commands/:uuid` |
| `S07-RELIEF-MAPPING-RECOVERY-3` | GET `/staff/relief-mapping-command-tracking/:uuid` |
| `S07-OWN-RELIEF-2` | GET `/citizen/relief-tracking` and `/citizen/relief-tracking/:intake_id` |

A's mapping/rule endpoints retain their existing contracts. The new mapping recovery route returns the exact historical `S07-RELIEF-ASSESSMENT-2` original and an independently authorized full-stage current response. It never posts another mapping or inserts A's pre-decision evaluation into a later-stage response.

Coverage and decision writes require `under_review` (a waiting request whose next pack date has come reads so) or, for the appeal of a decline, `appeal_under_review`. An appeal can be declined again whatever changed since; approving it needs a current mapping and review. Reads/original recovery retain the actual later stage, with write capabilities false. Decision evaluation is null after a decision. An immutable decision keeps its original approved claim snapshot even after the separate live claim changes.

## Local integration setup

Use the normal local API with `AUTH_PROVIDER=mock`, `DATA_ADAPTER=file`, an explicitly new synthetic `DATA_DIR`, and the project's existing runtime. Start with `npm start`; select port3397 for the agreed paired-client build. Seed the fresh root once, and use `SEED_DEMO_ON_BOOT=false` on restart. Normal `/auth/sign-in` and `/auth/sign-out` are the actual integration authentication paths. Test-suite development helpers are not an integration setup shortcut.

Before a paired run, verify the exact compatible web/mobile source and build inventories, finite reviewed setup/command scope and expiry, root ownership/protection, unused claims and available ports. Preserve accepted A roots and previous failures. This document does not release an API/cohort startup or authorize replay of a consumed root.

1. Use normal household APIs to establish the citizen's canonical family. Keep the citizen's original need/programme intact.
2. Use current controller discovery `/staff/relief-access-targets/:person_id`; PUT access through its returned **profile UUID**, current ACL version and preserved arrays. Programme office IDs come from `/staff/damage-context` offices; directory offices belong to another namespace.
3. Assign an actual programme or overall Tulong binding. Assignment alone supplies no fine actions or office access. Necessary actions are Relief & logistics View/Approve relief and the mapped Tulong programme View/Approve. A nonempty private decision note additionally requires View relief notes; reads mask the note when that permission is absent.
4. Configure current sourced item/cycle references and publish an explicit rule through A. Create/submit the citizen need, start assessment and map the programme/item. No default synthetic quantity represents an LGU policy endorsement.
5. Read B coverage and every source/entry page. Record supported register facts/corrections, reconcile known operational records, then submit the complete source/version inventory with its hash, current generation, identity, versions and an explicit review reference/result.
6. Read B `/decision` for the actual current eligibility evaluation. A's evaluation endpoint remains its accepted partial/unknown contract. Approve only with the returned eligible binding and exact mapped line, or explicitly decline with a safe reason. Re-read citizen V1/V2, then recover exact originals without replay.

Relevant S06 source history additionally requires current explicit evacuation office scope (every office for the Super Admin, as in Evacuee monitoring) and geographical access. Creating or changing normal centre/readiness/arrival/checkout/transfer data requires those services' existing separate actions/assignments. Coverage review supplies none of those permissions.

## Source authority and reconciliation

Canonical membership keys follow linked resident accounts, rather than only a current family row. Normal S06 history records persistent member lineage from registration, including departed aliases. Draft/attestation history can reuse an aggregate version, so completeness checks use a separate committed history count as well as complete aggregate-version/state lineage. Missing legacy anchors/index/history, synthetic wiring, legacy unclassified allocations or inaccessible historical geography cannot be waived by a review checkbox.

The required inventory contains normal family/membership/centre history, explicit reviewed family/centre registers, actual recorded S06 assistance and existing structured B1 claims. Known claims are read-only authoritative sources and already count toward the published repeat/cap rule. Do not copy a claim into a register fact. Existing records require `reconciled_records`, rather than a no-records assertion.

S06 free-text assistance has no authoritative item/unit/quantity. It is never silently converted into stock or a relief quantity. To reconcile a matching record, choose a returned reviewed family/centre register, use the actual S06 source's `reference` as `external_record_key`, enter its displayed occurrence to the form's one-second precision, and supply explicit evidenced quantity/unit/reference. The server assigns the canonical assistance key. Review remains disabled until every required recorded assistance source is reconciled. Help that was none of the program's item (clothes, medicine) is matched the same way with quantity `0` (R1, 25 Dec 2026): the record is reconciled and counts for nothing. Only a recorded S06 assistance is matched with 0; any other fact needs a positive quantity (400 `RELIEF_QUANTITY`). Unresolvable untyped history remains pending; inventing a positive quantity is not a resolution.

For a returned operational record, the server validates interval membership using that actual record's precise timestamp while preserving an explicitly entered whole-second timestamp in the fact/receipt. This supports an event in a cycle's opening millisecond interval without inventing an earlier event. Arbitrary fractional timestamps and unlinked events do not receive that precision allowance. Void evidence validates its current provenance interval, without requiring the old immutable event to move into a newly edited interval.

An example quantity is `"0.125"` with `{ "unit_code":"kg", "precision":3, "item_version":1 }`. This is a synthetic exact-decimal example. No rounding, conversion, default grant or official quantity policy is implied. `effective_at` is explicit and distinct from occurrence/server time; it must belong to the evidence source interval. New/replace facts cannot edit an authoritative-system source. Void evidence may reference a current authoritative source, but only changes the mistaken register fact, never the actual operational record or an existing claim.

Correction creates a new immutable entry/tombstone. Its original's `target_entry_id` identifies the old row; `entry_id` identifies the new result. Previous stored rows are unchanged; superseded state is derived. Cross-register copies can share only a returned canonical assistance key. Conflicting evidence, stale source revisions and incompatible current units must be resolved explicitly. Superseded/void historical units do not prevent a correctly evidenced repair.

Sources/entries default to10 and allow at most20 per page. The complete bounded inventory is computed before paging. Cursors bind actor, scope, generation and page kind. A stale/foreign generation yields409 `COVERAGE_CURSOR_CHANGED`; malformed cursors yield400. Coverage writes advance an explicit scope generation sequence and operation version. Scope/system snapshot revisions are positive safe numeric fingerprints compared for equality; intake/operation, immutable correction/review chains and public tracking revisions have their own version semantics.

The local implementation refuses oversized source/history/member/programme-claim queries above500 records with503 rather than claiming truncated completeness. Legacy histories without trustworthy original membership are deliberately not auto-backfilled. These limits and pending source reconciliation must remain visible during integration; they are not production-scale certification.

## Persistence, authorization and concurrency

New additive collections are `relief_coverage_scopes`, `relief_coverage_entries`, `relief_coverage_entry_members`, `relief_coverage_reviews`, `relief_coverage_commands`, `relief_coverage_claims`, `relief_coverage_claim_members`, `relief_decisions`, `relief_tracking_revisions`, `evacuation_coverage_heads` and `evacuation_coverage_members`. The source dependency closure also registers the existing normal centre/configuration/original/readiness/arrival/checkout/transfer collections and indexes. The file adapter creates them through normal writes; no SQL migration or data reset is required.

Indexes and uniqueness are declared in `src/data/collections.ts`: actor/UUID command identity, scope keys, intake/decision and intake/claim uniqueness, and canonical member/programme/cycle/item references for shared facts/claims. Original and current source geography/office access are rechecked on recovery and known POST replay. Existing A/intake/stock/review command namespaces reject collisions with new B commands.

All decision, claim/member index, intake/history, public revision, operation, original and audit writes share the memory/file store transaction. Its serialized writer prevents concurrent related intakes from double allocating. Failure rolls back the entire transaction. Programme filing/slot reads include normal claims, so legacy Tulong filing cannot allocate a second application by ignoring a B approval. Approval itself does not touch lots or the stock ledger.

The public tracking revision is a separate monotonic durable counter, starting at1 for a new draft. Current public writes advance it atomically. Future physical/variance-only writers must use the same counter and provide their real safe events/quantities. GET never increments it. Legacy A rows use their durable positive intake revision as a read-only baseline until an actual public write. V2 uses the recorded original programme label, avoiding an unrelated live catalogue rename silently changing that public projection. No physical event/zero/receipt breakdown is inferred from approval. Citizen responses omit actor, assignment, private note, source, warehouse and lot details.

Synthetic runtime flags `SYNTHETIC_ARRIVAL`, `SYNTHETIC_CHECKOUT`, `EVAC_PLANNING_SYNTHETIC` and `CENTRE_REVIEW_SYNTHETIC` accept only false in this normal candidate. Collision/exclusion marker collections do not enable their old execution routes. No real provider, deployment, external CI or destructive migration is included.

## Recovery and evidence

Unknown or foreign decision lookup returns404 `DECISION_COMMAND_UNRESOLVED`; coverage uses `COVERAGE_COMMAND_UNRESOLVED`. Neither GET supplies rejection proof. First-dispatch definite400/403/404/409/422 errors may carry an actor/UUID/attempt/target-bound canonical actual-body `rejected_no_commit` proof only when no command with that UUID resolved. Known UUID conflicts, authentication failures, GET absence, timeouts and persistence5xx are uncertain; retain pending identity and use original GET, never automatic POST redispatch.

Run `npm run check` and `npm run bench`. Focused evidence covers source integration, immutable corrections, complete source review, shared family/person competition, actual normal S06 assistance reconciliation, private notes/own projections, canonical namespace proofs and rollback. The restart test uses a fresh OS process and normal HTTP originals. Later-stage boundary fixtures explicitly test truthful reads/null quantities; they do not implement or certify S07 reservation, release, delivery or verified receipt/variance.

The parent readiness packet records exact source/build pins, commands, passed checks, retained failed iterations and current UI/QA gates. Backend implementation/tests alone do not grant UI acceptance, integrated QA acceptance, mainline integration, native certification or production authorization.

Canonical coverage retains opaque member/account alias edges transactionally with normal household link, unlink and removal. Indexed bounded traversal follows explicit recorded links only; unrelated accounts cannot inherit claims. Multiple historical account links for one member block approval pending identity reconciliation. Alias changes invalidate coverage review generations; historical claim snapshots stay immutable. The additive canonical_member_aliases collection has unique member/account pairs and indexes in both directions. Existing current links are read without backfill; no inferred historical links or production migration is included.

When a published programme configures a minimum or maximum age, B1 evaluation additionally requires a valid calendar birth date for the current canonical applicant. Missing, malformed, impossible or future birth dates return needs_verification with APPLICANT_AGE_VERIFICATION_REQUIRED, null binding and disabled approval. Staff must verify/correct the existing canonical profile; no default date/age is inferred. Programmes without an age constraint retain their unconstrained behavior. Approval recomputes the current source and cannot use an earlier positive binding after a birth-date or programme change. This is an eligibility-evidence correction; no schema, migration or physical API is added.

Published annual recipient limits compare normal claim timestamps in the Manila calendar year, consistently with the current clock and existing programme application timestamps. A claim recorded on UTC31 December after Manila midnight counts in the new Manila year across distinct cycles; an actual previous Manila-year claim is handled by the published annual policy. Original timestamps/claims remain unchanged.
