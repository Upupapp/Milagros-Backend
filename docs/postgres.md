# PostgreSQL: schema, migrations, import and tests

Status: implemented and tested locally against PostgreSQL 16 (Phase 2a, built on `feature/production-readiness`; on `main` since).
Nothing here has run against a hosted database, and none of it is production-approved: the hosting provider is the
LGU's choice and still open, production sign-in is blocked until the owner approves an auth provider, and the default
data adapter stays `file`.

## How the adapter stores data

`DATA_ADAPTER=postgres` (`src/adapters/data/postgres/pg-store.ts`) keeps one table per collection in
`src/data/collections.ts`, all in one schema (`DATABASE_SCHEMA`, default `milagros`):

```
<collection> (id text COLLATE "C" PRIMARY KEY, version integer, created_at text, updated_at text, data jsonb)
```

Every field other than the four system columns lives in `data`, so adding a field never needs a migration. A spec's
`unique` keys become unique expression indexes (`<table>__u<n>`), `indexes` become btree indexes (`__i<n>`), `sorted`
fields get a text btree (`__s<n>`), and every table has `(created_at, id)` (`__order`). The DDL is generated in one
place (`ddl.ts`) for both the migrations and on-demand creation.

**Units of work and the write lock.** `store.run(fn)` is one Postgres transaction. Writers are serialised by a
transaction-scoped advisory lock per schema (`pg_advisory_xact_lock(7313001, hash(schema))`), which gives the same
guarantee as the memory adapter's mutex across any number of API instances: concurrent read-modify-write units never
lose an update, and reference numbers stay gapless. Each write runs in a savepoint, so a rejected write (duplicate,
version conflict) leaves the unit usable.

Trade-off, kept on purpose: every write waits for the previous unit of work on the schema to commit, whatever it
touched, and a waiting writer holds a pooled connection. Units take milliseconds, so this is far above one
municipality's traffic, but throughput is one unit at a time per schema. Reads outside a unit never wait. Moving to
row-level locking would mean re-proving every read-modify-write path (counters, reference sequences, unique checks
that span collections) and is not planned. Separate schemas on one database no longer block each other.

**Read units (round 2, item 7, 23 Nov 2026).** Every GET handler used to run in `store.run`, so a page that only reads
queued for the write lock behind every write, and a long write unit (the nightly duplicate scan, an import) held up
every page; a typhoon surge of reads and reports was the bad case. `store.read(fn)` is a unit of work for reads: a
`READ ONLY` transaction at `REPEATABLE READ`, with no advisory lock. Its statements all see one snapshot, taken at its
first statement; because every write unit holds the schema lock until it commits, that snapshot is always a state
between two write units, the same consistency a read under the lock had. A read unit takes only `ACCESS SHARE` table
locks, which nothing a unit of work does conflicts with, so readers never wait for writers and writers never wait for
readers. Writes are exactly as before: still serialised by the lock, still all-or-nothing.

- Any write inside a read unit (insert, update, delete, or a `store.run` started inside it) throws
  `ReadOnlyUnitError` before it reaches the database (and Postgres would refuse it: SQLSTATE 25006). A read called
  inside a write unit joins it and sees its uncommitted writes.
- The memory and file adapters implement the same call; there it takes the same mutex as `run` (their units are
  in-process and short), so behaviour and tests are identical across adapters.
- 103 GET handlers moved to `store.read`. 27 stay in `store.run` because they write: a read audit row
  (`centre_profile.read`, `coordination.read`, `centre_import.results_read`, exports), or a record created on first view (`ensureIndividual`,
  `ensureHousehold`, `ensureVulnerability`, `ensureAssessment`, `ensureChecklist`).
- Long write units are split where they can be: the nightly duplicate scan reads every account in one read unit and
  flags pairs in write units of 50 (`SCAN_BATCH`), each pair checked again on the accounts as they are then; stuck
  advisory deliveries are recovered 500 per unit until none is left; the retention sweep was already batched
  (21e3ffa). An import's rows are already written one short unit per row. Not split, on purpose: an import's
  `finish` and `undo` (one unit each, so an import is undone completely or not at all, with its audit row; an
  import's rows are bounded by its files, at most 5,000 per file), and a SitRep (one unit, so its number and its frozen
  figures go together). The SitRep now reads the families it counts a chunk of 500 ids at a time instead of three
  queries per family, which is what made it long.
- Tests: the repository contract (all three adapters) covers read units; `postgres-store.test.ts` shows four read
  units finishing while a write unit holds the lock (with `lock_timeout` at 300 ms, so a queued read would fail), a
  writer committing while a read unit is open, and the read unit keeping its snapshot.

