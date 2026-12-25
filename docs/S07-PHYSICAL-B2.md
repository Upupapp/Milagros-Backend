# S07 physical distribution B2

Local synthetic integration only. Contract `S07-RELIEF-PHYSICAL-1` implements one approved item, one selected lot and the complete approved quantity. Source contract: `src/modules/relief-physical/schemas.ts`. The frozen external R2 staff and R4 own-history agreements remain the integration authority. This document does not establish QA acceptance.

## Prerequisites and local setup

Use Node 22 and the repository dependencies. Run the local API with a fresh explicitly owned synthetic file data directory and upload directory; do not copy or reset a B1 cohort. Configure the existing `DATA_ADAPTER=file`, `DATA_DIR`, `UPLOADS_DIR` and local server port using the repository configuration. Coordinate port 3397 and any heavy build/test window before starting a shared integration server. No cloud database, provider or deployment is needed.

The normal setup sequence is executable in `test/relief-physical-fixtures.ts`: verified canonical family; actual staff programme View/Approve and relief action grants; current programme or overall assignment; explicit programme office and warehouse access; normal item/cycle/warehouse with sourced unexpired provenance; normal lot and explicit opening declaration; published explicit physical policy; normal intake submission, assessment, mapping, complete coverage review and manual approval. Publication must explicitly choose reservation lifetime, stock expiry, actor separation, delivery and receipt rules. An unknown opening is unavailable stock, never zero or an implicit opening.

No migration or destructive backfill is required. The existing collection adapter registers `reliefPhysicalStates` and `reliefPhysicalCommands` with unique intake and actor/UUID indexes. Records are created on the first normal physical command. Existing B1 approval and allocation timestamps are preserved; old records do not acquire inferred physical events. New stock ledger read kinds are `stock_reserve`, `stock_unreserve` and `stock_release`; stock opening/receiving command contracts retain their existing two kinds.

## Normal endpoints

All paths below have the `/api/v1` prefix and actual staff bearer authentication. Current context is `GET /staff/relief-operations/{intake_id}/physical?contract=S07-RELIEF-PHYSICAL-1`. It returns immutable approval separately from the live claim, current physical state, explicit recipient choices, permissions, exact versions and binding.

`GET /staff/relief-operations/{intake_id}/stock-options?contract=S07-RELIEF-STOCK-OPTIONS-1&program_key=...&item_id=...` supplies complete scoped pages. Keep the binding and page selection together; a changed generation gives 409 and requires an explicit complete refresh. Read operations perform no expiry or other stock mutation.

An approval goes with the family it was given to (R3, 25 Dec 2026). A newborn added to the household record, or an address or a member's details corrected, leaves `approved.source_status` `current`; people added since are not in `recipients`. It becomes `changed` when the head has another name, when someone counted at the approval is no longer in the household record, when the account is no longer verified, or when someone added since has a pack or a paper record of their own in the program. An approval from before 25 Dec 2026 also changes with any other edit of the head's own record.

Seven POST suffixes under `/staff/relief-operations/{intake_id}`:

| Suffix | Effect |
| --- | --- |
| `reservations` | Hold the entire approved quantity in one explicitly selected current lot. |
| `pre-release-cancellations` | End the whole entitlement before release; free an active hold once. |
| `reservation-expiries` | Explicitly free a server-due duration hold; retain approved allocation. |
| `releases` | Attest actual issue; reduce both held and on-hand quantity. |
| `deliveries` | Attest actual delivery; no lot change. |
| `receipts` | Record actual canonical recipient and complete usable/damaged/missing reconciliation. |
| `variance-resolutions` | Acknowledge assigned follow-up without stock change. |

Every write includes contract, fresh client UUID and attempt ID, expected intake/operation/claim/physical/decision versions, and the exact current binding. Include the action-specific references and evidence in the strict schema. Never reconstruct a binding or silently change a posted body. `reserveBody`, `releaseBody`, `receiveBody` and the route tests provide executable request examples using current normal GET results. Unknown fields, absent references and invalid decimal quantities fail closed.

## Recovery and state

A success contains `original` and separately authorized `current`. Original includes the full canonical request hash, actor, target, before/after versions, event state and stock effect. Retain it unchanged. Each committed command advances physical and operation versions. Intake and live claim versions advance only when their rows change; delivery leaves the claim released and variance acknowledgement leaves intake/claim versions unchanged. Claim `recorded_at` always remains the approval allocation time.

Recover using `GET /staff/relief-physical-commands/{client_uuid}?contract=S07-RELIEF-PHYSICAL-1` with the original actual actor. Exact same-body POST retry returns one immutable original plus fresh current context. A conflicting body or cross-command UUID collision gives 409 without noncommit proof. GET 404 `PHYSICAL_COMMAND_UNRESOLVED` leaves the pending identity unresolved. Never automatically retry an uncertain POST or treat failed GET as proof of noncommit. First-dispatch rejection proof, when present, is bound to exact actor, target, UUID, attempt, kind and request hash. A persistence failure has no definite rejection proof.

Authorized event history is `GET /staff/relief-operations/{intake_id}/physical-history?contract=S07-RELIEF-PHYSICAL-1`; current and historical programme, office, warehouse and geography permissions apply. Revocation clears private recovery access. View-as cannot perform or produce definite physical command proofs. Administrator status does not bypass explicit warehouse access or published actor separation.

## Citizen projections

Existing own contracts remain owner-only: `S07-OWN-RELIEF-1` on `/citizen/relief-intakes/{id}` and `S07-OWN-RELIEF-2` on `/citizen/relief-tracking/{id}`. Both expose only whitelisted actual quantities. Received equals usable plus damaged, excluding missing. R4 adds committed `reservation_expired` history with the freed hold quantity; it never repeats approval. Cancellation displays its actual safe citizen reason. Receipt variance and acknowledgement advance public tracking without inventing stock return or replacement.

There is no split, substitution, automatic expiry worker, automatic return, replacement, provider fallback or policy default. Frontend/mobile must still complete actual fresh-cohort integration, renew visible UI review and submit the single integrated scope to independent QA.
