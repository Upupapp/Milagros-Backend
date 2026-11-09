# BE-S03 command and response — API 1.5.0 / contract S03-1

Implementation targets accepted web fc253e0e39d82c29fd70a625024f5c6667877f32 and mobile 249adb45d2eeab7e52be18f491b00e28a2a356e6. All paths below have `/api/v1` prefix and Bearer authentication. The frozen OpenAPI contract defines exact request/response fields. This document explains integration semantics; readiness evidence and pinned runtime belong to the section backend handoff.

## Identity, permissions and scope

An incident uses the existing canonical incident ID and reference. A command extension has the same ID; do not create a separate client incident registry. Citizen ownership is derived from authentication. Registered citizens retain existing `sakuna_incident` capability rules; a report does not establish verified residency, dispatch, admission or notification delivery.

Staff require Sakuna sub `command-and-response`, item `Command & response`, View plus the specific Edit/Verify/Dispatch/Respond/Close action. Existing roles receive no automatic grants. Non-SA staff also need explicit command office access. Office, barangay, event and object scope apply before pagination and to direct IDs, history, evidence, assignments and overview. `/staff/command-context` supplies allowed canonical references and server time. Resources are shared across events to prevent double allocation.

`PUT /staff/command-office-access/:personId` requires existing Access Grant AND Revoke authority and `{expected_version,office_ids,event_ids?}`; initial version is 0. Omitted event_ids preserves existing selection; null permits all events within other scope; [] permits unassociated intake only. Writes are refused while viewing as someone (403 OFFICE_ACCESS_ACTUAL_ACTOR_REQUIRED), for the Super Admin (403 SUPER_ADMIN_IMMUTABLE) and for oneself (403 SELF_EDIT). `GET /staff/command-office-access` (View on Access / Permissions) pages every current row with `version` and `updated_at`, plus the office catalogue. A turned-off staff member's offices and events can be taken away; giving more is 409 ASSIGNMENT_TARGET_DISABLED. Dedicated permissions remain necessary. Receiving acknowledgement and independent closure require the actual authenticated user, not view-as impersonation.

## Endpoints

| Group | Routes |
| --- | --- |
| Citizen | GET command-context; POST/GET command-reports; GET command-reports/:id; GET :id/evidence and :id/evidence/:fileId/raw |
| Staff context | GET command-context, command-events, command-people/:personId?office_id=; GET command-office-access; PUT command-office-access/:personId |
| Incidents | GET/POST command-incidents; GET/PATCH command-incidents/:id; POST :id/verify, dispatch, cancel, response, closure, review |
| Incident reads | GET :id/history, assignments, relation, handoff, evidence/:fileId/raw |
| Resources | GET/POST command-resources; GET/PATCH command-resources/:id; POST :id/readiness; GET :id/history |
| Receiving | POST command-incidents/:id/handoff; GET command-receiving; POST command-receiving/:id/acknowledge |
| Legacy | GET command-legacy-incidents; POST command-legacy-incidents/:id/adopt |
| Overview | GET command-overview |
| Prepared evidence | GET /command-evidence/:id/raw; authenticated current attachment scope or unattached uploader preparation |

All staff group paths begin `/staff/`; citizen group begins `/citizen/`. Lists use opaque cursor, default25/max50 and oldest-first order. Always consume next_cursor; never invent page offsets or reuse a cursor after changing filters. History snapshots are private. Assignment history additionally checks current resource office scope.

## Intake, phases and recovery

POST citizen intake takes `{client_uuid,event_id,data,barangay_id?}`. Staff intake additionally requires office_id, barangay_id, reporter and source. Event is a canonical reference or null. Reported people and households are independent nullable integers; zero is known zero. Preserve immutable intake separately from editable staff assessment. Manual/device_approximate/denied/unavailable location modes retain uncertainty. Device coordinates require accuracy and observed time; manual text never means GPS verified. Reported family/household relation is unverified; canonical resolution requires separate identity permission and does not confer S01 verification.

Command phases are received → validated → dispatched → responding → closure_review → closed, with explicit return/reopen paths. They do not replace the global mobile status catalog. Triage requires separately checked source/location/needs/duplicates, known severity and explicit capability requirements for validation. Content/event changes and reverts invalidate verification. Duplicate chains are scope/event checked; no automatic identity merge.

