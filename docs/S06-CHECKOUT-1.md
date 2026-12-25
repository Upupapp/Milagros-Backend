# S06 normal selected-member checkout

Normal-only staff contract `S06-CHECKOUT-1` and citizen `S06-OWN-STAY-2`. Implements the separately accepted coded checkout design; transfer and generic physical authority remain unavailable. Arrival's accepted parent4f0473a and its cohorts are unchanged.

## Routes

All paths under `/api/v1`, all responses no-store. GET staff routes require `?contract=S06-CHECKOUT-1`.

- GET `/staff/normal-checkout/context`
- GET `/staff/normal-checkout/families/:id`
- GET `/staff/normal-checkout/families/:id/source-options?contract=S06-CHECKOUT-1&member_ids=UUID[,UUID]`
- POST `/staff/normal-checkout/drafts`
- POST `/staff/normal-checkout/confirmations`
- POST `/staff/normal-checkout/checkouts`
- GET `/staff/normal-checkout/commands/:uuid`
- GET `/citizen/own-evacuation/stay-status?contract=S06-OWN-STAY-2`

Zod request/response schemas live in `src/modules/normal-checkout/schemas.ts`; exported OpenAPI documents operation IDs and error responses. Staff IDs and versions come from current/options, not fabricated client counts. Selection is one family's nonempty present subset in one recorded room. Never use a destination picker to replace its source room.

## Deliberate write flow

