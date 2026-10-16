# S06-I independent contract — S06-I-1 / API 1.7.1

Additive to S06-1, for the explicitly approved identity registry, administrative assistance and own-family slice. This branch is independent of accepted S05-A1/A2. It provides no physical admission authority. Exact tested commit, frozen SHA, runtime and fixture identities are recorded in the workspace readiness packet, never inferred from this mutable source document.

## Display and discovery

Existing `/staff/households` requires Residents/Households access and returns broader information. It is not the evacuation-only picker. Existing canonical identity lookup and StaffBundle omitted display labels. They now add `display:{family_name,members:[{member_id,name,is_head}]}` from current canonical family/head/member records only. No birthdate, contact, address, linked-account identity or household other-family summaries are included. StaffBundle also adds `office:{id,name}`. These labels are fresh current source, not historical identity labels or admission verification. The source fingerprint remains version sensitive. The internal resolver still requires callers to establish authorization before serialization.

New `GET /staff/evacuation-family-identities?office_id=UUID&limit=25&cursor=...` provides paged canonical family discovery with View + Register evacuees and current barangay/selected office scope. `families.barangay_id` gains an additive index, no row rewrite. Invalid/blocked/inconsistent canonical source fails the page explicitly; it is not silently presented as a usable identity or empty success. Registration requires explicit selected family ID and office, and rechecks sources. Existing registered families can appear in the picker; registration returns EVAC_FAMILY_EXISTS409 rather than creating another registry.

New `GET /staff/evacuation-offices?limit=25&cursor=...` needs View and returns only `{id,name}` for assigned offices. Null `office_ids` in context means actual Super Admin whole-LGU access; empty means no assigned offices. Office assignments never grant actions. Granular evacuation actions come from normal current role/direct grants; no Residents directory grant is needed for these new paths.

## Reload recovery

New `GET /citizen/own-evacuation/assistance-requests` returns paged `{id,version,request,state:'requested',created_at}` under exact current canonical owner, nonblocked account and active session. Query applies current aggregate and owner before pagination. No aggregate returns an empty own request page; POST still returns EVAC_REGISTRY_REQUIRED409. Removed/reparented ownership never grants access to the old family's requests. OwnBundle safe assistance remains kind/time/summary/state only; provider, follow-up and private notes are not added to citizen assistance.

New UUID-only reads:

- `GET /staff/evacuation-assistance-commands/:client_uuid`: current View + Record evacuee assistance, actual authenticated command owner, current/recorded barangay/office and all historical centre scope.
- `GET /citizen/own-evacuation/assistance-commands/:client_uuid`: current exact own family and actual command owner; request commands only.

Both return only `{client_uuid,kind,result_id,result_version,aggregate_id,server_time}`. They never expose the private command digest/body/notes/token or replay a write. `result_version` is the immutable original operation result; it is not the current assistance version. A completion command returns its original assistance result revision, even when the assistance was initially recorded by a different authorized staff member. Staff list/history supplies separately rechecked current/redacted details. Citizen request list supplies own text. Registration/draft/physical command UUIDs are intentionally not recoverable through these assistance endpoints (404).

Clients may persist a minimal account-bound pending operation reference (UUID and operation kind; no private body, notes, token or CSV). On reload/session/context change clear private payload, reauthenticate normally, then resolve the UUID with GET before offering any new operation. A found receipt plus current read resolves saved work. A404 is absence under present authority, not proof that an in-flight request can never complete: stop, recheck after the original request settles, and do not mint a replacement UUID blindly.401/403/503 remain unresolved, never empty success. If retaining the exact body in the same authorized screen, explicit same UUID/body retry remains supported; a changed body conflicts409. Read recovery is not a server-side cancellation or indefinite delivery guarantee.

Requests retain three new/minute rate limit; immutable same-body replay is checked before counting a new request. Read receipts and lists do not consume the new-request limit. Unknown/foreign command UUIDs return404; current authority can deny before lookup. Authorization precedes paging/recovery. All responses remain private/no-store.

Citizen request state remains `requested`; recording or completing a separate assistance record does not fulfill, close or link that request automatically. No request completion endpoint or relief delivery claim is introduced. Staff assistance requires all frozen fields: kind/provider/occurred_at/follow_up plus citizen_summary/private_note (the latter two may be empty); completion requires an explicit nonempty source and the assistance record version. Unsupported local member_ids/relief_ref/source fields are rejected rather than presented as saved.

## Original 26-operation applicability

All staff operations require View and current module/submenu access. `R`=Register evacuees, `M`=Manage evacuation, `V`=Receive evacuation, `A`=Record evacuee assistance, `N`=View evacuee needs. Current and recorded barangay/office scope apply to every aggregate path; any historical centre reference requires centre authority and is503 with the default adapter.

