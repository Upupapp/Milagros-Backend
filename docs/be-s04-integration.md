# BE-S04 advisories — API1.6.0 / contractS04-1

Scope: accepted web54ce44476002f914c93d5d8b11dd6bcbeb6a4700 and mobile6289ebdf6b0ca201a3c464d78b20a362b2d0f615, with separately accepted test-only maintenancea5660ca8965a105e86015028aec2351ee44bfae5 carried into the future integrated test candidate. These are screen/test gates, not connected/provider/native/final QA acceptance. Exact backend revision/runtime/evidence are issued in the section backend readiness packet after verification.

All routes use `/api/v1`. Frozen `docs/openapi-v1.json` defines exact DTOs and error envelopes. Existing advisory identity/auth/office/barangay/accounts/devices/preferences/notifications/audit/store/jobs are reused. Each S04 extension has the SAME canonical C.advisories ID; no second advisory registry. Communities and membership are separately sourced canonical records because existing purok/sitio fields are free text.

## Actions and scope

Staff need existing Sakuna sub `advisories-and-alerts`, item `Advisories & alerts`, View plus applicable exact action below. New actions receive NO automatic historical role grants. Non-SA staff additionally require explicit S04 office ACL; it is separate from S03/S08/S09 office assignment. Full community/barangay/office scope is checked before list/history pagination and on direct IDs, source, private tasks and provider facts.

| Operation | Additional action |
| --- | --- |
| Create/edit draft | Edit advisory |
| Record reviewed audience/action/equivalence/source | Review advisory |
| Explicit approval of current review | Approve advisory; actual signed-in actor |
| Publish/withdraw/supersede, legacy adoption | Publish; adoption also Edit advisory |
| Send/retry or private delivery/receipt/history read | Send advisory; send/retry actual signed-in actor |
| Community/membership mutation and minimal registered-account lookup | Manage advisory targeting |
| Focal confirmation | Record outreach |
| Accountable task/owner lookup/completion | Manage advisory followup; completion actual signed-in actor |
| Office ACL assignment | Existing Access / Permissions Grant AND Revoke |

Review and approval are separate commands/actions; an authorized person may hold both. No S04 two-person segregation is claimed. Server-derived real actor and acting identity remain distinct; actual approval/send/task completion reject view-as. S03 independent closure remains a different, stricter workflow.

## Routes

| Group | Routes (staff paths begin /staff) |
| --- | --- |
| Context/access | GET alert-context, alert-office-access (View on Access / Permissions); PUT alert-office-access/:personId (no self, Super Admin or view-as writes) |
| Canonical targeting | GET/POST alert-communities; GET/PATCH alert-communities/:id; GET/PUT alert-communities/:id/members/:userId (BE-21: one membership per community and resident; GET/PUT alert-memberships/:userId deprecated) |
| Minimal references | GET alert-target-accounts/:userId?community_id=; GET alert-followup-owners/:personId?community_id=; GET alert-followup-owners?community_id= (everyone the follow-up accepts as owner, names only; E2E 10 Dec 2026) |
| Target source history | GET alert-targeting-history/:kind/:id, kind community or membership, ID is source record ID |
| Advisories | GET/POST alert-advisories; GET/PATCH alert-advisories/:id |
| Lifecycle | POST :id/review, approve, publish, withdraw, supersede, outreach, followup |
| Reads | GET :id/audience, history, followups, deliveries, legacy-source |
| Tasks | POST alert-followups/:id/complete; GET :id/history |
| Provider attempts | POST alert-advisories/:id/send, retry; GET alert-deliveries/:id/history, receipts |
| Legacy mapping | GET alert-legacy-advisories?office_id=; POST alert-legacy-advisories/:id/adopt |
| Account feed/detail | GET /citizen/alert-feed; GET /citizen/alert-advisories/:id |
| Notification recovery | GET /citizen/alert-notifications/:id |
| Explicit guest/public | GET /public/alert-feed; GET /public/alert-advisories/:id |
| Receipt source | POST /webhooks/alerts/sandbox; signed exact raw JSON bytes, no Bearer-based trust |

Lists default25/max50 and opaque next_cursor, oldest-first. Fetch all needed pages; reset cursor when filters/scope change. A local bound fails explicitly409 rather than truncating/claiming zero:1000 private command/outreach histories. The staff library, the resident and public feeds and the older-advisory list have no such bound (25 Dec 2026): rows are checked in batches, so a page may come short or empty with a next_cursor; keep reading until it is null. An audience, a publication and a send have none either: inbox notices after the first200 and all messages are written and sent by queued jobs, in batches. These are local adapter bounds, not a capacity certificate. Staff library is fully scoped before paging; clients must not treat one page as all records. History reports withheld_scopes, bundle reports outreach_history_complete when older community scopes are unavailable.

## Canonical source and audience

