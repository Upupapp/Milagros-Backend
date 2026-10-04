# Changelog

API contract history lives in [`docs/api-changelog.md`](docs/api-changelog.md); app-facing gaps in
[`docs/mobile-contract-gaps.md`](docs/mobile-contract-gaps.md). This file records repository-level changes.

## 1.0.1 — v1 review sweep (4 Oct 2026, branch `refactor/v1-review-sweep`)

**Contract:** none. `docs/openapi-v1.json` regenerates identical and the v1 freeze test passes. Mobile app: not
affected. Admin Portal: no shape change; staff-visible behaviour notes are listed in `docs/api-changelog.md` 1.0.1
(chunked broadcast `Sending` phase and cancel-while-sending, advisory/opt-in notices written by jobs, delivery-log
barangay recorded at push time and newest-id tie order, register-time duplicate check on indexed candidates).

**Data layer and hot paths**
- Indexed memory/file engine: per-unit-of-work row deltas, lazily built hash and sorted indexes, O(1) unique checks,
  revision counters. New port methods `find`, `countBy`, `project`, `DataStore.revision`; indexes declared on 34
  collections. Contract suite extended (indexed vs unindexed parity, unique keys inside a unit of work, revisions).
- Dashboard, work queue, CSV export, delivery log and broadcast stats read through indexes with the staff scope
  pushed down (`scopeIn`) instead of scanning whole collections; `/staff/search` caches its index per scope by revision.
- Broadcast fan-out and opt-in/advisory notices run as `broadcast.chunk` / `notify.fanout` jobs of ≤ 200 recipients.
- Duplicate scan uses blocking keys (birthdate, surname + birth year, mobile, email) instead of all pairs.
- `bench/hot-paths.ts` (`npm run bench`) with before/after results in `bench/results/`.

**Cleanup**
- Dead code removed (unused constants, helpers, barrel re-exports); ~200 internal-only symbols no longer exported;
  `knip.json` for `npx -y knip@5`.
- Boundaries: cross-module event handlers moved to `src/wiring/`; payment simulation via an optional port capability
  instead of `instanceof` on the mock adapter; shared schemas moved to their owning module;
  `test/unit/architecture.test.ts` enforces the rules.
- Shared helpers: `lib/pagination`, `lib/objects.definedOnly`, `lib/time`, `lib/casing`, `rethrowAuthError`,
  `assertAudienceInScope`.
- Errors: no swallowed errors (household lookup, replay races, CSV export failures), each 5xx logged once.

**Tests:** 477 → 503.
