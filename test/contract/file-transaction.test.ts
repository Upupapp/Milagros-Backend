import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, renameSync, mkdirSync, rmdirSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { FileStore } from '../../src/adapters/data/file/file-store.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
interface TestRow extends Row {
  value: string;
}
const a = defineCollection<TestRow>('stock_transaction_a'),
  b = defineCollection<TestRow>('stock_transaction_b'),
  clock = new ManualClock('2026-10-17T00:00:00Z');
function cleanup(dir: string) {
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith('mil-stock-transaction-'))
    throw Error('Unexpected generated test directory');
  rmSync(dir, { recursive: true, force: true });
}
it('mid-publish filesystem failure fences current process; restart completes ALL durable collections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mil-stock-transaction-'));
  let store: FileStore | undefined;
  try {
    store = FileStore.open(dir, clock, randomIdGen);
    const one = await store.repo(a).insert({ value: 'before' }),
      two = await store.repo(b).insert({ value: 'before' });
    const target = join(dir, b.name + '.json');
    renameSync(target, target + '.saved');
    mkdirSync(target);
    await assert.rejects(
      store.run(async (tx) => {
        await tx.repo(a).update(one.id, { value: 'after' }, 1);
        await tx.repo(b).update(two.id, { value: 'after' }, 1);
      }),
    );
    assert(existsSync(join(dir, '.transaction.pending')));
    assert.equal(JSON.parse(readFileSync(join(dir, a.name + '.json'), 'utf8')).rows[0].value, 'after');
    assert.equal(await store.ready(), false);
    await assert.rejects(
      store.run((tx) => tx.repo(a).get(one.id)),
      /interrupted/,
    );
    await store.close();
    rmdirSync(target);
    store = FileStore.open(dir, clock, randomIdGen);
    assert.equal((await store.repo(a).require(one.id)).value, 'after');
    assert.equal((await store.repo(b).require(two.id)).value, 'after');
    assert(!existsSync(join(dir, '.transaction.pending')));
    assert.equal(await store.ready(), true);
  } finally {
    await store?.close();
    cleanup(dir);
  }
});
it('invalid pending commit is preserved and refuses startup without leaving an owned lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mil-stock-transaction-'));
  try {
    writeFileSync(
      join(dir, '.transaction.pending'),
      JSON.stringify({ format: 1, collections: [{ format: 1, collection: '../escape', rows: [] }] }),
    );
    assert.throws(() => FileStore.open(dir, clock, randomIdGen), /Invalid pending transaction/);
    assert(existsSync(join(dir, '.transaction.pending')));
    assert(!existsSync(join(dir, '.lock')));
  } finally {
    cleanup(dir);
  }
});

const validRow = { id: 'generated-row', version: 1, created_at: '2026-10-17T00:00:00Z', updated_at: '2026-10-17T00:00:00Z' };
const validPart = { format: 1, collection: a.name, rows: [validRow] };
const invalidParts: Record<string, unknown> = {
  'missing collection': { format: 1, rows: [] },
  'numeric collection': { format: 1, collection: 123, rows: [] },
  'null entry': null,
  'null row': { ...validPart, rows: [null] },
  'array row': { ...validPart, rows: [[]] },
  'missing identity': { ...validPart, rows: [{ version: 1 }] },
  'non-string identity': { ...validPart, rows: [{ ...validRow, id: 1 }] },
  'empty identity': { ...validPart, rows: [{ ...validRow, id: '' }] },
  'duplicate identity': { ...validPart, rows: [validRow, validRow] },
  'invalid version': { ...validPart, rows: [{ ...validRow, version: 0 }] },
  'fractional version': { ...validPart, rows: [{ ...validRow, version: 1.5 }] },
  'invalid timestamp': { ...validPart, rows: [{ ...validRow, created_at: 'invalid' }] },
  'missing timestamp': { ...validPart, rows: [{ id: 'generated-row', version: 1 }] },
};
for (const [label, part] of Object.entries(invalidParts)) {
  it(`rejects ${label} before publishing even a preceding valid entry; preserves all bytes`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'mil-stock-transaction-'));
    try {
      const original = JSON.stringify({ ...validPart, rows: [{ ...validRow, value: 'before' }] }) + '\n';
      writeFileSync(join(dir, a.name + '.json'), original);
      const journal = JSON.stringify({ format: 1, collections: [{ ...validPart, collection: b.name }, part] });
      writeFileSync(join(dir, '.transaction.pending'), journal);
      assert.throws(() => FileStore.open(dir, clock, randomIdGen), /Invalid pending transaction/);
      assert.equal(readFileSync(join(dir, a.name + '.json'), 'utf8'), original);
      assert.equal(readFileSync(join(dir, '.transaction.pending'), 'utf8'), journal);
      assert.deepEqual(readdirSync(dir).sort(), ['.transaction.pending', a.name + '.json'].sort());
    } finally {
      cleanup(dir);
    }
  });
}
