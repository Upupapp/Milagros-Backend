import type pg from 'pg';

/** A pooled client checked out for a transaction, with a connection-error listener for as long as it is out. */
export interface CheckedOut {
  client: pg.PoolClient;
  /** Returns the client to the pool, or destroys it when `err` is given or the connection failed while it was out. */
  release(err?: Error): void;
}

/**
 * Checks out a client that cannot crash the process. pg-pool listens for `'error'` only on idle clients and removes
 * that listener at checkout, so a connection error while the client is checked out (the server closing it for
 * `idle_in_transaction_session_timeout`, a restart, `pg_terminate_backend`) would be an unhandled `'error'` event and
 * the process would exit. The listener here only records the error: the unit of work that holds the client fails on
 * its next statement (pg rejects queries on a broken connection), and the client is destroyed on release instead of
 * going back to the pool.
 */
export async function checkout(pool: pg.Pool): Promise<CheckedOut> {
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (err: Error) => {
    lost ??= err;
  };
  client.on('error', onError);
  return {
    client,
    release(err) {
      client.off('error', onError);
      client.release(err ?? lost);
    },
  };
}
