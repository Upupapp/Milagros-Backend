import { resolve } from 'node:path';

/** Read-only clones of the client repos, used only by parity tests (skipped when absent). */
const root = process.env.MILAGROS_CLIENTS_DIR ?? resolve(process.cwd(), '../src');
export const MOBILE_REPO = resolve(root, 'Milagros-Mobile');
export const ADMIN_REPO = resolve(root, 'Milagros-Admin-Portal');