Community data: office_id, barangay_id, name, active, provenance `{source,checked_at,expires_at}`. Parent office/barangay is immutable. Membership binds one registered user_id to one community_id, explicit active/source times and a server-computed account fingerprint. Initial office/membership version0; community/advisory edits require current positive versions. A citizen account in a different parent barangay, blocked/disabled identity or stale source cannot be assigned as current. No canonical membership is inferred from exercise IDs or matching free text.

Source checks are nonfuture/current, maximum366-day validity. Canonical account revision changes conservatively require membership rechecking; disabling/blocking, source expiry, community edit/revert and membership changes do not resurrect prior approval. A no-op does not create a new revision. Minimal identity resolvers disclose only IDs/display name within the explicit authorized community, without contacts, medical details or residency-verification claims.

The existing advisory.published template pause holds non-emergency push at both queue and actual call; explicit danger-level emergency suppression policy is preserved. Preference-muted, paused, missing-contact/device counters are gap flags that may overlap, not disjoint reach totals. Template wording cannot replace authoritative S04 content. Staff library supports optional state, office_id and level filters before paging.

Preview reconciles known registered eligible accounts, unresolved registered membership, missing phone/device and preference suppression per known community. It includes source/time/fingerprint. Complete population and actual provider reach remain Unknown. Unmapped accounts cannot be silently counted as eligible; unregistered residents/guest reach cannot be enumerated from account tables. Device registration is not provider receipt. Explicit municipality_public has no community IDs and permits guest content; community-targeted advisories require server-resolved authenticated membership. Municipality public access does not prove a municipality-wide push/SMS audience or outreach completion.