**Timeouts.** A connection is awaited for at most 10 s; a unit waits at most 30 s for the write lock (`lock_timeout`,
SQLSTATE 55P03); a connection idle inside a transaction for 60 s is closed by the server
(`idle_in_transaction_session_timeout`), releasing the lock. A stuck holder or a down database becomes an error (a 500
`INTERNAL`, logged) instead of a hang; `GET /api/v1/health/ready` answers 503 `degraded`. A connection that fails while
a unit of work holds it (the server closing it on that idle timeout, a restart) fails that unit and never the process:
every checked-out client (store, migrations, import) has its own error listener, and the broken connection is
discarded. Units of work never wait on object storage: uploads store the object before the unit that records it, and
reads of stored objects happen with no unit open (production.md, "When storage is down"), so a slow bucket cannot hold
the write lock.

**Query semantics match the other adapters**, including the edge cases the route suite found: `undefined` in an `in`
list matches rows without the field (used by `command_managed: [false, undefined]` filters), an explicit `null` matches
only an explicit null, and a patch value of `undefined` removes the field. Postgres cannot store U+0000, so a filter
value containing it matches nothing and a range bound is cut at it (`lt: at + "\u0000"`, the delivery log's inclusive
cursor, means `<= at`).

**Errors the port names.** Unique-index violations become `UniqueViolationError` (409 `DUPLICATE` with the key's
fields), a missing row `NotFoundError`, a stale `expected_version` `VersionConflictError`. Writing text Postgres cannot store
(U+0000, which JSON allows) becomes `InvalidValueError`, a 400 `VALIDATION_FAILED` (the memory and file adapters
accept it). Everything else (connection loss, timeouts) is rethrown unchanged.

## Initialising a database: migrations

Migrations are SQL files in `src/adapters/data/postgres/migrations/NNNN_slug.sql`, applied in order, each in its own
transaction with `search_path` set to the target schema, and recorded in `<schema>.schema_migrations` (version, name,
SHA-256 of the file, applied_at). A failing migration rolls back completely and stops the run; re-running applies only
what is pending; an applied file that changed, or an applied version this code does not know, stops the run instead of
guessing. Concurrent migrators (several servers starting with `apply`) wait for each other on an advisory lock.

`0001_baseline_collections.sql` creates every collection table and index. It uses `IF NOT EXISTS`, so it also adopts a
schema whose tables were created on demand before migrations existed (missing tables and indexes are added; existing
rows and same-named indexes are kept).

```sh
export DATABASE_URL=postgres://user:password@host:5432/milagros   # from the host's secret store
export DATABASE_SCHEMA=milagros
npm run db:migrate                 # apply pending migrations (safe to re-run)
npm run db:migrate -- --status     # applied / pending / problems; exit 1 if anything is pending or drifted
```

The role that runs `db:migrate` needs `CREATE` on the database (for the schema) and on the schema. With
`DATABASE_MIGRATIONS=check` the API never runs DDL, so its own role only needs `USAGE` on the schema and
`SELECT, INSERT, UPDATE, DELETE` on its tables (plus `TRUNCATE` for a dev `reset`).

**`DATABASE_MIGRATIONS`** decides who owns the schema when the server starts:

| Value | Behaviour | Default |
|---|---|---|
| `check` | The first use of the store verifies every migration is applied unchanged and refuses otherwise ("run `npm run db:migrate`"). A collection with no table is an error, never an on-demand `CREATE TABLE`. | with `NODE_ENV=production` (where `off` is refused) |
| `apply` | Applies pending migrations at start (one instance at a time), then as `check`. Convenient for one-instance staging. | |
| `off` | No migrations: a collection's table and indexes are created on its first write, as before Phase 2a. An existing table never gets new indexes this way. Local development and tests only. | otherwise |

A schema used with `off` (such as an existing local test environment) keeps working unchanged; to switch it to
`check`, run `npm run db:migrate` against it once.

**Adding a collection or index.** Change `src/data/collections.ts`, then

```sh
npm run db:migration:new -- add_widget_indexes   # writes the next NNNN_add_widget_indexes.sql; no database needed
```

