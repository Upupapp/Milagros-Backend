/**
 * Throwaway Postgres schemas for tests that need a real database (MILAGROS_PG_TEST_URL). Every name starts with a
 * test prefix and carries the process id, so parallel test files never share one, and tests drop what they create.
 * Never point MILAGROS_PG_TEST_URL at a database that holds real data.
 */
import pg from 'pg';

export const PG_URL = process.env['MILAGROS_PG_TEST_URL'];
export const PG_SKIP = PG_URL ? false : 'set MILAGROS_PG_TEST_URL to run against a Postgres';

let n = 0;
/** A schema name nobody else uses: `<prefix>_<pid>_<n>`. */
export function schemaName(prefix: string): string {
  return `${prefix}_${process.pid}_${++n}`;
}

async function withClient<R>(fn: (c: pg.Client) => Promise<R>): Promise<R> {
  const c = new pg.Client({ connectionString: PG_URL });
  await c.connect();
  try {
    await c.query('SET client_min_messages = warning');
    return await fn(c);
  } finally {
    await c.end();
  }
}

export async function dropSchemas(...schemas: string[]): Promise<void> {
  if (!PG_URL || !schemas.length) return;
  for (const s of schemas) if (!/^[a-z_][a-z0-9_]*$/.test(s) || s === 'demo' || s === 'public') throw new Error(`refusing to drop schema ${s}`);
  // One statement (one transaction) per schema: a migrated schema has ~1,000 objects to lock.
  await withClient(async (c) => {
    for (const s of schemas) await c.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
  });
}

export async function sql<T extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withClient(async (c) => (await c.query<T>(text, params)).rows);
}
