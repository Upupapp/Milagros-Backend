// Initialize historical role/sample grants before extending the catalog. Existing broad defaults must not
// automatically inherit access to newly introduced sensitive functionality.
import './portal/people.ts';
import './portal/roles.ts';
import { tabByKey } from './portal/nav.ts';

/** Add the accepted S01 capability without rewriting the historical vendored model or granting it to anyone. */
export function registerSectionPermissions(): void {
  const residents = tabByKey('residents')!;
  if (!residents.subs.some((s) => s.slug === 'household-vulnerability')) {
    residents.subs.push({ label: 'Household vulnerability', slug: 'household-vulnerability' });
  }
}