It writes the statements the existing migrations do not have yet: new tables, new indexes, a changed index as
`DROP INDEX` + `CREATE INDEX` with the same name (the name is what maps a unique violation back to its fields), and
`DROP INDEX` for an index no spec declares. It never drops a table: a collection removed from code keeps its table
until someone writes that migration by hand. `test/unit/postgres-migrations.test.ts` fails while collections.ts and
the migration files disagree, so a missing migration cannot pass `npm run check`. Never edit an applied migration;
add a new one. Hand-written statements (data fixes) are fine in a migration; they must not control the transaction (`BEGIN`, `COMMIT`, `ROLLBACK` as statements). A `DO $$ BEGIN ... END $$` block or a function body is fine: what is inside dollar quotes, strings and comments is not checked.
`CREATE INDEX` on a large live table blocks writes to it while it builds; plan that for a quiet window
(`CREATE INDEX CONCURRENTLY` cannot run inside a migration's transaction).

## Importing a JSON file store

`npm run db:import` copies a file store's `DATA_DIR` (`<collection>.json` files) into a migrated schema, keeping each
row's `id`, `version`, `created_at`, `updated_at` and every other field exactly.

```sh
# 1. stop the server using the data dir; 2. migrate the empty target; 3. rehearse; 4. import
npm run db:migrate
npm run db:import -- --from ./data --dry-run
npm run db:import -- --from ./data
```

- **All or nothing.** Every file and row is validated first (file format, known collection, non-empty unique id,
  positive integer version, ISO timestamps, no U+0000). The copy is one transaction under the schema's write lock; any
  invalid row or failed insert (for example a unique-key clash) rolls everything back. `--dry-run` runs every insert and
  rolls back, so it reports the clashes a real run would hit.
- **No duplicates.** The target must be empty. `--skip-existing` allows a non-empty target: rows whose id already
  exists are skipped (never overwritten); a new id that clashes with an existing unique key fails the import.
- **Refuses** a data dir with a `.lock` (a server is using it, or crashed: start and stop it once), an interrupted
  commit (`.transaction.pending`, `.arrival-persist-incomplete`), audit lines that are not in `audit_log.json` yet
  (`audit_log.added.ndjson`: the server stopped without closing its store; start and stop it once), or an unmigrated schema.
- **Summary**: rows / imported / skipped / failed per collection, the first errors per collection, and notes. Exit code
  0 only without problems.
- **Not copied**: uploaded files (move `UPLOADS_DIR` to the bucket separately), and the keys the file store generated
  in `DATA_DIR` (`.wallet-key`, `.files-secret`, `.payments-secret`, `.id-signing-key.pem`, `.auth-secret`). The tool
  names the ones present; set `WALLET_ENC_KEY`, `FILES_URL_SECRET`, `PAYMENTS_WEBHOOK_SECRET`, `ID_SIGNING_KEY`
  (base64 of the PEM) and `AUTH_MOCK_SECRET` to their values, or sealed wallet numbers, signed links, webhooks, ID QR
  codes and mock sessions stop verifying.
- Only use it on synthetic or owner-approved data; never against the local `demo` schema or real records without
  approval.

## Tests on Postgres

All of these need a scratch database (`MILAGROS_PG_TEST_URL`) and skip without it. They create throwaway schemas
(`contract_test_*`, `mig_test_*`, `pgstore_test_*`, `import_test_*`, `jobs_status_*`, `routes_pg_*`) and drop them; the
helper that drops them (`test/pg-schemas.ts`) refuses any other name, so `demo`, `e2e`, `e2e2` or `public` can never be dropped by a test.
Every name carries the process id and a random per-process token (`<prefix>_<pid>_<random>_<n>`), so gates running at
the same time against one database never share a schema. (The repository contract used one fixed `contract_test`
schema until P1-PRE-02 follow-up; two concurrent gates then failed each other's tests. A leftover `contract_test` is
still droppable.)

| What | Command |
|---|---|
| Repository contract (all adapters) + Postgres-only store, migration and import tests | `MILAGROS_PG_TEST_URL=postgres://… npm test` (part of `npm run check`) |
| The whole suite with Postgres instead of the in-memory store | `MILAGROS_PG_TEST_URL=postgres://… npm run test:pg-routes [-- <file filters>]` |

`test:pg-routes` sets `MILAGROS_TEST_DATA_ADAPTER=postgres`; `test/helpers.ts` then gives every app built with the
default store its own schema `routes_pg_<run>_<pid>_<n>`, runs the migrations on it first (as a deployment would;
`MILAGROS_TEST_PG_MIGRATIONS=off` skips that) and starts the app with `DATABASE_MIGRATIONS=off`, because one test-only
collection (`test_only_evacuation_centres` in `test/evacuation-fixtures.ts`) has no migration and must be created on
first write. The schema is dropped when the app closes; the runner drops leftovers. Tests that choose the file adapter
(restart-persistence tests) or pass their own store are unaffected. The `check` and `apply` start-up paths are covered
by `postgres-migrations.test.ts` and `postgres-persistence.test.ts`.
`test/routes/postgres-persistence.test.ts` covers restart persistence and two API instances on one schema over HTTP.

**Results (9 Nov 2026, local Postgres 16, Windows, `TEST_CONCURRENCY=2`).** `npm run check` with
`MILAGROS_PG_TEST_URL` and `MILAGROS_S3_TEST_ENDPOINT`: 1,518 tests, 1,510 pass, 0 fail, 8 skipped (baseline before
Phase 2a: 1,478 / 1,470 / 8). `npm run test:pg-routes`: 1,517 tests, 1,509 pass, 0 fail, 8 skipped, about 19 minutes.

What does not run on Postgres in `test:pg-routes`, and why:

- `test/routes/no-network.test.ts` is skipped: it traps every outbound socket, and the Postgres store is one.
- Files that choose the file adapter on purpose (33 files: restart persistence in a fresh OS process, file-store
  integrity and recovery, the strict synthetic-arrival store) keep it; Postgres restart persistence is covered by
  `postgres-persistence.test.ts` and `postgres-store.test.ts` instead.
- Tests that pass their own store keep it: the live-seam tests that wrap a `MemoryEngine`/`FileStore`
  (`*-live.test.ts`, `emergency-contact-seam`), the relief stock/coverage fixtures, `firebase-support` (onboarding
  needs `MemoryEngine`, below), `events-jobs` and `fcm-channel` (unit level), and the Firebase emulator suites
  (skipped without the emulator anyway).
- The skips are the default run's (Firebase emulator suites without the emulator; parity checks against Admin Portal and
  mobile clones that are not present) plus the no-network suite above, which the runner counts as one skipped test.

