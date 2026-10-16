# S05-S06-P-1: private synthetic evacuation planning

API 1.15.0. This contract supports the accepted S05/S06 web planning views. It does not authorize evacuation, qualify real capacity or policy, or integrate a mobile physical workflow. Every planning response labels synthetic inputs, unavailable real qualification/physical operations/operational authority, and `persisted:false` (the comparison is not persisted; fixture sources are).

## Setup and compatibility

`EVAC_PLANNING_SYNTHETIC=false` by default. Enabling requires non-production mock authentication; production/non-mock startup rejects the flag. Use a separate file-store runtime and new synthetic sources. No HTTP source mutation/bootstrap endpoint exists. The local setup-only `bootstrap` inserts a validated, canonical-centre-bound source; at most 64 sources. One additive collection, `evacuation_planning_sources`, has family/office indexes. No destructive migration or accepted-runtime migration is needed. Existing stores do not acquire planning grants automatically.

The parent is S05-OP-I 4374b56. Only the accepted S06-I 2ad5333 evacuation identity/schema/service/routes additions and family barangay index are composed: office list, family identity picker, staff/citizen assistance command recovery, citizen assistance requests and additive display/office fields. No physical authority implementation, adapter or transition change is composed. The unavailable default authority and guard against non-test override remain. The earlier selected-member physical-port limitation remains unresolved and outside this contract.

## Access and privacy

An actual ordinary staff user needs the new `Evacuation planning` actions `View`, `View planning private`, `Compare evacuation plans` as applicable; existing Evacuee monitoring View/View evacuee needs, Centre configuration View/private, canonical family barangay scope, current AND historical centre scope and assigned evacuation office also apply. SA, citizen, view-as, revoked/expired sessions and absent current grants do not acquire private planning access. Receiver qualification separately requires an exact actual ordinary user/person, Receive evacuation action, assigned office and receiving centre, purpose and effective period. Receiving comparisons additionally require that caller to be that receiver. Client flags cannot establish receiver identity.

Private-denied source lists return `private_fields:'withheld', items:null`; source detail and compare return 403. Scope filtering precedes pagination. Response data omits vulnerability help/notes and internal linked identity keys. Clients must clear selected members, needs, source/comparison/history panels and cached private responses on context/access loss. All routes use no-store/nosniff. Errors use the existing error envelope (400/401/403/404/409/503). Invalid/unavailable comparison inputs can also return HTTP 200 with `pass:false` and reasons; never treat HTTP success alone as a pass.

## Endpoints

All paths start `/api/v1/staff/evacuation-planning`.

| Method/path | Meaning |
| --- | --- |
| GET `/context` | Actual user/person, current planning actions, source availability and selection bound; obtain assigned office labels from existing evacuation office API |
| GET `/sources?office_id=<uuid>&limit=25&cursor=...` | Scoped bounded fixture-source page; explicit withheld state |
| GET `/sources/<uuid>` | Private source, canonical family/member needs and identity snapshot |
| POST `/compare` | Pure, nonpersisted comparison of one family and exact selected mappings |

Compare body (strict; no counts, receiver IDs, actor flags or client needs):

```json
{"source_id":"<uuid>","family_id":"<uuid>","intent":"arrival","mappings":[{"member_id":"<uuid>","source":null,"destination":{"centre_id":"<uuid>","room_id":"<uuid>"}}],"expected_source_sha256":"<64 lowercase hex>"}
```

Intent is arrival/reserve/depart/receive/cancel/checkout. Select 1–31 unique canonical member IDs, exact canonical source/destination rooms. `expected_source_sha256` is optional but recommended for explicit stale-source rejection. Compare returns identity/source hashes, canonical profile/configuration/dependency and needs revisions, selected support/status/mappings, proposed centre/room counts and deltas or null, reasons/warnings and comparison hash/server time. Unknown, blocked or unsafe arithmetic never becomes a zero count or rounded allocation. Response schemas and operation IDs are frozen in openapi-v1.json.

## Source semantics

Each source explicitly binds exactly two canonical centres/configurations and 1–200 rooms each, family identity fingerprint, needs revision, synthetic member states and optional exact-member reservation. All counts use people; a family count never supplies a person allocation. Limits and present/reserved baselines may be null (unknown); zero is a known zero. Room totals must equal centre totals; baseline must cover claimed source-present members and held reservation. The fixture baseline is independent of physical presence and must be visibly labeled synthetic.

Capacity, baseline provenance, eligibility and receiver proofs have separate exact purposes, configured/revoked flags, source/revision and effective/expiry periods. Null or expired qualification is unavailable; no substitute purpose or old OP policy trust is accepted. New runtime fixtures use a fixed 24-hour synthetic period, not a renewable lease. Current clock, canonical family/needs/configuration, access and receiver qualification are rechecked; changing/reverting inputs requires explicit fresh comparison. The source hash is an identity of inputs, not a validity lease. Comparisons are as-of snapshots; clear stale results and recompare explicitly. No automatic adoption, validation extension or durable planning history is offered.

Canonical member needs are server-derived medical/mobility/assisted statuses. Required support must match each selected destination room. Missing/unknown or revision-zero needs block positive allocation; unselected family members do not block the selected subset. A linked physical identity lock blocks planning rather than becoming planning presence. Manual family identity remains explicitly `manual_confirmation_required`.

Existing centre profile/configuration/inventory APIs remain the source of proposed/reported configuration fields. Join by canonical IDs and matching current revisions. Do not relabel synthetic planning limits as configured/reported/approved real capacity or overwrite configuration values with this source.

## Transition comparison rules

Arrival rejects already-present or held/transit selected members. Reserve requires exact source-present, unlocked members and adds a destination hold while retaining source presence. Depart requires the exact reserved member/room set, removes source presence in the preview and retains the hold. Receive requires exact transit set/rooms, actual designated receiver and converts the hold into destination presence. **Receive rechecks current room AND shared centre limits, including zero/reduced limits, even though the total is unchanged by hold conversion.** Same-centre moves are unavailable.

Cancel only releases a nonexpired predeparture hold in the preview. Checkout only removes selected source-present members with no active hold. These negative operations do not require positive destination capacity/support; unknown needs remain warnings. Expired departed holds stay unresolved: no automatic release, return, arrival or checkout. All operations retain current source/access and known-consistent baseline checks. Exact reservation selection/mappings cannot be inferred from counts. Underflow/overflow blocks and leaves proposed/deltas null.

POST compare calls no physical authority, reconciliation/material OP GET, confirmation/fence consumption or write path. It writes no domain rows, command receipt, audit event or persisted comparison/history. Its explicit no-change audit classification is tested. Repetition creates no durable UUID or idempotency receipt; each response is recomputed. No commit/apply endpoint is provided. Persisted fixture setup and ordinary sign-in metadata are disclosed separately from comparison immutability evidence.

## Integration gates

Use the exact owned runtime/revision/schema and fixture packet supplied in the readiness report. Web connects this contract, obtains renewed UI review for visible changes, verifies private-data clearing and unchanged domain snapshots, then submits one consolidated integration report to QA. Local tests and backend readiness are not UI or final QA acceptance. Physical operations, mobile integration, production deployment and destructive database actions require separately scoped work/authorization.