Content: office_id/title/authority/level, audience community IDs or explicit municipality_public, body/protective_action, issued_at/expires_at, push_text/sms_text. Optional since 13 Dec 2026 (owner), stored as null when left out or blank: assistance (the app's "Available assistance"), and the staff-only authority_source, assistance_source and HTTPS source_url, which the app never shows. Store normalized UTC instants; display intentionally in PHT. Server checks issue≤now<expiry again at review/approval/publication/send/retry and recipient read. Review manually attests audience/action/equivalence/source; string length cannot establish transport readiness or semantic equivalence automatically.

State: Draft → In_review → Approved → Published, with explicit Withdrawn/Superseded terminals. Approval binds content_revision AND current canonical audience fingerprint. Content/audience/validity/channel edits and reverts invalidate review/approval/outreach applicability. Ever-published content remains immutable even when review is reopened; create a replacement. Supersession requires another current approved publication in the same issuing office. Reopening review makes an existing publication unavailable pending explicit approval/publication; expiry/withdrawal never automatically revives.

approval_current and outreach applicability become false at expiry, withdrawal or supersession; retained approval/confirmation records remain factual history. Metadata/outreach/review/withdrawal actors never replace the canonical original publisher attribution.

## UUID/version/currentness recovery

Every command uses a new client_uuid and current expected_version. Preserve EXACT UUID/payload on lost-response retry. UUID is bound to real actor/acting identity/operation/target/payload; changed payload returns409. Replay returns the ORIGINAL result snapshot, not current state; GET before editing again. Current AND original snapshot scope are reauthorized. No-op data/outreach edits preserve record/history/audit version. Standard errors `{error:{code,message,details?}}`; retain useful input, reload/compare conflicts and explicitly reconcile rather than silently refreshing expected_version and overwriting.

Outreach and follow-up advance optimistic record version but do not change content_revision or invalidate unchanged applicable approval. Both approve→outreach→publish/send and publish/send→outreach are supported. Outreach is sourced actual recorded actor/time/community confirmation; it is not provider delivery. Latest confirmation uses advisory version, not random UUID ordering at equal timestamps. Prior source/history is retained with applicability markers. Unknown membership/missing channels no longer hold up publication (owner, 28 Dec 2026): the communities that still need an accountable follow-up are named in `followup_needed` until one is created. Completing a sourced task does not alter coverage/provider outcomes; known gaps remain visible. Private historical audience/source/task records remain subject to their own current scope.

## Publication, notifications and cache/session policy

Publication writes deduplicated in-app notices to known eligible registered accounts. Since BE-04 (owner ruling, 12 Nov 2026) each notice carries the advisory's own title and body, plus the canonical ID/content revision (before, it said only that an advisory update exists); it does not contain the protective action, assistance path, private target lists, contacts or provider identifiers. In-app notice creation is not external push/SMS or proof the resident opened it. No automatic external send occurs on publication.

BE-05 (owner, 12 Nov 2026): withdrawing or superseding an advisory rewrites those inbox rows to "Withdrawn: <title>" or "Updated: <title>" with a one-line pointer to the current advisory (job `alert.notices.retire`, no push, read state kept). Phone notifications already delivered to a device cannot be recalled; only the in-app inbox changes.

Citizen detail/feed/notification resolution rechecks active account, current membership/source, publication, approval, expiry and withdrawal. Only municipality_public is available to guests. Missing/non-target/direct IDs return404 without authoritative text. Legacy notification without canonical S04 ID/revision contract returns unavailable, never an unrelated canned warning. Expired authorized text may remain historical context, with protective_action/assistance null. Withdrawn/superseded body/source/action are suppressed. Replacement ID is returned only for a currently approved municipality-public replacement; otherwise use fresh authorized feed recovery rather than infer access to replacement content.

Responses are private/no-store and include server_time/current revision/freshness. Cache policy for integration: retain IDs/drafts as appropriate, not reusable authoritative advisory payloads. Fetch fresh on open/resume/reconnect; timer-check expiry while open. On offline/unverified authority, missing target, logout/account/scope/session switch,401/403/404 or withdrawal, clear private message blobs/cache and show unavailable without cached instructions/body. A previously fetched current payload cannot prove remote authorization/withdrawal while offline. Do not claim background/native/deep-link transport from in-app navigation tests.

## Provider boundary, partial retries and receipts

Default runtime transport is **unavailable**, not existing MockChannel Sent. Send/retry returns503 ADVISORY_PROVIDER_UNAVAILABLE without creating attempts or pretending queue success. Publication/inbox/outreach remain independently usable. LocalSandboxAlertTransport is an explicitly injected test exercise adapter only, never enabled by default/environment and never a real provider. Its synthetic UTF8 text budgets (push4096/SMS320 bytes) are NOT FCM payload certification or GSM/UCS2 segmentation/operational SMS consent readiness. No real provider adapter, credential, sender identity, OS/background transport or provider delivery is verified in this request; configuring/validating an actual supported sandbox remains a separate dependency.

With explicitly injected exercise transport, states are queued → sending → provider_accepted / failed / unknown, with signed provider_delivered receipt possible. Store attempt ID/idempotency key/provider ref/server timestamps, original attempt history and exact signed receipt facts. One atomic versioned queue command wins; duplicate workers cannot send twice. Every actual call rechecks current sender grants/office/full scope, publication/content/target, contact/device and preferences. Changed/withdrawn/expired dependencies cancel queued work. Provider timeout/lost response/interrupted sending becomes Unknown, never a blind retry; reconcile authenticated receipt. Explicit failed outcomes are retryable only with provider-attested safe non-delivery. Partial retry selects only those failed rows; accepted/delivered/unknown attempts are not retried. A new send also takes up the attempts that never went: those cancelled before the provider was called (the sender lost access, for example; not a withdrawn or replaced advisory's, and a shared number's only when the resident chosen for it was never sent the text) and those the daily SMS limit stopped. Waiting messages of danger-level advisories go first, then the oldest advisory's. Publication/outreach/read/time passage never sets provider_delivered.

Sandbox callback signs exact bytes plus timestamp (`x-alert-signature: v1=<HMAC-SHA256>`, `x-alert-timestamp: epoch seconds`), constant-time compare and300-second freshness. Receipt includes event_id/delivery_id/attempt_id/provider_ref/state/occurred_at/error/retry_safe. Replayed event bytes are a no-op; changed same-event bytes409. Historical attempts, mismatched reference and older/regressive facts remain immutable nonapplied receipts. Delivery is not erased by an old acceptance/failure. Withdrawal does not claim recall of in-flight/delivered messages; retained facts stay private and current public guidance stays suppressed. Provider facts are limited to Send advisory authority; public delivery always not_proven.

## Legacy/storage/privacy and integration gates

Legacy generic routes reject managed IDs with409 and exclude them from old public/list/fan-out paths. Unadopted legacy routes retain their legacy contract and are NOT S04 canonical sources. Adoption preserves ID/text/level/parent audience and immutable original legacy source/status/times, but starts Draft/unreviewed, even if old status Published/Archived; no old notified/Sent count becomes verified delivery. Other new domain source/history collections are additive; no reset/bulk backfill/production migration. Private personal ZIP adds only own safe membership identity/currentness, excluding private source notes/actors/other recipients/provider facts. Membership/delivery accountability records require explicit coordinated retention policy; erasure never silently claims complete deletion of retained histories. Existing account disable/block still makes recipient access unavailable.

Single-process local memory/file authority is verified; graceful fresh-process persistence is tested. Distributed DB locking and power-loss consistency across multi-file commits are not certified. Existing accepted runtimes/checkouts/data remain separate. Web must preserve accepted content-approval/outreach ordering and inherited role/catalog/PDF corrections. Mobile must carry maintained a5660ca tests and rerun the relevant matrix; historical four baseline failures are resolved ONLY for that maintenance scope, not blanket connected acceptance. Owners integrate exact accepted screens, obtain renewed UI/UX for visible changes, then submit paired exact revisions/evidence to QA until explicit Accepted and completed. No S05+ implementation or production deployment is authorized here.
