# S07 staff rules and assessment mapping A

This additive module implements the ten staff operations in the approved BE-S07-RULES-ASSESSMENT-A-01 handoff. It does not implement manual decisions, shared coverage registration, reservation, delivery or receipt. Citizen intake endpoints keep their accepted response shapes and state behavior.

## Normal setup

Use normal administrative APIs to give an actual staff person the appropriate Tulong item View/Approve actions, Sakuna Relief & logistics View, geographical scope, an explicit relief office via PUT /staff/relief-access/:profile_uuid, and one actual programme/overall binding via PUT /staff/relief-intake-assignments/:person_id. Mapping/evaluation additionally require Approve relief; rule management does not imply that separate fine action. Assignment alone never grants actions or office access. Controller/super-admin identity has no implicit assignment or explicit office bypass here. View-as cannot perform these operations.

Discover the target through **GET /staff/relief-access-targets/:person_id** as the actual controller (no view-as). Response contract S07-RELIEF-ACCESS-1 includes actual actor, target user_id/person_id/profile_id/disabled, access{id,version,office_ids,warehouse_ids} and capabilities.assign. Absent access is id=null/version0/empty arrays. Use target.profile_id for the unchanged PUT and access.version as expected_version, preserving existing office/warehouse arrays when adding required scope. Do not substitute user UUID/person_id or probe-write to discover a version. This GET is private/no-store and creates no profile, scope, grant or audit row. Disabled targets are explicitly marked with assignment capability denied; the GET does not activate them. Other existing PUT behavior is unchanged.

Programme options resolve published Tulong service definitions and live program-window overrides. An absent override has window_version=0. window_version is the version of the programme's own terms (dates, slots offered, who qualifies): applications, closing and reopening do not change it, and free slots are counted at each approval. Programme office must resolve by existing office key or exact name; unresolved labels are explicitly unavailable, never guessed. The seeded medical AICS programme tulong_medical resolves to the existing Municipal Social Welfare and Development Office. Some other seeded programme office labels differ from office registry names; those need an authoritative source correction before use. No automatic alias is installed.

Create item/cycle references through the existing normal relief reference APIs in that office. No warehouse, opening-stock declaration or lot is required to save rules or map a need. Units are exact existing item unit_code/precision/item_version; no conversion or rounding. An edit of the item (its name, its low-stock level) raises only `item_version`: published rules, mappings, counted records and approvals made before it still hold, because the item, its unit and its decimal places are what is compared (R2, 25 Dec 2026). A closed item (`active: false`) stops them.

## Contracts and endpoints

All paths below have /api/v1 prefix. GET requests include the stated contract; list supports limit(default10,max20) and cursor.

| Contract | Method/path | Result |
|---|---|---|
| S07-PROGRAM-RULES-2 | GET /staff/relief-program-rule-context | scoped labelled programmes |
| S07-PROGRAM-RULES-2 | GET /staff/relief-programs/:program_key/rules | raw draft, active publication, options, capabilities, history |
| S07-PROGRAM-RULES-2 | PUT /staff/relief-programs/:program_key/rules/draft | immutable original and current context |
| S07-PROGRAM-RULES-2 | POST /staff/relief-programs/:program_key/rules/publish | immutable original and current context |
| S07-PROGRAM-RULES-2 | POST /staff/relief-programs/:program_key/rules/revoke | immutable original and current context |
| S07-PROGRAM-RULES-2 | GET /staff/relief-rule-commands/:uuid | original and independently authorized current context |
| S07-RELIEF-ASSESSMENT-2 | GET /staff/relief-operations/:intake_id | separate under-review operational context |
| S07-RELIEF-ASSESSMENT-2 | POST /staff/relief-operations/:intake_id/mapping | mapping original and current context |
| S07-RELIEF-ASSESSMENT-2 | GET /staff/relief-operations/:intake_id/evaluation | pure latest evaluation |
| S07-RELIEF-ASSESSMENT-2 | GET /staff/relief-mapping-commands/:uuid | original and independently authorized current context |

