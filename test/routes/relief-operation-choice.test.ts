// Ella (20 Dec 2026): in step 2 staff choose which open relief operation a request goes into; the newest is picked
// for them, and each operation says when the family last got relief in it. Sample data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { buildDemoApp } from '../helpers.ts';
import { physicalFixture } from '../relief-physical-fixtures.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { C } from '../../src/data/collections.ts';

type Op = {
  publication: { id: string; revision: number; material_hash: string };
  cycle: { id: string; version: number; label: string };
  latest: boolean;
  family_last_pack: { date: string; stage: string; quantity: string; cycle_id: string } | null;
};

it('step 2 lists the open operations newest first, with the family last pack in each, and maps to an earlier one', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    // The family collects a pack in the fixture's operation.
    const first = await f.approved();
    await f.reserve(first.id);
    await f.release(first.id);
    await f.okay('POST', '/staff/relief-operations/' + first.id + '/receipts', f.reviewer, await f.receiveBody(first.id));

    // A new operation starts; the earlier one stays open.
    const provenance = {
      source: 'Sample operation',
      checked_at: clock.now().toISOString(),
      expires_at: new Date(clock.now().getTime() + 86400000).toISOString(),
    };
    const next = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Sample flood relief',
        opens_at: clock.now().toISOString(),
        closes_at: provenance.expires_at,
        event_id: null,
        active: true,
        provenance,
      },
    });
    await f.save({ ...f.form, cycle_id: next.id });
    await f.publish();

    const id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    const c = await f.operation(id),
      p = c.programs.find((x: { program: { key: string } }) => x.program.key === f.svc.key);
    const ops: Op[] = p.operations;
    assert.deepEqual(
      ops.map((o) => [o.cycle.id, o.latest]),
      [
        [next.id, true],
        [f.cycle.id, false],
      ],
    );
    assert.equal(p.cycle.id, next.id, 'the program still names its newest operation first');
    assert.equal(ops[0]!.family_last_pack, null, 'nothing yet from the new operation');
    assert.equal(ops[1]!.family_last_pack?.date, '2026-12-10');
    assert.equal(ops[1]!.family_last_pack?.stage, 'received');
    assert.equal(p.family_last_pack.cycle_id, f.cycle.id);
    assert.equal(p.family_last_pack.operation_label, f.cycle.name);

    // A publication with another operation's cycle is refused.
    const body = (o: Op) => ({
      ...f.mapBody(c),
      expected_publication_id: o.publication.id,
      expected_rule_revision: o.publication.revision,
      expected_material_hash: o.publication.material_hash,
      cycle_id: o.cycle.id,
      expected_cycle_version: o.cycle.version,
    });
    const crossed = await f.call('POST', root + '/mapping', f.reviewer, {
      ...body(ops[1]!),
      cycle_id: next.id,
      expected_cycle_version: next.version,
    });
    assert.equal(crossed.statusCode, 422);
    assert.equal(crossed.json().error.code, 'MAPPING_REFERENCE_REQUIRED');

    // The earlier operation can be chosen; the request keeps it.
    const mapped = await f.okay('POST', root + '/mapping', f.reviewer, body(ops[1]!));
    assert.equal(mapped.current.mapping.cycle.id, f.cycle.id);
    assert.equal(mapped.current.mapping.publication.id, ops[1]!.publication.id);
    assert.notEqual(mapped.current.evaluation.status, 'needs_configuration', 'the mapping still matches what step 2 offers');

    // Once the earlier operation is closed it is no longer offered, and choosing it is refused.
    const cycle = await f.okay('GET', '/staff/relief-cycles/' + f.cycle.id, f.sa);
    await f.okay('POST', '/staff/relief-cycles/' + f.cycle.id + '/close', f.sa, {
      client_uuid: randomUUID(),
      expected_version: cycle.version,
      reason: 'SYNTHETIC: the earlier operation ended',
    });
    const after = await f.operation(id),
      q = after.programs.find((x: { program: { key: string } }) => x.program.key === f.svc.key);
    assert.deepEqual(
      q.operations.map((o: Op) => o.cycle.id),
      [next.id],
    );
    assert.equal(after.evaluation.status, 'needs_configuration', 'the request must be given an open operation again');
    const stale = await f.call('POST', root + '/mapping', f.reviewer, {
      ...body(ops[1]!),
      expected_operation_version: after.operation.version,
      expected_intake_version: after.intake.version,
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'RULE_VERSION_CONFLICT');

    // The newest is still accepted.
    const newest = await f.okay('POST', root + '/mapping', f.reviewer, {
      ...body(q.operations[0]),
      expected_operation_version: after.operation.version,
      expected_intake_version: after.intake.version,
    });
    assert.equal(newest.current.mapping.cycle.id, next.id);
  } finally {
    await app.close();
  }
});

