// T30 (26 Dec 2026): the catalogue starts with the app's own service descriptions, and existing data gets them once,
// only where nobody ever wrote one. The amounts and the sample marks do not change.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { APP_DESCRIPTIONS_SETTING, OLD_SEEDED_DESCRIPTION, fillAppDescriptions } from '../../src/modules/catalog/dokyu-offer.ts';
import { APP_DESCRIPTIONS, seedDefinitions } from '../../src/modules/catalog/seed.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff } from '../request-helpers.ts';

const DEATH = 'dokyu_mcro_death_certificate';
const BIRTH = 'dokyu_mcro_live_birth';
const MEDICAL = 'tulong_medical';
const ARCHIVED = 'dokyu_residency';

describe('T30 service descriptions', () => {
  let app: FastifyInstance;
  const clock = new ManualClock('2026-12-26T01:00:00.000Z');
  const store = () => app.deps.store;
  const versions = async (key: string) =>
    (await store().repo(C.serviceVersions).all({ service_key: key })).sort((a, b) => a.number - b.number);
  const text = async (key: string, n = 1) => (await versions(key)).find((v) => v.number === n)!.definition['description'];
  const write = async (key: string, n: number, patch: Record<string, unknown>) => {
    const v = (await versions(key)).find((x) => x.number === n)!;
    await store()
      .repo(C.serviceVersions)
      .update(v.id, { definition: { ...v.definition, ...patch } });
  };
  /** Another version of a service, as a staff edit leaves it: published, or an open draft. */
  const addVersion = async (key: string, number: number, patch: Record<string, unknown>, live: boolean) => {
    const v1 = (await versions(key))[0]!;
    await store()
      .repo(C.serviceVersions)
      .insert({
        service_key: key,
        number,
        definition: { ...v1.definition, ...patch },
        published_at: live ? clock.now().toISOString() : null,
        published_by: live ? 'Staff' : null,
        optional_requirements: [],
      });
    const svc = (await store().repo(C.services).findOne({ key }))!;
    await store()
      .repo(C.services)
      .update(svc.id, live ? { published_version: number } : { draft_version: number });
  };
  const forgetRun = async () =>
    store()
      .repo(C.systemSettings)
      .delete((await store().repo(C.systemSettings).findOne({ key: APP_DESCRIPTIONS_SETTING }))!.id);

  beforeEach(async () => {
    app = await buildDemoApp({}, { clock });
  });
  afterEach(() => app.close());

  it('a new environment starts filled: 21 Dokyu and 10 Tulong; Food has no text in the app and stays empty', async () => {
    const seeded = seedDefinitions().map((s) => s.def);
    assert.deepEqual([...['dokyu', 'tulong'].map((k) => seeded.filter((d) => d.kind === k && d.description).length)], [21, 10]);
    assert.deepEqual(
      seeded.filter((d) => !d.description).map((d) => d.key),
      ['tulong_food'],
    );
    assert.deepEqual(
      Object.keys(APP_DESCRIPTIONS).filter((k) => !seeded.some((d) => d.key === k)),
      [],
      'every key is a seeded service',
    );
    const call = caller(app);
    assert.equal((await call('GET', `/catalog/${MEDICAL}`)).json().description, APP_DESCRIPTIONS[MEDICAL]);
    assert.equal(
      (
        await store()
          .repo(C.auditLog)
          .find({ where: { action: 'service.fill_description' } })
      ).length,
      0,
      'nothing to fill',
    );
  });

  it('existing data: fills live and open draft once, keeps staff text and staff-emptied text, audits each, keeps versions and marks', async () => {
    const call = caller(app);
    const catalog = async () =>
      (await call('GET', '/catalog')).json() as { dokyu: { key: string; sample: boolean }[]; tulong: { key: string; sample: boolean }[] };
    const marks = async () => {
      const c = await catalog();
      return [...c.dokyu, ...c.tulong].map((i) => [i.key, i.sample]);
    };
    // As an environment seeded before T30: no descriptions, and the seed's sentence on the death certificate.
    for (const key of Object.keys(APP_DESCRIPTIONS)) await write(key, 1, { description: key === DEATH ? OLD_SEEDED_DESCRIPTION : '' });
    await addVersion(BIRTH, 2, { description: '' }, false); // an open draft
    await write('tulong_burial', 1, { description: 'Staff wrote this.' });
    await addVersion('tulong_financial', 2, { description: 'Staff wrote this, then took it out.' }, true);
    await addVersion('tulong_financial', 3, { description: '' }, true);
    await addVersion('tulong_tupad', 2, { description: 'Staff are writing this.' }, false);
    const before = await marks();
    const rows = async () => (await store().repo(C.services).all()).map((s) => [s.key, s.status, s.published_version, s.draft_version]);
    const services = await rows();
    await forgetRun();
    const filled = (await fillAppDescriptions(store(), clock))!;
    assert.equal(filled.length, 31 - 3);
    assert.equal(await text(MEDICAL), APP_DESCRIPTIONS[MEDICAL]);
    assert.equal(await text(ARCHIVED), APP_DESCRIPTIONS[ARCHIVED], 'a switched-off service too');
    assert.deepEqual([await text(BIRTH, 1), await text(BIRTH, 2)], [APP_DESCRIPTIONS[BIRTH], APP_DESCRIPTIONS[BIRTH]]);
    assert.equal(await text(DEATH), APP_DESCRIPTIONS[DEATH]);
    assert.equal(await text('tulong_burial'), 'Staff wrote this.');
    assert.equal(await text('tulong_financial', 3), '');
    assert.deepEqual([await text('tulong_tupad', 1), await text('tulong_tupad', 2)], ['', 'Staff are writing this.']);
    assert.deepEqual(await rows(), services, 'no new version, nothing published');
    assert.deepEqual(await marks(), before, 'the sample marks are as they were');
    assert.equal(before.find(([k]) => k === DEATH)![1], true);
    const audit = await store()
      .repo(C.auditLog)
      .find({ where: { action: 'service.fill_description' } });
    assert.equal(audit.length, filled.length);
    const row = audit.find((a) => a.entity_id === DEATH)!;
    assert.deepEqual(
      [row.actor_name, row.entity, row.before, (row.after as { description: string }).description],
      ['system', 'service', { description: OLD_SEEDED_DESCRIPTION }, APP_DESCRIPTIONS[DEATH]],
    );
    assert.equal(await fillAppDescriptions(store(), clock), null, 'once per environment');
  });

  it('the death certificate: staff text stays, and the sample mark never goes off by itself', async () => {
    await write(DEATH, 1, { description: 'Staff changed the sentence.' });
    await forgetRun();
    await fillAppDescriptions(store(), clock);
    assert.equal(await text(DEATH), 'Staff changed the sentence.');
    // Staff confirmed the fee, time and requirements but left the sentence: only the sentence keeps the mark on.
    await write(DEATH, 1, { description: OLD_SEEDED_DESCRIPTION, fee: '₱100.00', days: '1 working day', requirements: ['Valid ID'] });
    await forgetRun();
    await fillAppDescriptions(store(), clock);
    assert.equal(await text(DEATH), OLD_SEEDED_DESCRIPTION);
  });

  it('staff see the filled text on the service page', async () => {
    const sa = bearer(await signIn(app, staff('sa')));
    const r = await caller(app)('GET', `/staff/services/${BIRTH}`, sa);
    assert.equal(r.statusCode, 200, r.body);
    assert.ok(r.body.includes(APP_DESCRIPTIONS[BIRTH]!));
  });
});
