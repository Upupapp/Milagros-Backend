# Opaque relief distribution lookup

`S07-RELIEF-QR-1` adds authenticated own presentation, explicit idempotent generation/replacement, original UUID recovery and staff resolution. It adds no eligibility, approval, stock distribution, identity verification, role grant or QR TTL. A QR is a lookup pointer; actual recipient verification and explicit normal physical actions remain required.

## Normal source setup

Use a new finite synthetic normal cohort, not an accepted/consumed datastore or copied keys. Create the ordinary own citizen household/intake, submit and start assigned assessment. The canonical account-owner recipient is the family's `head_individual_id` with identity key `account:<owner_account_id>`; no household member name or linked proxy is substituted. Current verified account/ownership and nonambiguous canonical aliases are required. Staff normal physical context exposes current approved recipient candidates; select the account-owner head explicitly and verify the actual person.

Reuse the normal published Tulong program/window and explicit program/overall staff assignment, Tulong View/Approve and Relief View/Approve relief. Assigned authorized manager configures/publishes explicit item/cycle/coverage/repeat/separation/expiry/receipt rules using existing APIs; no defaults are invented. Normal mapped intake, complete source coverage/review, eligible binding and separate explicit manual approval create the original allocation claim. Missing sources/legacy allocations remain needs-verification, never assumed empty. Use current versions/hashes from the existing normal GET context for every command.

Existing normal warehouse/item/lot and sourced opening/receive, explicit office/warehouse scope, reservation, release, optional configured delivery, receipt and original recovery are unchanged. See existing S07 rule/coverage/physical documents and their route schemas. QR generation is unavailable before the current approved mapped canonical owner-recipient binding exists. A camera fixture or canonical verification does not attest actual physical receipt.

## Endpoints and currentness

All paths below are under `/api/v1`; use existing auth sessions and no-store responses.

- GET `/citizen/own-relief-intakes/:id/distribution-reference?contract=S07-RELIEF-QR-1` never writes/mints. Available presentation includes current own request stage/version, program, verified-account-owner binding, staff-verification warning and opaque code. Unavailable pending requests have null code/reference and server capabilities/reasons. Stale/revoked records retain safe identity/version but code is null. Received/released stages remain truthful; reference availability does not reopen assistance.
- POST same own path: `{contract,client_uuid,expected_intake_version,replace_reference:null|{id,version}}`. New code is `MLG-RD1.<random UUIDv4>`, distinct from record/audit identity and every request/personal identifier. A matching current reference is reused; rotation requires explicit exact record/version. Old code becomes revoked. Generation is atomic and preserves existing relief UUID collision fencing. Result has immutable `original` metadata plus separately current presentation. It never changes intake stage/claim/stock.
- GET `/citizen/relief-distribution-reference-commands/:uuid?contract=S07-RELIEF-QR-1` recovers exact own original plus current presentation. Missing404 is not proof of nonexecution. Preserve pending UUID/body hash; do not mint a replacement/new UUID to clear uncertainty.
- POST `/staff/relief-distribution-references/resolve`: `{contract,reference:<RAM-only code>,expected_program_key,expected_cycle_id}`. Actual staff/module access, current program assignment/Tulong authority, original/current office/warehouse and full target scope are checked before target data or selected-program mismatch is disclosed. Resolve returns safe approved recipient, original claim state/current source status and independent existing physical capabilities. No new applicant eligibility calculation or double-counting of the request's own claim. Lookup writes one safe metadata audit row only; source/stock/claim/physical domains remain unchanged.

The code follows the approval (R3, 25 Dec 2026): a change of the household record that keeps `approved.source_status` `current` (see S07-PHYSICAL-B2.md), such as a newborn added, keeps the same code working.

Result precedence is received→already_received, released/delivery_recorded→already_released (receipt may still be allowed), cancelled/source blocker→blocked, missing current account-owner recipient→recipient_unresolved, otherwise matched. None selects/attests automatically. Obtain the normal current physical context/stock choices and deliberate staff confirmation before existing physical commands.

## QR-assisted physical commands

Existing release/receipt bodies accept optional `distribution_reference:{reference:<RAM-only code>,reference_version}`. QR client path must supply it. New execution validates live generation, binding, request/program/cycle and current canonical account-owner recipient inside the same UoW; receipt must select that recipient ID/fingerprint. Existing action, assignment, stock, original claim, expected versions/binding, occurrence, whole quantity and physical attestation remain. Manual commands are unchanged.

Exact committed-original replay occurs before the new guard, retaining historical success even after reference rotation. Recovery still requires current normal authority. It does not execute again or restore a revoked token. New attempts with revoked/stale code fail without stock/claim changes. Safe reference ID/version is attached to the existing single physical audit row; raw code is never persisted in physical original, pending body or audit. Existing command/request hashes cover the QR guard.

## Privacy, errors and storage

Raw QR/readable code stays in client RAM and authenticated body transport; never URL/query, analytics, routine journals, screenshots exported unredacted, or local persistent pending bodies. Current own redisplay and indexed resolution use protected server reference records. Audit ID is independent of token UUID and cannot reconstruct it. Existing pending metadata remains actor/UUID/intake/claim/hash only. In normal integration, decode actual compiled QR pixels and compare readable text in controlled transient memory; export only redacted outcome/fingerprint evidence.

400 malformed contract/body/version;422 invalid complete-code syntax; generic404 unknown/tampered well-formed or foreign/out-of-scope reference;401 session failure;403 missing global module/actual actor. Wrong selected program/cycle gives409 RELIEF_QR_PROGRAM_CYCLE_MISMATCH only after authorization. Authorized stale/revoked/version conflict gives409 RELIEF_QR_STALE/REVOKED/VERSION_CONFLICT. Incomplete canonical/claim/bounds gives503 SOURCE_UNAVAILABLE; known noneligible generation gives409 SOURCE_UNAVAILABLE and requires source correction, never defaults. Wrong bound receipt recipient gives422 RECIPIENT_UNRESOLVED. Existing physical/recovery rejection semantics remain; unknown/denied recovery never proves no commit.

Two additive indexed collections (`relief_distribution_references`, `relief_distribution_heads`) are created by existing local storage when used; no reset, data rewrite, SQL migration, dependency, external provider or additional key configuration. Original generation receipts reuse `relief_commands` with a distinct kind, preserving cross-namespace UUID fencing. Existing source limits/identity alias bounds apply. No extra policy quota, duration, separation or role-title privilege.

## Acceptance boundary

Backend tests are not compiled QR-flow or final QA acceptance. Fixed clients must show actual own QR/readable equality and staff capture/manual fallback→authenticated normal lookup→explicit existing release/receipt→own tracking synchronization, authorization/revocation/concurrency/uncertainty and ledger conservation. Preserve failed setup/committed receipts; continue unconsumed stages only. Actual UI review and ONE independent QA packet remain required. No production, official LGU policy, native device matrix or provider delivery claim.
