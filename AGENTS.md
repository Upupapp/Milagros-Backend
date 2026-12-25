# Rules for anyone (human or agent) working in this repo

1. **Synthetic data only.** Never commit a real person's name, address, ID number, ID scan, photo or signature.
   Demo residents use the mobile app's synthetic 9xxx identities (`MM-RES-2024-9001`, `-9002`); demo staff are the
   Admin Portal's role-named sample people (`core/access.ts` `PEOPLE`).
2. **Never invent a status label.** Statuses come from the mobile app's `lib/theme/app_status.dart` (17 canonical
   labels, pinned by `test/fixtures/app-status-labels.json` from Sprint 2). If a label is missing, raise it; do not add one.
3. **Local by default, real adapters opt-in.** Every external concern is a port in `src/ports/`, and the local
   adapters are the defaults (and what the tests run). Real adapters exist behind config but none is approved for
   production: Firebase Auth (`AUTH_PROVIDER=firebase`, staging only; the config refuses it with `NODE_ENV=production`)
   and FCM push (`NOTIFY=fcm`), Postgres (`DATA_ADAPTER=postgres`, `src/adapters/data/postgres/`), S3-compatible storage
   (`STORAGE=s3`, `src/adapters/storage/s3.ts`) and Semaphore SMS (`src/adapters/alerts/semaphore.ts`) are all on `main`,
   each opt-in. There is no payment provider; advisory SMS (`SMS_PROVIDER=semaphore` or `firebase-twilio`, docs/sms.md) is opt-in and off by default,
   and the hosting provider is undecided (the LGU's choice). Do not stand up cloud servers or deploy (rule 7).
   Production settings, keys and every env var are in `docs/production.md`; a new setting needs a line in `.env.example`
   and a row there (`test/unit/settings-docs.test.ts`).
4. **No secrets in git.** Only `.env.example` is committed. `.env.local`, `data/` and `uploads/` are ignored.
5. **No GitHub Actions.** The gate is `npm run check` (typecheck + ESLint + Prettier check + node:test + Redocly OpenAPI
   lint), run by the pre-push hook in `.githooks/` (installed by `npm install`). Run `npm run format` before committing.
6. **Every route** has zod request/response schemas (they become `/openapi.json`), an `operationId`, a summary, a
   documented 4xx using the error envelope, and tests (happy path, validation, auth/scope).
7. Pushing, merging and deploying need Paul's approval through the Engineering Lead (Aryhan Milagros).
   Standing exception (25 Dec 2026), **staging and its portal only**: whoever holds the staging deploy token may release
   `main` at any time with `npm run release` in the portal repository (its docs/DEPLOY.md). So push to `main` only what
   may go live, and push the portal first when a change needs both.
8. **Boundaries.** Modules reach infrastructure only through `src/ports/`; only `src/container.ts`, `src/app.ts` and
   `src/wiring/` import concrete adapters or wire modules together. A module may use another module's services and
   schemas, never its routes. `test/unit/architecture.test.ts` checks this.
9. **Errors.** Throw `AppError(status, CODE, message, details?)` (or let a data-layer error reach the handler); every
   error leaves as `{error:{code,message,details}}`. Never swallow an error: catch only the specific error you
   handle (`UniqueViolationError`, a 404 `AppError`, an `AuthError` via `rethrowAuthError`) and rethrow the rest.
10. **Queries.** Do not scan a whole collection on a request path. Use `find` / `countBy` / `project` and declare
    the index in `src/data/collections.ts`, then add the Postgres migration for it (`npm run db:migration:new -- <slug>`;
    `test/unit/postgres-migrations.test.ts` fails until you do); never edit a migration that has been applied anywhere.
    Anything that writes per resident (fan-out) goes through a job in chunks of at most `FANOUT_CHUNK`. Re-run
    `npm run bench` when you touch a hot path.
11. **Dead code.** Run `npx -y knip@5` before a cleanup PR; do not export what only one file uses.
12. **Vendored client files.** `src/modules/access/portal/{nav,roles,people}.ts`, the service-definition schema and
    `src/seed/mobile-catalog.json` are copies of Admin Portal and mobile files. Do not edit them by hand: change the
    client, re-vendor, and run `npm run parity:refresh` (README, "Client parity"). The gate fails on a vendored file
    that no longer matches `test/fixtures/client-parity.json`. Who gets a withheld sub function
    (`src/modules/access/portal/defaults.ts`) is an owner decision, never a code change on its own.