Exact registered request/response schemas are in src/modules/relief-rules/schemas.ts and exported OpenAPI. All responses are private/no-store. Options are complete for the current authorized scope, with explicit local-limit/unavailable errors instead of truncation.

Save supplies client_uuid/attempt_id plus expected_record_version, expected_draft_version and expected_active_revision. Absence uses0/0/null. draft_form contains every raw field, including empty selectors and unfinished strings. No trimming, defaults or numeric parsing changes saved form bytes. Preview is recomputed using current sources and lists non-applicable preserved fields. Invalid/incomplete forms remain savable, but cannot publish. Publication requires reviewed_form_hash and reviewed_material_hash matching current complete server preview. A saved draft can replace an active publication explicitly; saving alone never switches it. Publication revisions are monotonic and immutable. Revoke requires expected_record_version/expected_active_revision and explicit reason; it preserves draft/history.

Mapping requires a normal submitted intake that has started assessment (under review, a waiting request whose next pack date has come, or, since 25 Dec 2026, the appeal of a decline; the context reads `under_review` for all three), current assignment/fine/geographical scope, exact intake/operation/identity/publication/material/cycle/unit versions and one positive quantity satisfying the published exact/maximum rule. It writes a separate operation/mapping and original, never intake/history/citizen choices or stock. Current source/publication/unit/identity changes invalidate the correlation. Saving another draft does not invalidate the active publication mapping.

Before the first mapping, operational triage follows the original-programme/overall intake authority; an unassigned need requires overall assignment. After mapping, the new operational read/evaluation/remap uses the current mapped programme/overall assignment, with independent current owner identity, fine action, explicit office and geographical checks. Actor-owned mapping recovery additionally checks historical/current mapped programme access. Legacy V4 queue/detail retains its original scope; mapping never rewrites the citizen's original programme to grant access.

## Recovery and uncertainty

Original command records contain historical versions. Current context may legitimately be newer. Reusing an actor UUID with different raw JSON/attempt/target fails; accepted cross-relief command namespaces also reject collisions. Current authorization is checked before replay/recovery.

A definite rolled-back first-dispatch service rejection (400/403/404/409/422) may carry details.rejection with namespace, kind, actual actor, UUID, attempt, explicit target, request_hash, invocation=rejected_no_commit, original_uuid=not_resolved_by_this_proof and first_dispatch_only=true. request_hash uses unchanged V6 canonical actual parsed dispatch JSON before schema normalization. Do not clear uncertainty unless every field matches the in-memory invocation. Invalid structural input need not carry proof. Unknown GET returns RULE_COMMAND_UNRESOLVED or MAPPING_COMMAND_UNRESOLVED404 without proof. Authentication, recovery denial, timeouts,5xx and unmatched proof never authorize automatic redispatch.

## Persistence and migration

Five additive indexed collections: relief_rule_heads (unique programme), relief_rule_publications (unique programme/revision), relief_rule_history (unique record/version, programme index), relief_rule_commands (unique actor/UUID), relief_operations (unique intake). Existing file adapter initializes absent collections lazily; no reset, destructive migration, imported real records or accepted-cohort mutation is needed. Head/publication/history/audit/original and mapping/audit/original commit atomically using the existing datastore transaction. Keep current backups and normal single-writer ownership; no data-directory copy while a writer is active.

## Deliberate current limitation

Complete authoritative shared family/centre history is not integrated on this backend line. Even a valid current mapping returns needs_verification with SHARED_COVERAGE_UNAVAILABLE, binding=null and no approval/stock effect. Missing/stale mapping/publication returns needs_configuration. This is a concrete next B dependency, not a claim that eligibility or full distribution is complete. Canonical household identity provenance is shown separately. Manual decisions and coverage authority require their separate gated handoff. Optional stock-options and citizen tracking V2 routes are not registered by this increment.
