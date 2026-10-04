import type { DataStore } from '../ports/repository.ts';
import { seedReference } from './reference.ts';

/** Everything `npm run seed` loads. Synthetic data only. Later sprints add demo users, catalogue, content, … */
export async function seedAll(store: DataStore) {
  return { reference: await seedReference(store) };
}
