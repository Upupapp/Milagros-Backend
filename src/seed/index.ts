import type { AuthProvider } from '../ports/auth.ts';
import type { DataStore } from '../ports/repository.ts';
import { seedDemoUsers } from './demo.ts';
import { seedReference } from './reference.ts';

/** Everything `npm run seed` loads. Synthetic data only. Later sprints add demo users, catalogue, content, … */
export async function seedAll(store: DataStore, auth: AuthProvider) {
  return { reference: await seedReference(store), demo_users: await seedDemoUsers(store, auth) };
}
