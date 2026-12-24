/**
 * The Postgres store's WHERE (src/adapters/data/postgres/where.ts), checked as SQL text without a database.
 *
 * 11 Dec 2026 (production readiness): a unique key's index is on `NULLIF(data->'f', 'null'::jsonb)`, so an equality
 * written as `data->'f' = $1` could not use it and every lookup by a unique key was a sequential scan. An equality or IN
 * on a unique key's field is now written over the index's own expression; the results are unchanged (the repository
 * contract, test/contract/postgres.contract.test.ts, runs the same reads against a real database when one is set).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { collectionDdl, uniqueKeyExpr } from '../../src/adapters/data/postgres/ddl.ts';
import { buildWhere, keyLookupFields } from '../../src/adapters/data/postgres/where.ts';
import { C } from '../../src/data/collections.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';

interface Widget extends Row {
  /** Optional: a row written before the field existed has none (IN with undefined finds it). */
  sku?: string | null;
  owner: string;
  shelf: string;
  colour: string;
  tag: string;
}
const Widgets = defineCollection<Widget>('widgets', [['sku'], ['owner', 'shelf']], { indexes: [['shelf'], ['colour']] });
const keyed = keyLookupFields(Widgets);
const where = (q: Parameters<typeof buildWhere<Widget>>[0]) => buildWhere<Widget>(q, keyed);

describe('postgres store WHERE: lookups by a unique key can use its index', () => {
  it('the equality is written over the exact expression the unique index is built on', () => {
    assert.equal(uniqueKeyExpr('sku'), "NULLIF(data->'sku', 'null'::jsonb)");
    const ddl = collectionDdl(Widgets).find((s) => s.name === 'widgets__u0')!.sql;
    assert.ok(ddl.includes(`((${uniqueKeyExpr('sku')}))`), ddl);
    assert.deepEqual(where({ where: { sku: 'W-1' } }), {
      sql: ` WHERE ${uniqueKeyExpr('sku')} = $1::jsonb`,
      params: ['"W-1"'],
    });
  });

  it('every field of a unique key, except one a plain index already serves', () => {
    assert.deepEqual([...keyed].sort(), ['owner', 'sku']);
    // A composite key: both parts over the index expression, so the two-column unique index serves the pair.
    assert.deepEqual(where({ where: { owner: 'o-1', shelf: 'A' } }), {
      sql: ` WHERE ${uniqueKeyExpr('owner')} = $1::jsonb AND data->'shelf' = $2::jsonb`,
      params: ['"o-1"', '"A"'],
    });
    // Fields with only a plain index, or none, keep the plain form (the plain index is on data->'f').
    assert.deepEqual(where({ where: { colour: 'red', tag: 't' } }), {
      sql: " WHERE data->'colour' = $1::jsonb AND data->'tag' = $2::jsonb",
      params: ['"red"', '"t"'],
    });
    // Real specs: a resident account by its sign-in; a staff profile by person_id keeps the plain index of migration 0017.
    assert.ok(keyLookupFields(C.residentAccounts).has('user_id'));
    assert.ok(keyLookupFields(C.staffProfiles).has('user_id'));
    assert.ok(!keyLookupFields(C.staffProfiles).has('person_id'));
    assert.ok(keyLookupFields(C.families).has('owner_account_id'));
    assert.ok(!keyLookupFields(C.families).has('barangay_id'));
    // A resend's duplicate check and a recorder's own list (S3.18) both use the unique index actor_user_id leads.
    for (const spec of [C.normalArrivalCommands, C.normalTransferCommands, C.normalCheckoutCommands])
      assert.ok(keyLookupFields(spec).has('actor_user_id') && keyLookupFields(spec).has('client_uuid'), spec.name);
  });

  it('IN uses the index expression too, unless the list holds null', () => {
    assert.deepEqual(where({ in: { sku: ['W-1', 'W-2'] } }), {
      sql: ` WHERE ${uniqueKeyExpr('sku')} = ANY($1::jsonb[])`,
      params: [['"W-1"', '"W-2"']],
    });
    assert.deepEqual(where({ in: { sku: ['W-1', null] } }), {
      sql: " WHERE data->'sku' = ANY($1::jsonb[])",
      params: [['"W-1"', 'null']],
    });
    assert.deepEqual(where({ in: { sku: ['W-1', undefined] } }), {
      sql: ` WHERE (${uniqueKeyExpr('sku')} = ANY($1::jsonb[]) OR NOT (data ? 'sku'))`,
      params: [['"W-1"']],
    });
    assert.deepEqual(where({ in: { sku: [] } }), { sql: ' WHERE FALSE', params: [] });
  });

  it('keeps every other meaning: null, NUL, system columns, ranges', () => {
    // An explicit null matches a stored JSON null, which NULLIF would hide: the plain form stays.
    assert.deepEqual(where({ where: { sku: null } }), { sql: " WHERE data->'sku' = $1::jsonb", params: ['null'] });
    assert.deepEqual(where({ where: { sku: 'a\u0000b' } }), { sql: ' WHERE FALSE', params: [] });
    assert.deepEqual(where({ where: { id: 'x', sku: undefined } }), { sql: ' WHERE id = $1', params: ['x'] });
    assert.deepEqual(where({ range: { field: 'sku', gte: 'A', lt: 'B' } }), {
      sql: " WHERE jsonb_typeof(data->'sku') = 'string' AND (data->>'sku') COLLATE \"C\" >= $1 AND (data->>'sku') COLLATE \"C\" < $2",
      params: ['A', 'B'],
    });
    // Without the spec's keys (the default), nothing changes from before.
    assert.deepEqual(buildWhere<Widget>({ where: { sku: 'W-1' } }), { sql: " WHERE data->'sku' = $1::jsonb", params: ['"W-1"'] });
  });
});