Every mutation uses a new client_uuid and current expected_version (resource allocation also supplies each resource version). Retain the same UUID and exact payload for a lost-response retry. A replay returns the ORIGINAL result snapshot, not current state: GET current data before another edit. Changed payload/target with an existing UUID returns409. Permissions are rechecked. No-op edits do not create a new version/history/audit event. Conflicts preserve input and require explicit reload/reconciliation; never silently overwrite.

## Resources, response and closure

Teams/vehicles represent one canonical unit each; equipment may be a quantity batch. Canonical registered staff lead/roster, authorized office/service barangays and capability quantities/units are required. Readiness is a separately verified sourced check with maximum24-hour expiry. Changes to resource/roster/user/access, edits/reverts, expiry and release invalidate readiness. `readiness_current` means the check is applicable; available_quantity remains0 for current maintenance/unavailable states. Unknown readiness is distinct from known unavailable.

Dispatch atomically compares case and every resource version, satisfies capability quantities/units, and reserves resources plus deployed people. Competing dispatches have one winner; no partial allocation. Cancellation before response requires current resource versions and atomically releases all allocations. Release requires a new readiness check before reuse. Physical suitability remains a sourced human attestation, not a backend capacity certification.

Responses preserve occurred_at separately from server recorded_at and actor identity. Private notes never become citizen tracking automatically. Only explicit public_message or safe generic labels are public. Internal office handoff is a coordination request; the canonical receiving user must acknowledge the current response revision. A later response makes earlier acknowledgement review_needed. An office acknowledgement is not centre admission.

Closure is a proposal followed by a different real user's Close review. Review requires current evidence digest/attestation and relevant available originals or a justified evidence exception. Return/reopen requires reasons and does not restore old verification/readiness. Any recorded evacuee transport blocks closure with CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE until accepted S06 admission exists. A checkbox cannot waive this dependency. Unable-to-complete requires an authorized canonical follow-up owner. Citizen resolution exposes only the reviewed outcome enum, never private closure notes.

## Private originals and legacy compatibility

Upload via existing files API with purpose command_citizen_evidence or command_staff_evidence. Citizen: JPEG/PNG/WebP/MP4, maximum3 files/30MiB per intake; staff: same plus PDF, maximum5 files/50MiB per stage; each file maximum10MiB, retained maximum100/case. Original bytes/hash/dimensions remain unchanged. MP4 requires actual local FFprobe and full FFmpeg decode: H264 with optional AAC, maximum30seconds, 1920×1080 pixel budget and dimension bounds. Decoder missing/busy returns503; malformed/unsupported content422. This is not malware scanning, native capture or background delivery proof.

Use authenticated raw endpoints and private object URLs in clients. Generic signed URLs/bearerless reads are prohibited even for the uploader once attached. Revoke/logout/scope changes must clear client cached private data and revoke object URLs. Ever-attached evidence cannot be deleted through generic file deletion; unavailable bytes remain explicitly unavailable in history.

Legacy adoption preserves the original ID. New/Acknowledged become received and unvalidated; historical Closed becomes legacy_closed and unreviewed. Legacy normalized photos are labelled legacy_normalized_copy, never original. Command-managed incidents are excluded from generic staff incident transition/list/dashboard/export and legacy retention. Old citizen compatibility remarks are redacted. Personal data copies include only own safe command projection; erasure retains command records pending explicit coordinated retention policy.

## Deployment and integration boundary

New collections are additive local file-store collections; existing data is not reset or bulk backfilled. Adoption is explicit. Existing accepted runtimes/data remain separate. File-store atomicity is one-process local authority; distributed/multi-server database locking is not certified. FFmpeg/FFprobe must be available to the server; deployment packaging is a future authorized environment check.

Overview reports current scoped incidents/resources only. Centre capacity/admission, relief stock and alerts remain unavailable/null, not zero. No S04–S07 implementation or production deployment is included. Web integration must preserve separately accepted eb347f1 role/catalog and ea08f86 PDF-worker corrections. Both owners must reconcile provisional screen assumptions, obtain renewed UI/UX approval for visible changes, and submit exact integrated revisions to QA until Accepted and completed. Backend readiness is not final integrated acceptance.
