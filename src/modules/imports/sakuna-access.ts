/**
 * Sakuna history imports (Kim, 20 Nov 2026; Sakuna restructure step 8): who may import past disasters, incident reports
 * and evacuee lists. Sakuna › Reports & executive View and the Import records action (given to no role; the Super Admin
 * has every action, and Access control grants it to others).
 */
import { can, canOpenSub } from '../access/engine.ts';
import { subSlug } from '../access/portal/nav.ts';
import type { Person } from '../access/portal/types.ts';

export const SAKUNA_TAB = 'sakuna';
export const SAKUNA_SUB = 'Reports & executive';
export const IMPORT_RECORDS = 'Import records';

export const canImportSakuna = (p: Person) =>
  p.superAdmin ||
  (canOpenSub(p, SAKUNA_TAB, subSlug(SAKUNA_SUB)) &&
    can(p, SAKUNA_TAB, SAKUNA_SUB, 'View') &&
    can(p, SAKUNA_TAB, SAKUNA_SUB, IMPORT_RECORDS));
export const municipal = (p: Person) => p.superAdmin || p.scope === 'lgu';
