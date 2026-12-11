import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import fixture from '../fixtures/app-status-labels.json' with { type: 'json' };
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { BARANGAYS, OFFICE_SEEDS, STATUS_LABELS } from '../../src/modules/reference/data.ts';
import {
  DEFAULT_REFERENCE_FORMATS,
  ReferenceSequences,
  formatReference,
  referencePattern,
  reserveReference,
  validateReferenceFormat,
} from '../../src/modules/reference/sequences.ts';
import { ConfigError, parseConfig } from '../../src/config/env.ts';
import { ManualClock, manilaYear } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';
import { seedReference } from '../../src/seed/reference.ts';

import { ADMIN_REPO as ADMIN, MOBILE_REPO as MOBILE } from '../clients.ts';

describe('reference data', () => {
  it('27 barangays, unique codes, matching the portal list', () => {
    assert.equal(BARANGAYS.length, 27);
    assert.equal(new Set(BARANGAYS.map((b) => b.code)).size, 27);
  });

  it('24 LGU offices from the portal roles', () => {
    assert.equal(OFFICE_SEEDS.length, 24);
    assert.ok(OFFICE_SEEDS.some((o) => o.name === 'Municipal Social Welfare and Development Office'));
  });

  it('17 status labels exactly match the app_status.dart fixture', () => {
    assert.deepEqual(
      STATUS_LABELS.map(({ key, label }) => ({ key, label })),
      fixture.canonical,
    );
  });

  it(
    'the fixture still matches the mobile source (when the read-only clone is present)',
    { skip: !existsSync(MOBILE) && 'mobile clone not present' },
    () => {
      const src = readFileSync(`${MOBILE}/Milagros-Mobile-App/lib/theme/app_status.dart`, 'utf8');
      const labels = [...src.matchAll(/AppStatus\.(\w+) => '([^']+)',/g)].map((m) => ({ key: m[1], label: m[2] }));
      const pending = new Set(fixture.mobile_only_pending_decision.map((p) => p.label));
      assert.deepEqual(
        labels.filter((l) => !pending.has(l.label!)),
        fixture.canonical,
      );
    },
  );

  it(
    'barangays match the portal source (when the read-only clone is present)',
    { skip: !existsSync(ADMIN) && 'admin clone not present' },
    () => {
      const src = readFileSync(`${ADMIN}/src/app/core/barangays.ts`, 'utf8');
      const pairs = [...src.matchAll(/\['([^']+)', (\d+)\]/g)].map((m) => [m[1], Number(m[2])]);
      assert.deepEqual(
        pairs,
        BARANGAYS.map((b) => [b.name, b.population_2020]),
      );
    },
  );

  it('seeding is idempotent', async () => {
    const store = new MemoryEngine(new ManualClock(), new SequentialIdGen());
    const first = await seedReference(store);
    assert.equal(first.barangays.inserted, 27);
    const second = await seedReference(store);
    assert.deepEqual(second.barangays, { inserted: 0, updated: 0 });
    assert.equal(await store.repo(C.statusLabels).count(), 17);
    assert.equal(await store.repo(C.offices).count(), 24);
  });
});

describe('reference sequences', () => {
  it('formats DOK-/TUL-/IR-/PAY-YYYY-#### and grows past 9999', () => {
    // Owner, 24 Nov 2026: Dokyu and Tulong print DOK and TUL; the counter keys stay DR and AR.
    assert.equal(formatReference(DEFAULT_REFERENCE_FORMATS.DR, 2026, 7), 'DOK-2026-0007');
    assert.equal(formatReference(DEFAULT_REFERENCE_FORMATS.AR, 2026, 7), 'TUL-2026-0007');
    assert.equal(parseConfig({}).REF_FORMAT_DR, 'DOK-{YYYY}-{####}');
    assert.equal(parseConfig({}).REF_FORMAT_AR, 'TUL-{YYYY}-{####}');
    assert.equal(parseConfig({ REF_FORMAT_AR: 'AR-{YYYY}-{####}' }).REF_FORMAT_AR, 'AR-{YYYY}-{####}', 'the override still works');
    assert.equal(formatReference(DEFAULT_REFERENCE_FORMATS.PAY, 2026, 12345), 'PAY-2026-12345');
    assert.match('MM-RES-2026-0001', referencePattern(DEFAULT_REFERENCE_FORMATS['MM-RES']));
    assert.doesNotMatch('MM-RES-26-0001', referencePattern(DEFAULT_REFERENCE_FORMATS['MM-RES']));
  });

  it('uses the Manila calendar year (UTC+8) and restarts each year', async () => {
    assert.equal(manilaYear(new Date('2026-12-31T15:59:59Z')), 2026);
    assert.equal(manilaYear(new Date('2026-12-31T16:00:00Z')), 2027);
    const clock = new ManualClock('2026-12-31T15:59:00Z');
    const store = new MemoryEngine(clock, new SequentialIdGen());
    const refs = new ReferenceSequences(store, clock);
    assert.equal(await refs.next('DR'), 'DOK-2026-0001');
    clock.set('2026-12-31T16:00:00Z'); // midnight 1 Jan 2027 in Manila
    assert.equal(await refs.next('DR'), 'DOK-2027-0001');
  });

  it('a year counted under DR-/AR- carries on under DOK-/TUL- (owner, 24 Nov 2026)', async () => {
    const clock = new ManualClock('2026-11-24T01:00:00Z');
    const store = new MemoryEngine(clock, new SequentialIdGen());
    const before = new ReferenceSequences(store, clock, { DR: 'DR-{YYYY}-{####}', AR: 'AR-{YYYY}-{####}' });
    assert.deepEqual(
      [await before.next('DR'), await before.next('DR'), await before.next('AR')],
      ['DR-2026-0001', 'DR-2026-0002', 'AR-2026-0001'],
    );
    const now = new ReferenceSequences(store, clock);
    assert.deepEqual([await now.next('DR'), await now.next('AR')], ['DOK-2026-0003', 'TUL-2026-0002']);
  });

  it('formats are config-driven (e.g. a different payment format) and validated', async () => {
    const clock = new ManualClock('2026-10-04T01:00:00Z');
    const store = new MemoryEngine(clock, new SequentialIdGen());
    const refs = new ReferenceSequences(store, clock, { PAY: 'OR{YYYY}{######}' });
    assert.equal(await refs.next('PAY'), 'OR2026000001');
    assert.equal(await refs.next('DR'), 'DOK-2026-0001', 'others keep their default');
    assert.equal(validateReferenceFormat('PAY-{####}'), 'must contain {YYYY}');
    assert.match(String(validateReferenceFormat('PAY-{YYYY}')), /counter/);
    assert.throws(() => new ReferenceSequences(store, clock, { DR: 'DR-{####}' }));
    assert.equal(parseConfig({}).REF_FORMAT_PAY, 'PAY-{YYYY}-{####}');
    assert.throws(() => parseConfig({ REF_FORMAT_PAY: 'PAY-{####}' }), ConfigError);
  });

  it('standards batch 4: duplicate pairs get the year, and a fixed demo number moves its counter past it', async () => {
    const clock = new ManualClock('2026-12-07T01:00:00Z');
    const store = new MemoryEngine(clock, new SequentialIdGen());
    const refs = new ReferenceSequences(store, clock);
    assert.equal(await refs.next('DUP'), 'DUP-2026-0001');
    assert.ok(referencePattern(DEFAULT_REFERENCE_FORMATS.DUP).test('DUP-2026-0019'));
    for (const [prefix, format] of Object.entries(DEFAULT_REFERENCE_FORMATS))
      assert.match(
        formatReference(format, 2026, 14),
        new RegExp(`^${prefix === 'DR' ? 'DOK' : prefix === 'AR' ? 'TUL' : prefix}-2026-0014$`),
      );
    await store.run((tx) => reserveReference(tx, 'DR', 'DOK-2026-0014'));
    assert.equal(await refs.next('DR'), 'DOK-2026-0015');
    await store.run((tx) => reserveReference(tx, 'DR', 'DOK-2026-0003'));
    assert.equal(await refs.next('DR'), 'DOK-2026-0016', 'never moves a counter back');
    await store.run((tx) => reserveReference(tx, 'IR', 'IR-2026-0001'));
    assert.equal(await refs.next('IR'), 'IR-2026-0002', 'a year with no counter yet starts past it');
    await store.run((tx) => reserveReference(tx, 'PAY', 'SAMPLE-PAY-0014'));
    assert.equal(await refs.next('PAY'), 'PAY-2026-0001', 'a number in another format is not reserved');
  });

  it('rejects an unknown prefix', () => {
    assert.throws(() =>
      new ReferenceSequences(new MemoryEngine(new ManualClock(), new SequentialIdGen()), new ManualClock()).next('XX' as never),
    );
  });
});
