import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DataDirLockedError, FileStore } from '../../src/adapters/data/file/file-store.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { ReferenceSequences } from '../../src/modules/reference/sequences.ts';
import { repositoryContract, Widgets } from './repository.contract.ts';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'milagros-file-'));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

repositoryContract('file', (clock, ids) => FileStore.open(tmp(), clock, ids));

describe('file adapter specifics', () => {
  const clock = new ManualClock();

  it('data survives a restart (close and reopen the same DATA_DIR)', async () => {
    const dir = tmp();
    const a = FileStore.open(dir, clock, new SequentialIdGen());
    const row = await a.repo(Widgets).insert({ sku: 'P', name: 'Persisted', owner: null, tags: ['t'] });
    await new ReferenceSequences(a, clock).next('DR');
    await a.close();

    const b = FileStore.open(dir, clock, new SequentialIdGen());
    assert.deepEqual(await b.repo(Widgets).get(row.id), row);
    assert.equal(await new ReferenceSequences(b, clock).next('DR'), 'DOK-2026-0002');
    await b.close();
  });

  it('writes one JSON file per collection and leaves no temp files', async () => {
    const dir = tmp();
    const s = FileStore.open(dir, clock, new SequentialIdGen());
    await s.repo(Widgets).insert({ sku: 'A', name: 'A', owner: null, tags: [] });
    const files = readdirSync(dir);
    assert.ok(files.includes('contract_widgets.json'));
    assert.ok(!files.some((f) => f.includes('.tmp-')), files.join(','));
    const parsed = JSON.parse(readFileSync(join(dir, 'contract_widgets.json'), 'utf8'));
    assert.equal(parsed.format, 1);
    assert.equal(parsed.rows.length, 1);
    await s.close();
  });

  it('a rolled-back unit of work writes nothing to disk', async () => {
    const dir = tmp();
    const s = FileStore.open(dir, clock, new SequentialIdGen());
    await assert.rejects(
      s.run(async (tx) => {
        await tx.repo(Widgets).insert({ sku: 'A', name: 'A', owner: null, tags: [] });
        throw new Error('nope');
      }),
    );
    assert.equal(existsSync(join(dir, 'contract_widgets.json')), false);
    await s.close();
  });

  it('single writer: a second open of the same dir is refused while the first holds the lock', async () => {
    const dir = tmp();
    const s = FileStore.open(dir, clock, new SequentialIdGen());
    assert.throws(() => FileStore.open(dir, clock, new SequentialIdGen()), DataDirLockedError);
    await s.close();
    const again = FileStore.open(dir, clock, new SequentialIdGen());
    await again.close();
  });

  it('a stale lock left by a dead process is taken over', async () => {
    const dir = tmp();
    writeFileSync(join(dir, '.lock'), JSON.stringify({ pid: 2 ** 22 + 12345, at: 'then' }));
    const s = FileStore.open(dir, clock, new SequentialIdGen());
    assert.equal(await s.ready(), true);
    await s.close();
  });

  it('a lock naming this pid but left by an earlier process (a stopped container, pid 1) is taken over', async () => {
    const dir = tmp();
    writeFileSync(join(dir, '.lock'), JSON.stringify({ pid: process.pid, at: 'an earlier container' }));
    const s = FileStore.open(dir, clock, new SequentialIdGen());
    assert.equal(await s.ready(), true);
    // A second open in this same process is still refused while the first holds the lock.
    assert.throws(() => FileStore.open(dir, clock, new SequentialIdGen()), DataDirLockedError);
    await s.close();
  });

  it('refuses a corrupt data file instead of silently starting empty', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'barangays.json'), JSON.stringify({ hello: 'world' }));
    assert.throws(() => FileStore.open(dir, clock, new SequentialIdGen()), /not a Milagros data file/);
    assert.equal(existsSync(join(dir, '.lock')), false, 'lock released on failed open');
  });
});
