# Security notes (Sprint 28)

- **Dependency audit:** at freeze (4 Oct 2026) `npm audit` and `npm audit --omit=dev` both report 0 vulnerabilities. Re-run on every dependency change.
- **Headers:** set on every response by `src/plugins/security.ts` (see the API changelog). HSTS is sent only in production.
- **Rate limits:** per user or IP and per route class, configured through `RATE_LIMIT*` env. They are off by default only under `NODE_ENV=test`.
- **Body caps:** JSON bodies are limited to 1 MB. Multipart allows 1 file and 5 fields with per-purpose size limits, and file types are sniffed from the bytes.
- **Auth:** mock tokens are HS256 with `token_version` revocation. Mock auth is refused in production.
- **Audit:** every staff write writes exactly one audit row. This is enforced at runtime outside production (`AUDIT_INVARIANT`) and in `audit-coverage.test.ts`, which has a case for each staff write route.
- **Personal data:**
  - Wallet ID numbers are AES-GCM sealed.
  - Private files are reachable only through short-lived signed URLs.
  - Privacy exports and CSV exports can be opened only by their owner.
  - CSV cells are neutralised against formula injection.
  - Responses to requests with a token are `no-store`.
- **Retention:** the daily `retention.sweep` acts only on rules the LGU has set to delete, and only on finished records. Resident profiles leave only through a deletion request.
- **Load smoke (local, memory adapter):** 1,000 requests at concurrency 20 gave about 1,800 rps with p50 9 ms, p95 20 ms and p99 42 ms (`scripts/load-smoke.mjs`). k6 is not installed on the build box, so `load/k6-smoke.js` is ready but has not been run.