| # | Operation | Additional action | S06-I applicability |
| --- | --- | --- | --- |
| 1 | GET staff evacuation-context | none | Usable assignment IDs/dependency state; not grants or capacity |
| 2 | PUT evacuation-office-access/:id | actual Super Admin | Backend-owned setup only, version0 for new assignment; no action grants |
| 3 | GET evacuation-family-identities/:id | R | Usable canonical current identity/display, no arrival |
| 4 | POST evacuation-qr-lookup | R | Unavailable503 while ID_QR_APPROVED=false; no invented QR |
| 5 | POST evacuation-families | R | Usable identity-only registry, empty stays/transfers; actor UUID |
| 6 | GET evacuation-families | none | Usable independent registries; full scope before paging |
| 7 | GET evacuation-families/:id | none | Usable current independent bundle; N controls private needs |
| 8 | GET evacuation-families/:id/history | none | Usable immutable independent history; centre history503 retained |
| 9 | POST evacuation-families/:id/drafts | M or V for receipt | Durable preparatory draft only; see purposes below |
| 10 | GET evacuation-drafts/:id | M or V for receipt | Actual user-owned draft, current aggregate scope |
| 11 | PUT evacuation-drafts/:id | M and/or V across purpose change | Own draft edit/revert increments selection revision and clears confirmation |
| 12 | POST evacuation-drafts/:id/confirm | M or V | Physical attestation excluded from this slice, no shared probe |
| 13 | POST evacuation-families/:id/arrive | M | Physical excluded, authority unavailable; no success adapter |
| 14 | POST evacuation-families/:id/depart | M | Physical excluded |
| 15 | POST evacuation-families/:id/receive | V | Physical excluded; actual destination receiver assignment retained |
| 16 | POST evacuation-families/:id/checkout | M | Physical excluded |
| 17 | POST evacuation-families/:id/transfers | M | Physical reservation excluded |
| 18 | POST evacuation-families/:id/cancel-transfer | M | Physical reservation cancellation excluded |
| 19 | POST evacuation-families/:id/assistance | A; N for nonempty private_note | Usable administrative record, provider/time/follow-up; aggregate expected_version |
| 20 | POST evacuation-assistance/:id/complete | A; N if private note exists | Usable follow-up; assistance expected_version, explicit source |
| 21 | GET evacuation-families/:id/assistance | none | Usable paged records, private_note blank without N |
| 22 | GET evacuation-families/:id/assistance-requests | none | Usable staff scoped requests, no admission authority |
| 23 | GET evacuation-assistance/:id/history | none | Usable original assistance revisions, current private-note redaction |
| 24 | GET citizen own-evacuation | exact owner | Safe current own family; no admission/physical inference |
| 25 | GET citizen own-evacuation/history | exact owner | Paged allowlisted current-member physical/registry events only; staff private events filtered |
| 26 | POST citizen own-evacuation/assistance-requests | exact owner | Usable registered own family, UUID, three new/minute |

Five new GETs above bring this module to31 operations. `server_time`/`freshness:'server_rechecked'` describe an as-of read, with no invented valid_until/30-second S05 lease. Refresh, error, sign-out and authority change must clear currentness appropriately.

### Draft purposes, independently audited

All three draft create/read/edit paths persist preparation without calling authority.apply or changing occupancy. `arrival` and `departure` use M; `receipt` uses V. Create checks aggregate version/current canonical selected members; edit checks draft version and refreshes aggregate/source revisions; source edits/reverts invalidate confirmation. All have nullable placement, nullable transfer_id, destination and follow_up text in schema. Existing service accepts preparatory fields without asserting a real room or transfer, so a saved receipt/departure draft is not evidence of a valid transfer/departure. For this slice expose only clearly labelled preparation with placement=null/transfer_id=null and no physical confirm/submit action. Arrival/departure preparation may be saved independently; receipt preparation has no useful independent receiving transaction and should stay excluded from the connected S06-I flow. Do not show centre/room/occupancy or fabricated transfer choices. Arbitrary non-null placement IDs in a draft do not become validated authority. This contract does not weaken physical confirmation or transaction validation.

## Storage and release boundaries

No new collection; one additive canonical family index. Existing JSON files/command results remain readable; old commands retain original result shape. Freeze includes additive response display and five GETs. Local FileStore supports tested in-process rollback and orderly fresh-process recovery only; sequential collection renames are not all-collection crash atomicity. No retention/power-loss/production database claim.

Independent runtime uses its own fresh data/uploads and free port, normal separate staff/citizen sessions and default UnavailableEvacuationAuthority with ID_QR_APPROVED=false. No accepted fixture is reused, restarted or repointed. Backend bootstrap is separate evidence; frontend domain writes require initial connected screen review and a fresh finite staged booking. Full S06, physical authority, relief stock, maps/providers/native devices and production remain excluded. UI review and final QA acceptance are separate gates.
