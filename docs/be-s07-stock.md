# S07-STOCK-1 normal staff stock recording

This implements the scoped staff inventory → explicit opening/usable receive → item ledger feature on top of ed0ad59. All integration quantities are generated test data, not LGU stock facts. Existing relief requests, entitlement, reservations, distribution, transfers, damage/quarantine intake and adjustment execution remain unavailable. No production/provider/deployment readiness is asserted.

## Normal API and semantics

- Existing GET `/api/v1/staff/relief-context` adds `inventory` capabilities, scoped warehouse/item selectors and separate stock-recording dependencies. Existing broad operational policy flags stay unavailable. Context/reference discovery is bounded at500 with explicit RELIEF_LOCAL_LIMIT rather than silent truncation.
- GET `/api/v1/staff/relief-inventory?warehouse_id=…&item_id=…&limit=…&cursor=…` gives scoped normal recorded rows and unit/expiry/opening/balance/reasons. Item is optional. Pages max50; current authorization applies before paging.
- Existing GET `/staff/relief-lots/:id/balance` retains legacy outer fields and adds `inventory` with the same stock projection. New clients use `inventory`; legacy operational availability does not authorize distribution.
- POST `/staff/relief-lots/:id/opening` accepts client_uuid, expected_version (lot), expected_item_version and fields quantity/source/reason/occurred_at. It records a one-time staff-declared count with immutable provenance, not a verification/approval assertion. Zero is allowed only by an explicit declaration. Unknown references remain null, never auto-zero. Existing counts/movements/reservations/quarantine cannot be reset by this command.
- POST `/staff/relief-lots/:id/receive` implements the previously unavailable endpoint: same client_uuid/expected_version/fields plus required expected_item_version. First supported path is positive exact quantity, damaged0, condition usable, into a batch that is not expired (since 25 Dec 2026 also one whose expiry is not known yet: its stock can't be held, given or moved until POST `/staff/relief-lots/:id/expiry` records it). Input source/provider and nonfuture occurred_at required. Unsupported inputs fail without effects. New clients must supply current unit revision; old incomplete receive bodies are rejected, not silently accepted with inferred units.
- GET `/staff/relief-stock-commands/:id` recovers only the authenticated actor's stock receipt after current actual-person/action/warehouse/item checks.
- GET `/staff/relief-items/:id/ledger?warehouse_id=…&lot_id=…&limit=…&cursor=…` gives immutable opening/receive rows. Lot optional; stable cursor order is server-created-at/id, not a claim of occurrence order when timestamps tie. Before/after lot versions establish each lot sequence.

Opening/receive and own recovery return `{original,current,server_time}`. Original is immutable, including actual actor, quantity/unit/item revision, movement ID, occurred/recorded times and before/after lot versions/counters. Current is a fresh authorized lot view and can advance. Receipt unit.item_version is exactly the accepted expected_item_version. Decimal arithmetic uses BigInt atoms; canonical receipt text uses fixed item precision (1.25 at precision3 →1.250). Reject excess precision, including extra trailing zeros. Preserve the ORIGINAL command body for retry; same UUID with numerically equal but differently spelled quantity conflicts.

The existing actor+UUID command registry stores both older draft receipts and new tagged stock originals. No second UUID namespace. Identical retries after current versions advance return the original and fresh current; changed body/resource/acting person conflicts. New stale UUIDs fail. An own404 is unresolved, not proof that a write never committed. No automatic new UUID or body reconstruction on ambiguity.

Stock recording uses existing ordinary staff View/Receive stock plus explicit office/warehouse/barangay/item scope; view-as cannot write or recover own stock commands. Opening adds the fine action **Declare opening stock** to the catalogue, not to existing ordinary role grants. Actual Super Admin retains its existing platform semantics. Persist ordinary grants using authorized PUT `/staff/users/:personId/grants`, then PUT `/staff/relief-access/:staffProfileId`; assigning scope grants no actions. Do not rely on an access-editor prototype that only changes a local copy.

## Transactions, local file persistence and migration

Balance+immutable movement+original command+common audit use one normal unit of work. New `relief_stock_movements` collection has unique actor/command and lot/after-version plus lot/item/warehouse/kind indexes. Existing data needs no rewrite: absent movement/opening remains unknown. Existing draft receipts and other collections retain their shape. Update access administration deliberately; no inherited broad role or invented approver.

FileStore now fsyncs a complete pending redo record before publishing changed collection files. After that commit point, a crash or lost response is ambiguous; restart finishes the WHOLE recorded transaction before loading data, then ordinary UUID recovery finds the one result. A publish failure fences the current process and fails readiness until close/restart. Invalid pending records are preserved and refuse startup. Never delete/rewrite a pending transaction to force success. Actual payloads remain inside the private configured data directory and must not be copied to public reports. This is single-process local file persistence, not distributed storage or a hardware/power-loss certification.

## Generated normal-API integration setup

From THIS isolated checkout with Node22 and dependencies, run ONCE against a NEW path:

```powershell
node --import tsx scripts/seed-stock-integration.ts data/stock-integration-v1
```

The preparer refuses existing roots, uses normal sign-in/reference/grants/access/opening handlers, and closes without listening. `data/stock-integration-v1/fixture.json` sits outside collections and contains IDs/public provenance only. It includes one unknown lot and one explicitly declared-zero lot, generated_kg/precision3/buffer0.125 and an ordinary viewer with explicit opening/receive grants. Demo password is the existing nonproduction demo password; no new provider or credentials.

Start the normal server for the agreed local pairing after backend readiness:

```powershell
$env:ENV_FILE = 'data/stock-integration-v1/no-env-file'
$env:NODE_ENV = 'development'
$env:AUTH_PROVIDER = 'mock'
$env:DATA_ADAPTER = 'file'
$env:DATA_DIR = (Resolve-Path 'data/stock-integration-v1/collections').Path
$env:STORAGE = 'local'
$env:UPLOADS_DIR = [IO.Path]::GetFullPath('data/stock-integration-v1/uploads')
$env:SEED_DEMO_ON_BOOT = 'false'
$env:SEED_DEMO_REQUESTS = 'false'
$env:HOST = '127.0.0.1'
$env:PORT = '3027'
$env:CORS_ORIGINS = 'http://127.0.0.1:4267,http://localhost:4267'
node --import tsx src/server.ts
```

Use ordinary staff `viewer@milagros-admin.test`, normal frontend origin4267 and its API proxy to3027. No custom driver/proof bridge. The setup is generated, nonproduction and new; never substitute accepted S03/S06/S07 data or replay consumed fixtures. Ctrl+C uses normal graceful app/store shutdown. Coordinate process ownership before pairing/restarting.

## Errors and verification boundary

Existing envelope/codes remain. New409 RELIEF_OPENING_UNKNOWN/RELIEF_OPENING_ALREADY_DECLARED/RELIEF_STOCK_UNIT_CHANGED,422 RELIEF_STOCK_RECEIVE_UNSUPPORTED; ordinary quantity/validation/version/idempotency/current-scope errors retain their meanings. Unsupported expiry/damage reasons are not entitlement policy decisions. `available` is recorded arithmetic balance, not a beneficiary allocation promise.

Tests cover normal unknown/zero/receive/list/ledger, concurrent exact retries, original/current recovery, changed spelling, stale units/versions, explicit ordinary grants/revocation/actual actor/privacy, commit failure, new OS-process persistence, and actual interrupted multi-file publication/restart. Backend readiness is not integrated UI or QA acceptance. Integrate the accepted frontend, re-review visible changes and submit exact evidence to QA before claiming completion. No deployment.