Postgres-specific failures the run found and fixed in the adapter: `in` filters with `undefined` (the legacy incident
list and dashboard returned nothing), U+0000 in the delivery log's range bound (500), plus harness fixes (a test-only
collection without a migration, production configs that refuse `DATABASE_MIGRATIONS=off`).

**Concurrency.** The repository contract runs 100 concurrent reference allocations and concurrent read-modify-write
units on one store; `postgres-store.test.ts` runs 30 read-modify-write units across two stores (two instances) on one
schema without a lost update, checks that the lock is per schema and that `lock_timeout` fails a waiting writer; and
`postgres-persistence.test.ts` races two API instances over HTTP (exactly one of two version-checked writes wins;
concurrent reports get distinct references). Not measured: throughput under sustained load (run the k6 smoke against
a staging database once one exists).

## Firebase citizen onboarding is memory-store only

`FIREBASE_CITIZEN_ONBOARDING=true` (staging only) refuses to start unless the store is the in-memory engine
(`src/container.ts`). `CitizenOnboarding` (`src/wiring/citizen-onboarding.ts`) treats Firestore as the record of
truth for newly registered citizens and the local store as a per-process, disposable projection of it. It uses four
`MemoryEngine` internals:

1. `beforeProjectionCommit`: a pre-commit hook with every changed row's before/after for the unit of work; it writes
   the citizen's bundle to Firestore in a Firestore transaction and rejects the local commit if that fails.
2. `projectAuthority`: writes Firestore's rows as they are (ids, versions, timestamps), skipping that hook.
3. `coll(name).rows`: reads committed state outside the unit of work.
4. An in-process `tracked` map of the bundles (and revisions) this process projected, used to detect stale writes.

The adapter-level pieces could be added to `PgStore` (a commit hook fed by each write's before/after, and an as-is row
writer like the import's). What cannot be decided in code is the authority model once the projection is durable and
shared: with Postgres, (a) another API instance can change a projected citizen without having it in its `tracked`
map, so the change never reaches Firestore and the records diverge; (b) after a restart Postgres still holds rows whose
authority is Firestore while `tracked` is empty; (c) a projection can overwrite another instance's newer write. Making
it safe needs either Postgres as the system of record (Firestore onboarding reduced to identity linking) or Firestore
staying authoritative with the tracking state in the database and the Firestore transaction run while holding the
schema's write lock (an external network call inside every citizen write). Both are auth/provider decisions for the
owner, so nothing was changed; Postgres works with mock auth and with Firebase auth for pre-provisioned identities,
just not with Firebase onboarding.

## Before production (not done here)

- Choose the host (managed Postgres with backups, point-in-time recovery and TLS); set `DATABASE_URL` from its secret
  store and run `npm run db:migrate` as a separate, privileged step of each release.
- Owner-approved auth provider (production sign-in is blocked today) and the onboarding authority decision above.
- A restore drill, connection limits per instance (`DATABASE_POOL_MAX` × instances below the server's
  `max_connections`), and the k6 smoke against staging.
