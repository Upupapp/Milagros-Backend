# BE-S05 / S05-A — A1 contract

API1.10.0 introduced S05-A1; API1.11.0 retains these contracts and adds [S05-A2 CSV](be-s05-csv.md). A1 pinned source `codex/be-s05-intake`/5f4af012c8e72fc85939c2ef4b266420159e27fc; A2 independent `codex/be-s05-csv` extends that commit. Exact tested A2 commit supplied by readiness packet. No shared A2 listener or write window provided. A1 readiness alone does not imply CSV readiness.

## Routes

All paths under `/api/v1`; all responses private,no-store. JSON error envelope `{error:{code,message,details?}}`. Every new operation has schema/operationId and documented400/401/403/404/409/422/429/503.

| Method/path | Contract |
| --- | --- |
| GET /staff/centre-profile-context | Current actions; operational authority unavailable |
| GET /staff/centre-profiles | Scoped list, limit1–50/default25, opaque cursor |
| POST /staff/centre-profiles | `{client_uuid,profile}` → minimal receipt |
| GET /staff/centre-profiles/:id | Current staff profile, field redaction and server_time |
| PATCH /staff/centre-profiles/:id | `{client_uuid,expected_version,profile}` full profile replacement, no silent adoption |
| POST /staff/centre-profiles/:id/adopt | Same edit body; actual Super Admin explicitly adopts legacy ID/version |
| POST /staff/centre-profiles/:id/share | `{client_uuid,expected_version,attested:true,checked_at,expires_at,evidence}` |
| POST /staff/centre-profiles/:id/withdraw | `{client_uuid,expected_version}` |
| GET /staff/centre-profiles/:id/history | Scoped historical snapshots, current field redaction, paging |
| GET /centre-profiles | Guest/citizen allowlist, paging, availability available/unavailable |
| GET /centre-profiles/:id | Fresh ID-only public projection or404 CENTRE_UNAVAILABLE |

Profile strict fields: name(nonempty≤120), canonical barangay_id(UUID), address/manager/source_evidence(nonempty≤1000), contact≤1000, nullable nonnegative safe-integer reported_capacity, reported_status(Standby/Open/Full/Closed), nullable latitude[-90,90]/longitude[-180,180], location_source≤1000. Both coordinates or neither; supplied pair requires source. No occupancy, room, review, sharing, services or admission input accepted. Public address/name are deliberately shareable fields; do not enter private source or personal content there.

Receipt `{entity_id,version,content_revision,command_uuid,recorded_at}` is immutable original outcome. GET current separately. Stable actor+UUID binds route/params/acting identity/exact validated payload. Identical retry recovers original after current authorization; changed UUID reuse409 IDEMPOTENCY_CONFLICT. Version conflict409; never refresh-and-overwrite automatically. No-op preserves version/content/history and success audit, but records a minimal UUID receipt. Replay never restores withdrawn/invalidated state. Actual actor required for all mutations, no view-as mutation.

## Permissions and privacy

New canonical sub `Centre profiles`/`centre-profiles`; no historical default grants. Actions View, Edit centre profiles, Share centre profiles, View centre private, View centre history, Import centre profiles (reserved for A2). All mutations require View and View centre private plus their specific action. Scope follows canonical sakuna barangays; current and every managed historical barangay must authorize direct reads/history/replay and list filtering. Moves check source+destination. Session/account/token authority is rechecked inside the unit of work.

No separate household/role/centre registry. Optional managed_profile/profile_state extends canonical evacuation_centres. Two indexed collections centre_commands(actor+UUID unique) and centre_history(centre ID). Existing global exact-name uniqueness retained, plus normalized name+same-barangay guard; conflicts generic/no foreign IDs. Name does not silently select update. Stable ID/version required. Legacy IDs not auto-adopted; actual SA adoption requires existing barangay unchanged, then separately scoped relocation. Original is_sample provenance retained in sample_origin; adoption does not verify a facility. Legacy numeric capacity/occupancy fields retained internally on adopted rows; new managed rows use compatibility placeholders0 internally which are never exposed as managed operational measurements. Managed reported capacity stays null when unknown.

Every legacy public/staff list omits managed rows; direct legacy GET/PATCH/DELETE returns409 CENTRE_MANAGED; normalized same-barangay legacy create/rename cannot clone managed identity. Source inventory found all C.evacuationCentres usages in sakuna/centres only; no independent centre export/search registry path surfaced. Unmanaged legacy behavior remains compatible, not an authoritative migration. No destructive reset/backfill.

Staff private grant absent: manager/contact/source evidence redacted empty; supplying/sharing actor IDs null; sharing evidence empty. History actor null, historical sharing_current alwaysfalse. General audit stores entity/version/material revision/outcome action, not manager/contact/source values.

## Explicit public sharing

Save remains private. Separate actual actor with Share+private grants attests authorized sharing source/evidence and current checked≤server-now<expiry. This records authorization attestation, not independently verified LGU authority. No real contact sharing is delivered: public manager/contact/source evidence/actor IDs absent even with share. All material profile edits, including revert, increment content_revision and clear sharing. Review never resurrects; location always supplied_unconfirmed/unconfirmed. No coordinate verification or navigation success adapter.

Public exact allowlist: id/version/content_revision/name/barangay/address/latitude/longitude/location_state/reported_capacity/reported_status/occupancy:null/usable_capacity:null/admission:unavailable/navigation_authority:unavailable/shared_at/expires_at/server_time/valid_until. Barangay is a canonical display-name string, not an object. Reported Open/Full/capacity must not populate operational UI availability/occupancy/admission. Services are omitted because no approved source exists; frontend treats unknown. Address-only useful. Each detail lease ≤30seconds and sharing expiry; exclusive expiry404, no legacy/sample replacement. List envelope is `{items,next_cursor,availability,server_time,valid_until}`. List lease≤30seconds and earliest current sharing expiry across the catalogue; empty/unavailable gets a30second maximum lease and no retained old rows. Availability describes whether any current shared entry exists, not admission or a filtered/page result; consume next_cursor until null, never infer unavailable solely from an empty page. List filters current sharing before cursor; invalid cursor400 and requires fresh first-page restart. Frontends measure response transit/elapsed monotonically, clear stale held values on failed refresh/session/client replacement/background expiry, use fresh detail before any separately approved handoff. No call/navigation approval supplied. Visible sharing/currentness controls require renewed UI review.

## Persistence/testing boundary

Within one in-process unit of work: canonical profile+history+receipt+audit all rollback on thrown failure; tests inject receipt-stage failure. Fresh OS-process FileStore tests prove orderly persisted recovery and immutable receipt vs current state. Actual HTTP tests use ephemeral loopback only. FileStore is local/single process: sequential collection-file rename is NOT crash-atomic multi-collection production storage. Production DB adapter/migrations/backup-restore/crash drill require approved target and separate scope.

Bounded local indexed candidate/history reads fail503 CENTRE_LOCAL_LIMIT above500 rather than truncate. Synthetic tests only. S06 authority remains503; container test-only overrides unchanged. No physical admission, occupancy mutation, room capacity/safety/readiness, S07 policy/stock, real dataset/map/provider/native proof, production deployment or shared fixture write.

## A2 shared seam

CSV uses same validation and create/edit services, canonical IDs, UUID/version/privacy/invalidation rules. API1.11.0 adds stateless preview and explicit per-row create/update/skip, private job actor+digest and durable outcomes, partial-result/corrected-failed-row retry, documented in the CSV guide. A1 manual implementation does not imply A2 integration acceptance. A1 and A2 integrated evidence and explicit QA needed for S05-A completion.
