// Where the read-only client clones are, for the client-parity checks (test/unit/*parity*, test/unit/reference.test.ts)
// and the gate's PARITY SKIPPED notice (scripts/run-tests.mjs). One place, so the tests and the notice agree.
//
//   MILAGROS_ADMIN_REPO   path to a Milagros-Admin-Portal checkout
//   MILAGROS_MOBILE_REPO  path to a Milagros-Mobile checkout (the repo root, which holds Milagros-Mobile-App/)
//   MILAGROS_CLIENTS_DIR  a folder holding both, named Milagros-Admin-Portal and Milagros-Mobile (default: ../src)
//
// Nothing here is required: when a clone is absent its live checks skip, and the gate says so out loud.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.env.MILAGROS_CLIENTS_DIR ?? resolve(process.cwd(), '../src');
export const ADMIN_REPO = resolve(process.env.MILAGROS_ADMIN_REPO ?? resolve(root, 'Milagros-Admin-Portal'));
export const MOBILE_REPO = resolve(process.env.MILAGROS_MOBILE_REPO ?? resolve(root, 'Milagros-Mobile'));

/** A clone counts as present when the files the parity checks read are there, not just the folder. */
export const adminPresent = () => existsSync(resolve(ADMIN_REPO, 'src/app/core/nav.ts'));
export const mobilePresent = () => existsSync(resolve(MOBILE_REPO, 'Milagros-Mobile-App/lib/services/mock_catalog.dart'));