1. GET current and source-options. Current/options carry `counters`, `counter_reads`, `counters_complete`; unavailable means null binding/result, never zero. Available selection contains identity/stay fingerprints and all affected exact counter ID/generation/version/population hashes. Archived room identity stays readonly and requires an independently reconciled established counter.
2. Save with `{contract,client_uuid,attempt_id,aggregate_id,expected_version,draft_id:null,expected_draft_version:0,selection,departure}`. Each departure note is either `{status:'recorded',detail:'trimmed text'}` (1..2000 code points) or `{status:'not_known_or_not_provided',detail:null}`. Both choices required; no defaults or address/contact requirement. `departure` fields: `reported_destination`, `follow_up_note`. Notes are private to staff, not verified destination or transfer proof. Underlying reusable generic draft stores a pointer phrase; typed checkout metadata retains actual choices and receipt/history retains appropriate private details.
3. Confirm using returned draft ID/version/hash and `{physical_confirmed:true,manual_source:'actual deliberate departure attestation'}` plus new command key. Confirmation expires after120seconds. It binds actual actor/family/members/purpose/aggregate version/**selection_revision**, not draft row version. Selection hash includes namespace, exact source selection and private departure choices using canonical sorted-key JSON.
4. Execute using `{contract,client_uuid,attempt_id,aggregate_id,expected_version,draft_id,expected_draft_version,confirmation_id,selection_hash}`. Use confirmed returned row version. Save/edit/confirm do not change presence/counters. Checkout consumes draft and publishes all state/counter/history/receipt effects atomically.

Create draft version1/selectionrevision1; edit advances both and clears confirmation; confirm advances row version only; checkout advances row version once, aggregate once and every affected counter once, generation fixed. Original.selection aggregate version is pre-command; Original.aggregate_version/draft_version are post-command. Save/confirm original counter_results empty; checkout original includes all post-counters. Later GET/replay returns identical original and independently fresh current, with current actor/action/office/source scope rechecked.

## Exit reconciliation

Requires actual staff, active session, Manage evacuation, current office/source/full population scope, canonical identity/projections/index and trustworthy established counters. `openingBasis(...,exit=true)` reuses the full indexed population calculation, counts exactly the rooms of the established counter (one archived since stays in, one added to the setup since waits for the next approval; 25 Dec 2026) and skips profile/config admission rebinding. No decision/approval/expiry/readiness/capacity admission blocker is evaluated for exit. Unknown recorded room/counter or mismatched population/index fails reconciliation; no generation replacement, override or assumed occupancy. Safe blocker: record needs reconciliation/contact coordinator; this does not mean people must remain.

Canonical checkout marks selected stays departed with null placement. Persons decrement by selected count. Room/centre distinct-family counts change only after the last same-family person in the corresponding scope. Other stays/reservations are retained. All affected centres update full population hashes, including unchanged numerical counts in another centre. Transaction rollback leaves all states/counters/draft/receipt untouched. Final current active set may be completely empty with unavailable checkout; original post-counters remain historical and do not create new current-counter permission.

A departed stay of someone since removed from the household neither blocks the exit of the others nor is in the `current` answer (see "Someone who left a center" in `S06-NORMAL-ARRIVAL-1.md`). A present or in-transit stay of someone who isn't in the family still needs reconciliation.

## Ambiguity and errors

Existing envelope `{error:{code,message,details?}}`. First definite precommit400/403/404/409/422 may attach proof at `error.details.rejection`, preserving underlying details at `error.details.reason`. Match checkout namespace, UUID/attempt/kind/actual user/person/request_hash and first never-uncertain dispatch. Missing/invalid proof, no response,401/5xx or unknown recovery404 never establishes nonexecution. Keep pending and GET exact UUID only; no automatic POST retry or replacement UUID. Known conflicting UUIDs have no rejection proof. Typical codes: CHECKOUT_SELECTION_CHANGED, CHECKOUT_DRAFT_CHANGED, CHECKOUT_RECONCILIATION_REQUIRED, CHECKOUT_CONFIRMATION_REQUIRED/EXPIRED, CHECKOUT_COMMAND_UNRESOLVED, IDEMPOTENCY_CONFLICT. Structured safe reasons carry code/source/detail.

## Citizen compatibility

Stay2 retains complete canonical roster and bounded complete arrive/checkout timeline. Departed is a recorded stay with null current centre; never-recorded is distinct; final checkout does not delete registration. Historical checkout centre is explicitly `checked_out_from`, not a current placement. Current centre labels use current_lookup; typed immutable recorded snapshot is available for checkout historical fallback. Missing/inconsistent provenance fails closed. No room/notes/destination/followup/actor/needs/counter data reaches citizen response.

After durable checkout history, old `S06-OWN-ARRIVAL-1` returns426 EVAC_CLIENT_UPDATE_REQUIRED, including after later re-arrival. Own safe assistance, requests and UUID recovery remain independent. No automatic source migration/receipt backfill is performed.

## Setup and integration ownership

Two additive lazy collections: `normal_checkout_commands` and `normal_checkout_drafts`, with UUID/aggregate/actor indexes. Existing collection rows are not rewritten or seeded into physical presence. No external database migration/provider/server/deployment is required for local file/memory adapters. Existing opening counter generation must be independently trustworthy.

For later paired integration, use the committed generic `scripts/prepare-normal-arrival.ts` ONLY on a NEW owned data root under this isolated checkout with an independently reviewed finite manifest, source/pin guards and strict private ACLs. It creates normal profile/config/roles/household setup, not declarations/counters/registry/physical stays. Reverify actual collection metadata (now172 names), auth roles, fixture creation pins, baseline copies and five private key equality in memory; never publish key bytes/digests. Do not reopen/reseed/replay accepted arrival or retired owner/QA roots.

Web's source-only PAIRED-VERIFICATION-PROPOSAL plans normal setup17 successful domain writes, then checkout partial/lastroom/lastfamily9 plus edit/reconfirm2 and fresh expected stale409, for29attempts/28successes overall. Recheck that budget against exact integrated clients before execution. Include one genuine captured200→sanitized502 controlled interruption with exact UUID GET/reload, citizen Stay2/V1boundary/aid+2requests and same-store closed restart conservation. All normal registered eight job schedules need own interval/key/time bounds; establish finite role/device/auth/logout and cleanup budgets and exclude old claims. Actual API/cohort work remains pending a separate fresh finite plan and both client integration; tested source readiness is not QA acceptance or production authorization.
