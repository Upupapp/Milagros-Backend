/**
 * The repository contract against a real Postgres. It needs a database, so it runs only when
 * MILAGROS_PG_TEST_URL is set (e.g. postgres://milagros@127.0.0.1:55432/milagros_test); otherwise it is skipped,
 * like the Firebase emulator tests. The database is wiped between tests: never point it at real data.
 */
import { describe } from 'node:test';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { repositoryContract } from './repository.contract.ts';

const url = process.env['MILAGROS_PG_TEST_URL'];

if (url) {
  repositoryContract('postgres', async (clock, ids) => {
    const store = new PgStore({ connectionString: url, schema: 'contract_test' }, clock, ids);
    await store.clear();
    return store;
  });
} else {
  describe('repository contract: postgres', { skip: 'set MILAGROS_PG_TEST_URL to run against a Postgres' }, () => undefined);
}
