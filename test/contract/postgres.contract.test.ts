/**
 * The repository contract against a real Postgres. It needs a database, so it runs only when
 * MILAGROS_PG_TEST_URL is set (e.g. postgres://milagros@127.0.0.1:55432/milagros_test); otherwise it is skipped,
 * like the Firebase emulator tests. Each run uses a schema of its own (`contract_test_<pid>_<random>_<n>`), wiped
 * between tests and dropped at the end, so gates running at the same time on one database never meet. Never point it at
 * real data.
 */
import { after, describe } from 'node:test';
import { PgStore } from '../../src/adapters/data/postgres/pg-store.ts';
import { dropSchemas, schemaName } from '../pg-schemas.ts';
import { repositoryContract } from './repository.contract.ts';

const url = process.env['MILAGROS_PG_TEST_URL'];

if (url) {
  const schema = schemaName('contract_test');
  repositoryContract('postgres', async (clock, ids) => {
    const store = new PgStore({ connectionString: url, schema }, clock, ids);
    await store.clear();
    return store;
  });
  // Each test closes its store (afterEach in the contract), so nothing holds the schema by now.
  after(() => dropSchemas(schema));
} else {
  describe('repository contract: postgres', { skip: 'set MILAGROS_PG_TEST_URL to run against a Postgres' }, () => undefined);
}
