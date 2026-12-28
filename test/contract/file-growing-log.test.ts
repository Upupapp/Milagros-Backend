import { it } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDED, FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { randomIdGen } from '../../src/ports/idgen.ts';
import { defineCollection, type Row } from '../../src/ports/repository.ts';

/**
 * The audit log only grows, so the file store adds its new rows to a second file instead of writing all of it again
 * (29 Dec 2026). These tests stop the server at every moment that matters: nothing saved may be lost, come twice or
 * come back after it was removed.
 */
interface TestRow extends Row {
  value: string;
}
const log = defineCollection<TestRow>('audit_log');
const things = defineCollection<TestRow>('growing_things');
const others = defineCollection<TestRow>('growing_others');
const clock = new ManualClock('2026-12-29T00:00:00Z');
const PENDING = '.transaction.pending';

const dirs: string[] = [];
const newDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mil-growing-log-'));
  dirs.push(dir);
  return dir;
};
const open = (dir: string) => FileStore.open(dir, clock, randomIdGen);
const base = (dir: string) => join(dir, 'audit_log.json');
const second = (dir: string) => join(dir, 'audit_log' + ADDED);
const inBase = (dir: string) => (JSON.parse(readFileSync(base(dir), 'utf8')) as { rows: TestRow[] }).rows.map((r) => r.value);
/** The files as they are at this moment: what a server finds that starts after this one was killed. */
const killed = (dir: string) => {
  const copy = newDir();
  cpSync(dir, copy, { recursive: true });
  rmSync(join(copy, '.lock'), { force: true });
  return copy;
};
const values = async (s: FileStore, spec = log) => (await s.repo(spec).find({})).map((r) => r.value).sort();
/** Opens the files, reads the log and closes again. */
const logOf = async (dir: string) => {
  const s = open(dir);
  const found = await values(s);
  await s.close();
  return found;
};
process.on('exit', () => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

it('a new line of the log is added to the second file; closing puts all of it in the one file', async () => {
  const dir = newDir();
  let s = open(dir);
  await s.repo(log).insert({ value: 'a' });
  await s.close();
  assert.deepEqual(inBase(dir), ['a']);
  assert.equal(existsSync(second(dir)), false);

  s = open(dir);
  const before = readFileSync(base(dir), 'utf8');
  await s.repo(log).insert({ value: 'b' });
  await s.repo(log).insert({ value: 'ñ “c”\n' });
  assert.equal(readFileSync(base(dir), 'utf8'), before, 'the whole log is not written again');
  assert.equal(readFileSync(second(dir), 'utf8').trimEnd().split('\n').length, 2);
  await s.close();
  assert.deepEqual(inBase(dir).sort(), ['a', 'b', 'ñ “c”\n']);
  assert.equal(existsSync(second(dir)), false);
});

it('a server that is killed loses no line, and the next start puts them in the one file', async () => {
  const dir = newDir();
  const s = open(dir);
  await s.repo(log).insert({ value: 'a' });
  await s.repo(log).insert({ value: 'b' });
  const copy = killed(dir);
  await s.close();
  const again = open(copy);
  assert.deepEqual(await values(again), ['a', 'b']);
  assert.deepEqual(inBase(copy).sort(), ['a', 'b']);
  assert.equal(existsSync(second(copy)), false);
  await again.repo(log).insert({ value: 'c' });
  await again.close();
  assert.deepEqual(await logOf(copy), ['a', 'b', 'c']);
});

it('a last line that was cut off is left out; a broken line in the middle stops the start', async () => {
  const dir = newDir();
  const s = open(dir);
  await s.repo(log).insert({ value: 'a' });
  await s.repo(log).insert({ value: 'b' });
  const cut = killed(dir);
  const garbled = killed(dir);
  const middle = killed(dir);
  await s.close();

  appendFileSync(second(cut), '[{"id":"half","value":"ha');
  assert.deepEqual(await logOf(cut), ['a', 'b']);
  appendFileSync(second(garbled), '\0\0\0\0"}]\n');
  assert.deepEqual(await logOf(garbled), ['a', 'b']);

  const lines = readFileSync(second(middle), 'utf8').split('\n');
  writeFileSync(second(middle), [lines[0]!.slice(0, 20), ...lines.slice(1)].join('\n'));
  assert.throws(() => open(middle), /line 1 is not a Milagros data line/);
  assert.equal(existsSync(join(middle, '.lock')), false);
});

it('a record and its log line are saved together or not at all, also when the server stops in between', async () => {
  const dir = newDir();
  const s = open(dir);
  const [one, two] = await s.run(async (tx) => [
    await tx.repo(things).insert({ value: 'before' }),
    await tx.repo(others).insert({ value: 'before' }),
  ]);
  await s.repo(log).insert({ value: 'first' });
  // The second record's file can't be put in its place: the commit is durable, but its files are not all there.
  const target = join(dir, 'growing_others.json');
  rmSync(target);
  mkdirSync(target);
  await assert.rejects(
    s.run(async (tx) => {
      await tx.repo(things).update(one!.id, { value: 'after' }, 1);
      await tx.repo(others).update(two!.id, { value: 'after' }, 1);
      await tx.repo(log).insert({ value: 'second' });
    }),
  );
  assert.equal(await s.ready(), false);
  await assert.rejects(
    s.run((tx) => tx.repo(log).find({})),
    /interrupted/,
  );
  await s.close();
  assert.equal(existsSync(join(dir, PENDING)), true);
  assert.equal(existsSync(second(dir)), true, 'closing after an interrupted commit leaves the files as they are');
  rmdirSync(target);

  const again = open(dir);
  assert.deepEqual(await values(again, things), ['after']);
  assert.deepEqual(await values(again, others), ['after']);
  assert.deepEqual(await values(again), ['first', 'second']);
  assert.equal(existsSync(join(dir, PENDING)), false);
  await again.close();
});

it('a redo record that was already carried out adds its line only once', async () => {
  const dir = newDir();
  const s = open(dir);
  await s.repo(log).insert({ value: 'first' });
  const at = readFileSync(second(dir)).length;
  await s.repo(log).insert({ value: 'second' });
  const row = (await s.repo(log).find({ where: { value: 'second' } }))[0]!;
  const redo = { format: 1, collections: [{ format: 1, collection: 'audit_log', added: [row], at }] };
  const done = killed(dir);
  const half = killed(dir);
  const longer = killed(dir);
  const wrong = killed(dir);
  await s.close();

  writeFileSync(join(done, PENDING), JSON.stringify(redo));
  assert.deepEqual(await logOf(done), ['first', 'second']);

  const bytes = readFileSync(second(half));
  writeFileSync(second(half), bytes.subarray(0, at + 9));
  writeFileSync(join(half, PENDING), JSON.stringify(redo));
  assert.deepEqual(await logOf(half), ['first', 'second']);

  // What was left behind can be longer than the line itself.
  writeFileSync(second(longer), Buffer.concat([bytes.subarray(0, at), Buffer.from('[{"id":"x'.padEnd(5_000, 'y'))]));
  writeFileSync(join(longer, PENDING), JSON.stringify(redo));
  assert.deepEqual(await logOf(longer), ['first', 'second']);

  // A record that doesn't fit the file (it says the file was longer) is kept for review, and nothing is touched.
  writeFileSync(join(wrong, PENDING), JSON.stringify({ ...redo, collections: [{ ...redo.collections[0], at: 1_000_000 }] }));
  assert.throws(() => open(wrong), /Invalid pending transaction/);
  assert.equal(existsSync(join(wrong, PENDING)), true);
  assert.deepEqual(readFileSync(second(wrong)), bytes);
});

it('a row that is removed or changed does not come back from the second file', async () => {
  const dir = newDir();
  const s = open(dir);
  const a = await s.repo(log).insert({ value: 'a' });
  const b = await s.repo(log).insert({ value: 'b' });
  const stale = readFileSync(second(dir));
  await s.run(async (tx) => {
    await tx.repo(log).delete(a.id);
    await tx.repo(log).update(b.id, { value: 'b2' }, 1);
  });
  assert.equal(existsSync(second(dir)), false);
  assert.deepEqual(await values(s), ['b2']);
  const after = killed(dir);
  await s.repo(log).insert({ value: 'c' });
  const later = killed(dir);
  await s.close();
  assert.deepEqual(await logOf(later), ['b2', 'c']);

  // The second file was left beside a newer whole file: the row there counts, once.
  const beside = killed(after);
  writeFileSync(second(beside), stale.subarray(stale.indexOf('\n') + 1));
  assert.deepEqual(await logOf(beside), ['b2']);

  // Stopped after the whole file was in place, before the second file was removed: the redo record removes it.
  const { rows } = JSON.parse(readFileSync(base(after), 'utf8')) as { rows: TestRow[] };
  writeFileSync(second(after), stale);
  writeFileSync(
    join(after, PENDING),
    JSON.stringify({ format: 1, collections: [{ format: 1, collection: 'audit_log', replaces: true, rows }] }),
  );
  assert.deepEqual(await logOf(after), ['b2']);
});

it('a line that cannot be written is not saved, and the ones before it stay', async () => {
  const dir = newDir();
  const s = open(dir);
  await s.repo(things).insert({ value: 'x' });
  mkdirSync(second(dir));
  await assert.rejects(s.repo(log).insert({ value: 'lost' }));
  await s.close();
  rmdirSync(second(dir));
  assert.deepEqual(await logOf(dir), []);
  const again = open(dir);
  await again.repo(log).insert({ value: 'kept' });
  await again.close();
  assert.deepEqual(await logOf(dir), ['kept']);
});

it('the protected sample store never uses a second file, and refuses one', async () => {
  const dir = newDir();
  const s = FileStore.open(dir, clock, randomIdGen, true);
  await s.repo(log).insert({ value: 'a' });
  assert.equal(existsSync(second(dir)), false);
  assert.deepEqual(inBase(dir), ['a']);
  await s.close();
  const other = newDir();
  writeFileSync(second(other), '');
  assert.throws(() => FileStore.open(other, clock, randomIdGen, true), /cannot be used for sample actions/);
});

it('whatever is saved, a server killed right after it finds the same rows', async () => {
  const dir = newDir();
  let s = open(dir);
  let seed = 29;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let step = 0; step < 120; step++) {
    await s.run(async (tx) => {
      for (const spec of [log, things, others]) {
        const what = pick(spec === log ? 12 : 5);
        const rows = await tx.repo(spec).find({});
        const some = rows.length ? rows[pick(rows.length)]! : null;
        if (what === 0 && some) await tx.repo(spec).delete(some.id);
        else if (what === 1 && some) await tx.repo(spec).update(some.id, { value: `changed ${step}` }, some.version);
        else if (what !== 2) await tx.repo(spec).insert({ value: `new ${step}` });
      }
    });
    if (step % 17 === 0) {
      await s.close();
      s = open(dir);
    }
    if (step % 3) continue;
    const other = open(killed(dir));
    for (const spec of [log, things, others]) {
      const byId = (rows: TestRow[]) => rows.sort((x, y) => (x.id < y.id ? -1 : 1));
      assert.deepEqual(byId(await other.repo(spec).find({})), byId(await s.repo(spec).find({})), `${spec.name} after step ${step}`);
    }
    await other.close();
  }
  await s.close();
});
