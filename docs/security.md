# Security notes (Sprint 28)

- **Dependency audit:** at freeze (4 Oct 2026) `npm audit` and `npm audit --omit=dev` both reported 0 vulnerabilities. On 9 Nov 2026 they report 17 and 7 moderate advisories (`uuid` under `firebase-admin`, not reachable from this app; `minimatch` under ESLint, development only), with no non-breaking fix; the analysis is in [production.md](production.md#7-dependency-audit-9-nov-2026). Re-run on every dependency change.
- **Production settings (Phase 2b):** the server refuses `NODE_ENV=production` without every signing and encryption key (no generated fallback), with `TRUST_PROXY=true`, a hop count above 5 or a very broad proxy range, or with a non-https or wildcard `CORS_ORIGINS`; request logs redact query values and never carry headers or bodies. Keys, rotation, storage, jobs, the reverse proxy and every setting: [production.md](production.md).
- **Headers:** set on every response by `src/plugins/security.ts` (see the API changelog). HSTS is sent only in production.
- **Rate limits:** per user or IP and per route class, configured through `RATE_LIMIT*` env. They are off by default only under `NODE_ENV=test`.
- **Body caps:** JSON bodies are limited to 1 MB. Multipart allows 1 file and 5 fields with per-purpose size limits, and file types are sniffed from the bytes.
- **Auth:** mock tokens are HS256 with `token_version` revocation. Mock auth is refused in production, and so is the staging-only Firebase adapter (`AUTH_PROVIDER=firebase`, see `firebase-staging-contract.md`); production sign-in therefore waits on the owner approving a provider.
- **Audit:** every staff write writes exactly one audit row. This is enforced at runtime outside production (`AUDIT_INVARIANT`) and in `audit-coverage.test.ts`, which has a case for each staff write route.
- **Personal-data audit (RA 10173, 23 Nov 2026):** staff reads of residents' personal data and residents' own writes
  are audited too (`src/modules/audit/policy.ts`, `personal.ts`); see the section below.
- **Personal data:**
  - Wallet ID numbers are AES-GCM sealed.
  - Private files are reachable only through short-lived signed URLs.
  - Privacy exports and CSV exports can be opened only by their owner.
  - CSV cells are neutralised against formula injection.
  - Responses to requests with a token are `no-store`.
- **Retention (26 Dec 2026):** the daily `retention.sweep` acts only on rules the LGU has set to delete, from 7 days after they
  were saved, and only on finished records. A rule saved before this version starts 7 days after its first clean-up, however
  old the rule is, so the first start of this version deletes no record.
  - One function decides about every record: `decide` in `src/modules/retention/rules.ts`. A resident's deletion request and
    the number shown before a rule is saved ask it too, so the three cannot differ. The period runs from the day the record
    was finished, for an imported record from the day it came in. A record stays while the resident can still appeal, while
    money is owed back, and while a payment is not matched with the bank or its request is open; a request also stays as long
    as a payment for it is kept. A day that can't be read never counts as over.
  - Before a rule starts, the Super Admins and everyone who may change it get a staff notice with the number, and another one
    the day before (`notices.ts`). A night in which something was deleted leaves one audit entry: counts, periods, no names.
  - A record's uploads go with it, unless another record or the resident's own documents use them. An upload whose record was
    gone already is deleted only when it is certain that it had to go too; the others are counted (`papers_without_record`).
  - Resident profiles leave only through a deletion request. Audit entries are never deleted: a rule for them is refused.
  - A record type without a delete rule is not read. Otherwise finished rows past the period are read in pages of 200
    (indexed) without the write lock, and deleted 25 at a time, each time in a short unit of work of its own that reads the
    rule and those records again, so on Postgres the write lock is never held for long. After 20 seconds the job makes room
    for whatever else is queued (one job runs at a time) and goes on 5 seconds later where it was.
  - Staff notices (`GET /staff/notices`) are the one fixed period: older than 90 days, they are removed by the same sweep
    (owner, 27 Nov 2026), whatever the rules say.
- **Load smoke (local, memory adapter):** 1,000 requests at concurrency 20 gave about 1,800 rps with p50 9 ms, p95 20 ms and p99 42 ms (`scripts/load-smoke.mjs`). k6 is not installed on the build box, so `load/k6-smoke.js` is ready but has not been run.

## v1 review sweep (4 Oct 2026)

- **Delivery log barangay:** delivery rows now store the resident's barangay (and the broadcast id) at push time, so the scoped delivery log and stats no longer join the resident table. A resident who moves keeps their old barangay on old rows. Rows written before this change have no barangay and are visible only to LGU-wide staff; `npm run reset` regenerates demo data.
- **Search cache:** `/staff/search` keeps an in-process index per staff scope, keyed by the revision counters of the collections it reads. Any write bumps the revision, so results are never stale and never cross scopes (the person's scope is part of the key). Nothing is persisted.
- **Errors:** no handler swallows an error any more (architecture test). Unexpected errors are logged once at error level with the request id and answered as `500 INTERNAL` without details. Failed CSV exports are marked `Failed` for their owner and logged by the job runner.
- **Fan-out:** broadcast chunks are idempotent per (broadcast, user), so a retried job does not double-notify. Cancelling a broadcast while it is sending stops the chunks that have not run yet.

## v1.1 auth sessions (4 Oct 2026)

- **Refresh tokens (mock):** 32 random bytes, stored only as SHA-256, single-use with rotation. Reuse of a spent token is treated as theft: the whole session is revoked (refresh tokens plus a denylist entry for its access tokens). Sliding lifetime `AUTH_REFRESH_TTL_S` (30 days). A `token_version` bump (sign out everywhere, disable, account closure) invalidates outstanding refresh tokens too.
- **Session revocation:** `auth_revocations` lists revoked session ids (or `jti:` ids for tokens minted before 1.1). The auth guard checks it on every request with one keyed read. Rows carry `expires_at` and can be pruned after it (pruning is not scheduled yet).
- **Devices:** a device row remembers the session that registered it and goes when that session (or every session) is revoked. `DELETE /devices` by push token needs no session (only the phone knows its FCM token), answers 204 whether or not the token existed, and is rate-limited per token and per IP.
- **Rate limits:** auth budgets are keyed by a normalised identifier (email or mobile), or a hash of the challenge, refresh or push token (raw tokens never become map keys), plus a per-IP ceiling. Limits are still in-process; a shared store is needed with several instances.
- **CORS:** explicit allowed headers (`authorization`, `content-type`, `if-none-match`, `x-view-as`, `x-request-id`) instead of reflecting whatever the browser asks for. Credentials stay off.

## Personal-data audit trail (item 16, 23 Nov 2026)

- **Staff reads of personal data** leave one `audit_log` row per successful request (`AUDITED_READS`): resident
  profiles and lists, households, staff search, barangay updates and their proof, import rows, verification
  submissions, duplicates, Resident IDs, ID scans, wallet holders, Dokyu/Tulong requests, pickup and payout lists,
  request and incident chats, payments, incident reports and the register, evacuee and evacuation family records
  (registry, history, assistance, arrival, check-out, transfer, admission, planning sources), relief intakes, damage
  family lists, alert community members and target accounts, privacy requests and problem reports. A staff signed URL
  for a resident's file (ID scan, selfie, signature, wallet photos, requirements, chat and incident photos, privacy
  export, output documents) is `file.url_issue`. The row holds the actor (and view-as), the record id, the time, the
  route and, for a list, the filter (free-text values such as `q` withheld); never the content. Lists are one row per
  request, not per row. Vulnerability, preparedness, coordination and the command reporter keep their own read rows.
  A record opened by its number is filed under its id (26 Dec 2026). The question for only the number of unread chats
  shows nobody's data and leaves no row.
- **Residents' own writes** (`AUDITED_WRITES`): registration, profile and mobile changes, photo, household and family
  members, vulnerability, verification, duplicate answers, master file, wallet IDs, signature, uploads with a personal
  purpose, requests (create, withdraw, appeal, replace, resubmit), incident reports, evacuation assistance requests,
  relief drafts and intakes, problem reports, privacy requests and account deletion. The actor is the resident's user
  id with `actor_name` "Resident" (their name is not copied); the row lists the field names sent, never values. It is
  filed under the record that changed, also when neither the address nor the answer names it (26 Dec 2026).
- **How:** an `onSend` hook writes one insert in its own short unit of work before the response leaves (no read).
  If the row cannot be written the request answers 500, so data is never disclosed unaudited; for a resident write the
  change has already committed by then (retries are idempotent by `client_uuid` where the route has one).
  `audit-coverage.test.ts` makes every staff GET that returns personal fields, and every non-staff write, either
  audited or listed as not audited with a reason; `personal-data-audit.test.ts` covers the behaviour.
- **Minimised snapshots:** from now on `appendAudit` stores `before`/`after` with personal values replaced by
  `"[withheld]"` (names, birth, contact, address, civil, ID and sector details, and on resident records free text such
  as request remarks or privacy request details). Field names, record ids, statuses, versions and the `changed` lists
  stay, so the trail still says who changed which fields of which record. Rows written before 23 Nov 2026 are unchanged.
- **Records about residents (26 Dec 2026):** there every value is withheld unless `policy.ts` names its field as harmless
  (`KEPT_ON_RESIDENT_RECORDS`: numbers, statuses, dates, amounts, LGU names), so a new field is private until it is named.
  `GET /staff/audit-log` applies the same rules again to each row it sends: rows written before come out clean, and the
  stored rows stay as they are. What staff wrote in their own words about a resident (a reason, remarks) is sent only to
  people who may read every resident's record: the Super Admin, and whole-town staff with the Resident registry.
- **Reading it (26 Dec 2026):** each row names its record and the resident by number, never by name (`records.ts`), and the
  `ip` that is stored is no longer sent.

### Open question for the owner and the Data Protection Officer

Audit rows are never erased by a privacy request (`support/erasure.ts` records `audit_log` as kept: "accountability
record"). Older rows still hold personal values in `before`/`after` (for example a household member's name and
birthdate in `household.member_update`, or a resident's full record in `resident.update`), so an erased resident's
details can remain there indefinitely, and the retention sweep never removes audit rows.
Not changed here; the DPO should decide: (1) keep audit rows as they are for accountability, (2) redact the personal
values in older rows of an erased resident (keeping actor, action, record id and time), or (3) set an audit retention
period (the server refuses one today). Read-audit rows add volume (one per staff read of personal data), which bears on
that period. Until a ruling, new rows are minimised and nothing old is touched.
