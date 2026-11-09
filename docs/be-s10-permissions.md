# S10 narrow permission catalogue

GET `/api/v1/staff/access/catalog` requires current staff Access / Permissions View. Returns schema_version1, server_time, current Grant/Revoke capabilities, registered tabs/subs/actions/item_groups/lgu_only and all canonical barangay ID/name references. View-as is read-only: mutation capabilities false. Catalogue presence assigns nothing. Existing ordinary roles gain no actions. Registered section actions include Declare opening stock.

At most500 barangay references are supported in this local adapter contract. Reading501 returns503 ACCESS_REFERENCE_LIMIT with the normal error envelope, never a partial catalogue. Unauthenticated401 and current scope/action403 remain normal guards. References are complete even for a barangay-scoped catalogue reader, because this is the possible grant catalogue, not a filtered operational sidebar.

Existing paginated GET staff/users?include=access and detail keep their Admin users View guard. PUT staff/users/:id/grants keeps its full-tree replacement/scope/profile expected_version, current Grant/Revoke diff authority, normalization, self/Super Admin protection and atomic audit. UI always sends canonical profile version despite legacy optional schema. No new commandUUID/idempotency/retry protocol. Current readback after an uncertain PUT does not establish which request caused the observed state.

P1-PRE-02 (portal 1ac6e0f re-vendor): the catalogue now lists the portal's Sakuna actions, adding Check in, Assist, Transfer, Receive and Check out, and Tulong › Social welfare lists ERPAT. Catalogue presence still assigns nothing; the only default grants that changed are ERPAT in the grants that hold every Tulong item (CHANGELOG). The six new Sakuna sub functions and Household vulnerability stay out of every built-in role and sample person (src/modules/access/portal/defaults.ts, P1-PRE-03).

This additive endpoint is BE-S10-PERMISSIONS-01, after coded-screen gate WEBd2dec369. Runtime/integration and QA acceptance are separate. Accepted stock sources/cohorts remain frozen; no wholeS10 or production readiness claim.
