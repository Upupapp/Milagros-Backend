# Rules for anyone (human or agent) working in this repo

1. **Synthetic data only.** Never commit a real person's name, address, ID number, ID scan, photo or signature.
   Demo residents use the mobile app's synthetic 9xxx identities (`MM-RES-2024-9001`, `-9002`); demo staff are the
   Admin Portal's role-named sample people (`core/access.ts` `PEOPLE`).
2. **Never invent a status label.** Statuses come from the mobile app's `lib/theme/app_status.dart` (17 canonical
   labels, pinned by `test/fixtures/app-status-labels.json` from Sprint 2). If a label is missing, raise it; do not add one.
3. **No real infrastructure** in the core sprints: no cloud servers, Postgres, Firebase (Auth or FCM), payment
   providers or deploys. Every external concern is a port in `src/ports/` with a local adapter.
4. **No secrets in git.** Only `.env.example` is committed. `.env.local`, `data/` and `uploads/` are ignored.
5. **No GitHub Actions.** The gate is `npm run check` (typecheck + ESLint + node:test + Redocly OpenAPI lint), run by
   the pre-push hook in `.githooks/` (installed by `npm install`).
6. **Every route** has zod request/response schemas (they become `/openapi.json`), an `operationId`, a summary, a
   documented 4xx using the error envelope, and tests (happy path, validation, auth/scope).
7. Pushing, merging and deploying need Paul's approval through the Engineering Lead (Aryhan Milagros).