it('step 2 can tell that a program changed after its allowance was published (26 Dec 2026)', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' }),
      id = await f.intake(),
      root = '/staff/relief-operations/' + id;
    const read = async () => {
      const c = await f.operation(id),
        p = c.programs.find((x: { program: { key: string } }) => x.program.key === f.svc.key),
        versions = (e: { service_version: number; window_version: number }) => [e.service_version, e.window_version];
      return { c, now: versions(p.eligibility), published: versions(p.publication.material.eligibility) };
    };
    const before = await read();
    assert.deepEqual(before.now, before.published);

    // The program is published with other details; its allowance is still the one made for the version before.
    const { store } = app.deps,
      svc = (await store.repo(C.services).findOne({ key: f.svc.key }))!,
      old = (await store.repo(C.serviceVersions).findOne({ service_key: svc.key, number: svc.published_version! }))!,
      number = old.number + 1;
    await store.repo(C.serviceVersions).insert({
      service_key: svc.key,
      number,
      definition: { ...old.definition, description: 'SYNTHETIC: other details' },
      published_at: clock.now().toISOString(),
      published_by: 'Staff',
      optional_requirements: [],
    });
    await store.repo(C.services).update(svc.id, { published_version: number });
    const changed = await read();
    assert.equal(changed.now[0], number);
    assert.deepEqual(changed.published, before.published, 'still offered, with the allowance of the version before');
    const refused = await f.call('POST', root + '/mapping', f.reviewer, f.mapBody(changed.c));
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error.code, 'RULE_VERSION_CONFLICT');

    // Published again, the allowance is for the program as it is now, and the request takes it.
    await f.save(f.form);
    await f.publish();
    const again = await read();
    assert.deepEqual(again.published, again.now);
    await f.okay('POST', root + '/mapping', f.reviewer, f.mapBody(again.c));
  } finally {
    await app.close();
  }
});

it('the family last pack is the newest one, even when two packs fall on the same day (22 Dec 2026)', async () => {
  const clock = new ManualClock('2026-12-10T02:00:00.000Z'),
    app = await buildDemoApp({}, { clock });
  try {
    const f = await physicalFixture(app, { stock: '20.000' });
    const collect = async () => {
      const r = await f.approved();
      await f.reserve(r.id);
      await f.release(r.id);
      await f.okay('POST', '/staff/relief-operations/' + r.id + '/receipts', f.reviewer, await f.receiveBody(r.id));
    };
    // A pack in the fixture's operation in the morning…
    await collect();
    clock.advance(3 * 3600000);
    const provenance = {
      source: 'Sample operation',
      checked_at: clock.now().toISOString(),
      expires_at: new Date(clock.now().getTime() + 86400000).toISOString(),
    };
    const next = await f.okay('POST', '/staff/relief-cycles', f.sa, {
      client_uuid: randomUUID(),
      data: {
        office_id: f.office.id,
        code: randomUUID(),
        name: 'Sample typhoon relief',
        opens_at: clock.now().toISOString(),
        closes_at: provenance.expires_at,
        event_id: null,
        active: true,
        provenance,
      },
    });
    await f.save({ ...f.form, cycle_id: next.id });
    await f.publish();
    // …and one in the new operation the same afternoon (Manila day 2026-12-10 for both). The fixture maps a request to
    // its own cycle object, so point that at the new operation for the second request.
    Object.assign(f.cycle, { id: next.id, version: next.version });
    clock.advance(3600000);
    await collect();

    const id = await f.intake();
    const c = await f.operation(id),
      p = c.programs.find((x: { program: { key: string } }) => x.program.key === f.svc.key);
    assert.equal(p.family_last_pack.date, '2026-12-10');
    assert.equal(p.family_last_pack.cycle_id, next.id, 'the afternoon pack is the last one, whatever the request ids');
    assert.equal(p.family_last_pack.operation_label, 'Sample typhoon relief');
  } finally {
    await app.close();
  }
});
