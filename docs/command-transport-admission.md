# Command transport/admission link (local normal APIs)

This bounded contract links an existing normal S06 physical original to one incident's one immutable transported-response history. It never admits people or changes S06 occupancy. Multiple trips/families/split originals and passenger/source reassignment are unsupported; they remain actionable conflicts. The first scope allows one canonical family subset, one trip, one completed original, exact unique passenger count.

Use normal mock-auth/file-store configuration and fresh synthetic local data. Keep synthetic arrival/checkout/planning/review lifecycle flags off and use the default normal recorded scope. Configure actual staff identities with explicit grants/office assignments through normal admin APIs; titles grant nothing. No real resident or infrastructure deployment is part of this contract.

## Normal sequence

1. Reuse command intake/validation/dispatch. Record `evacuees_transported` with positive actual count and occurred time through `/staff/command-incidents/:id/response`. Its immutable command-history ID anchors the trip. Later narrative responses do not rewrite it. New transport history after reopening is not silently merged into the first trip.
2. Perform normal S06 arrival or destination receipt using the existing reviewed selection, physical confirmation and source/counter protocol. Registry, drafts, attestations, reservations and departure are not admission proof. Keep the actual recorder's typed original reference: `S06-ARRIVAL-1:<uuid>` kind `arrive`, or `S06-TRANSFER-1:<uuid>` kind `receive`/received.
3. GET `/api/v1/staff/command-incidents/:id/admission` for current `S03-TRANSPORT-ADMISSION-1` context. For a source preview, supply all three query fields: `mode=source_preview&source_contract=S06-ARRIVAL-1&original_command_uuid=<uuid>` (or transfer contract). No query returns `mode=current_link`. Partial/unknown query fields fail400. Safe preview contains only that original's completed selected members, source/time/count and separately current movement, not the full family or private needs.
   - To find what to confirm (live test S3.18, 25 Dec 2026): GET `/api/v1/staff/command-incidents/:id/admission/sources` lists the caller's own completed arrivals and transfer receipts recorded since the transport, in the caller's barangays, newest first (at most 50 arrivals and 50 receipts), each with its `reference` (`ARRIVAL:<uuid>` / `TRANSFER:<uuid>`), center, room, family, count, `usable` and `reason` (`LINKED_TO_ANOTHER_TRIP`, `RECORDER_CHECK_FAILED` when the confirmation's recorder checks refuse it, `FEWER_THAN_TRANSPORTED`); families outside the caller's barangays are left out. It is a list to pick from; the confirm below still checks everything.
   - Who may approve the closure, before anything is filled in (S3.19): the context's `authority.review` gives `allowed`, the `reasons` it is refused in the order the approval checks them (Close and scope, a closure proposal waiting and not their own, the admission the closure names and still applicable, actual reviewer, MDRRMO assignment, not the recorder), and `mdrrmo_assignment { held, office_id, can_assign }`; null without a transport. What the approval body attests (evidence, originals, response revision, handoff) is still checked when it is sent. A Super Admin can't hold the MDRRMO assignment (`MDRRMO_ASSIGNMENT_SUPER_ADMIN`), so the MDRRMO Head or another assigned reviewer approves.
4. The **actual original S06 recorder** confirms through POST to the same incident admission path:

```json
{
  "client_uuid": "<fresh command UUID>",
  "expected_version": 5,
  "expected_link_revision": 0,
  "transport_history_id": "<immutable transported history ID>",
  "family_id": "<verified preview family>",
  "aggregate_id": "<verified preview aggregate>",
  "member_ids": ["<selected canonical member>"],
  "source_contract": "S06-ARRIVAL-1",
  "original_command_uuid": "<completed physical original UUID>",
  "event_association_source": "Explicit synthetic incident/event association evidence",
  "correction_reason": "",
  "selection_attested": true
}
```

Use current Command Respond/View/sub/incident office/event/barangay scope plus current applicable normal S06 action/sub/office/family/centre coverage. Transfer receipt additionally requires Receive evacuation and explicit destination receiving-centre assignment, including administrators. View-as and another actor's original are denied. Current S06 authority is rechecked at final review without requiring the reviewer to hold full private S06-needs permissions.

Server re-resolves typed originals and canonical identities, exact selected coverage/count and source integrity. Physical recorded time must be at or after transport occurred time and no later than confirmation; transport recorded time also cannot be future to confirmation. These are the agreed first-slice source-consistency checks, not official LGU policy. Preserve occurred/recorded/physical/attested times separately; no backdating.

Event association is explicit. S06 has no event field. New command history stores the canonical immutable event snapshot separately from the link's explicitly confirmed current incident-event snapshot. Current incident association changes require reason and a new confirmation revision. Old non-null-event history lacking its snapshot is unavailable rather than backfilled. Canonical disaster events are immutable through normal APIs; case expected version covers changing an incident's event reference. Closure checks exact stored event snapshot/version against current association.

5. POST existing `/closure` includes top-level `expected_admission_revision` for transported incidents. Its saved closure stores that revision. Missing/unverified/inapplicable links keep `CENTRE_ADMISSION_DEPENDENCY_UNAVAILABLE`/`ADMISSION_REVIEW_REQUIRED`; a no-handoff checkbox or office acknowledgement cannot bypass physical proof. Internal-office coordination remains a separate dependency. Existing response-original/justified-exception and explicit assisted-count rules continue.
6. Existing `/review` approve includes `expected_admission_revision` and `admission_review_attested:true`, along with existing version/evidence digest/attestation. A different actual reviewer from both proposer and admission recorder requires current Command Close/View, incident scope and **explicit canonical MDRRMO command-office assignment** (including administrators). No separate approval endpoint. Approval rechecks link/source/count/identity/recorder authority and records append-only MDRRMO review in the same transaction as closure/resource release.

## Correction, retry and current state

Confirmation appends link revisions; equal timestamps/row UUID order never supersede numeric revision. A correction requires a reason, fresh case/link versions and attestation. Within this first slice it reconfirms the same passenger/source attribution, including a changed explicit event association. Passenger/source reassignment remains unsupported and retains existing claims. Atomic unique `(physical source namespace + actor + UUID, member ID)` claims prevent another trip from counting that same admission/member twice. A conflicting preview provides a canonical incident reference only if currently authorized; no second count. Later legitimate physical originals can support distinct trips under the applicable scope.

Exact same actual actor/UUID/body returns the historical saved command result after current authorization checks, with no second link/audit/claim. Changed body gives409 IDEMPOTENCY_CONFLICT. A new command UUID is not recovery. Explicit same-command retry can commit a previously uncommitted request; it is not read-only. Refresh current GET separately after recovery. Unknown404 or denied lookup never proves nonexecution. This feature adds no general receipt endpoint or fence.

Transported approval recovery rechecks actual Close authority, the saved original's office/event/barangay scope and explicit MDRRMO assignment, in addition to current case access; it does not execute a new approval. New admission reads/confirmations and transported closure checks refresh staff grants and active session/revocation inside their transaction. Historical transport-event visibility also requires current scope for the original event, not merely the current incident event. Scope denial returns no private original-event label. Own projection does not inherit staff event visibility; it remains the minimum safe contract described below.

Later normal checkout/transfer remains separately current movement; valid historical admission is retained. Unavailable/invalid current state is not an empty/departed/zero claim. Staff current labels use current authorized centre/room lookups, while source labels are recorded evidence. Source/identity/current-authority changes make the link review-needed. Current context and legacy bundle `dependencies.centre_admission` must not be conflated: the latter retains its unavailable direct-admission dependency; this new context establishes only recorded physical-link proof, not authority to perform admission.

## Citizen projection

Own command list/detail includes optional `admission` with contract `S03-OWN-ADMISSION-1`, state, server `as_of`, nullable historical `{selected_count,physical_kind,physical_recorded_at,confirmed_at}`, and selected-subset movement available/counts or unavailable/null. History is present only for a valid confirmed link and does not imply MDRRMO closure approval. Review-needed returns null history in this slice.

No family/member/aggregate IDs or names, destination/room/office labels, source UUID/hash, event source or private evidence is included. An incident owner may be reporting another family. Available movement additionally requires current authenticated canonical own-family/aggregate match and complete selected-subset membership; counts sum to selected count and mixed states stay explicit. No extra client S06 fetch. Valid typed admission is the admission authority for new UI; suppress competing legacy `receiving_status=admission_unavailable` messaging. That legacy value means admission is unrepresented by the old projection, not proof that nobody arrived. Existing legacy phases/status mapping remains unchanged.

## Storage and release boundary

Additive typed/indexed collections: `command_admissions` (unique incident/revision), `command_admission_claims` (unique source/member), `command_admission_reviews` (incident index). Existing `command_commands` saves historical confirmation outcomes; command history optionally adds event_snapshot. No seed/role grants, prior receipt backfill, S06 row/counter mutation or destructive migration. Fresh normal integration is required; old accepted roots stay consumed/read-only. New API paths and schemas are frozen in `docs/openapi-v1.json`.

Typical errors:400 strict input/query,401 session,403 action/office/actual actor/MDRRMO assignment,404 unknown own physical source,409 stale or inapplicable source/count/time/attribution/correction,503 unavailable historical transport event snapshot. Standard `{error:{code,message,details}}` envelope. Sensitive preview uses private/no-store.

Backend checks prove service behavior only. Actual compiled web/mobile integration, renewed actual UI review and independent scoped QA acceptance remain separate; production/native/provider qualification is excluded.
