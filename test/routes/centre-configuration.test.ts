import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { buildDemoApp, bearer, signIn, PERLITA } from '../helpers.ts';
import { centreFixture } from '../centre-fixtures.ts';
import { actions } from '../../src/modules/centre-config/service.ts';
import { importFixture } from '../centre-import-fixtures.ts';
import { AppError } from '../../src/lib/errors.ts';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
describe('S05-O configuration-only canonical resources, privacy and recovery', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof centreFixture>>, id: string, path: string;
  beforeEach(async () => {
    app = await buildDemoApp();
    f = await centreFixture(app);
    const r = await f.call('POST', '/staff/centre-configurations', f.sa, {
      client_uuid: randomUUID(),
      centre_id: f.id,
      profile_revision: 1,
    });
    assert.equal(r.statusCode, 200, r.body);
    id = r.json().configuration_id;
    path = '/staff/centre-configurations/' + id;
  });
  afterEach(() => app.close());
  const fields = () => ({
    kind: 'capacity' as const,
    subject: 'Synthetic capacity',
    claimed_assessor: 'Synthetic claimed assessor',
    qualification_source: 'Synthetic unverified qualification',
    status: 'Not assessed' as const,
    room_id: null,
    limit: 0,
    unit: 'people' as const,
    source: 'Synthetic private evidence source',
    source_revision: 'Synthetic source rev1',
    effective: null,
    expires: null,
    finding: 'Synthetic private finding',
    action: 'Synthetic private action',
  });
  async function read(headers = f.sa) {
    const r = await f.call('GET', path, headers);
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  }
  async function inventory(people: number | null = null) {
    const z = randomUUID(),
      r = randomUUID();
    const value = {
      zones: [{ id: z, name: 'Synthetic zone', archived: false }],
      rooms: [
        {
          id: r,
          zone_id: z,
          name: 'Synthetic room',
          people,
          accessible: 'Unknown',
          restrictions: 'Synthetic room restriction',
          archived: false,
        },
      ],
    };
    const out = await f.call('POST', path + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile_revision: 1,
      inventory: value,
    });
    assert.equal(out.statusCode, 200, out.body);
    return value;
  }
  async function grant(list = actions, scope: 'lgu' | string[] = 'lgu') {
    const r = await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope,
      tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': list } } },
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  it('unknown-ID create receipt is actual-user scoped, minimal, immutable and cross-namespace safe', async () => {
    const command = (await app.deps.store.repo(C.centreConfigCommands).find({ where: { configuration_id: id } }))[0]!;
    const receipt = await f.call('GET', '/staff/centre-configuration-commands/' + command.client_uuid, f.sa);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.equal(receipt.json().configuration_id, id);
    assert.equal(receipt.json().resource_version, 1);
    assert.equal('digest' in receipt.json(), false);
    assert.equal('body' in receipt.json(), false);
    await inventory();
    assert.equal(
      (await f.call('GET', '/staff/centre-configuration-commands/' + command.client_uuid, f.sa)).json().configuration_version,
      1,
    );
    assert.equal((await read()).version, 2);
    await grant();
    assert.equal((await f.call('GET', '/staff/centre-configuration-commands/' + command.client_uuid, f.viewer)).statusCode, 404);
    assert.equal(
      (await f.call('PATCH', f.path, f.sa, { client_uuid: command.client_uuid, expected_version: 1, profile: f.profile })).statusCode,
      409,
    );
    const manual = (await app.deps.store.repo(C.centreCommands).find({ where: { centre_id: f.id } }))[0]!;
    assert.equal(
      (await f.call('POST', path + '/submit', f.sa, { client_uuid: manual.client_uuid, expected_version: 2, profile_revision: 1 }))
        .statusCode,
      409,
    );
    assert.equal((await f.call('GET', '/staff/centre-configuration-commands/' + randomUUID(), f.sa)).statusCode, 404);
  });
  it('stable disjoint inventory preserves null versus zero, tombstones and parent ownership without reported limit', async () => {
    const value = await inventory(null);
    const current = await read();
    assert.equal(current.inventory.rooms[0].people, null);
    assert.equal(current.inventory_revision, 2);
    assert.equal(current.dependency_revision, 2);
    const changed = structuredClone(value);
    changed.rooms[0]!.people = 100000;
    const r = await f.call('POST', path + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 2,
      profile_revision: 1,
      inventory: changed,
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((await f.raw()).profile_state!.profile.reported_capacity, null);
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory: { zones: [], rooms: [] },
        })
      ).statusCode,
      400,
    );
    const archive = structuredClone(changed);
    archive.zones[0]!.archived = true;
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory: archive,
        })
      ).statusCode,
      400,
    );
    archive.rooms[0]!.archived = true;
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory: archive,
        })
      ).statusCode,
      200,
    );
    assert.equal((await read()).usable_capacity, null);
  });
  it('evidence current/history redaction and fine grants are independent from profile/S06 roles', async () => {
    const r = await f.call('POST', path + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile_revision: 1,
      fields: fields(),
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().resource_kind, 'evidence');
    await grant(['View', 'View configuration history']);
    const current = await read(f.viewer);
    assert.equal(current.private_fields, 'withheld');
    assert.equal(current.policy, null);
    assert.equal(current.evidence[0].private, null);
    assert.equal(current.evidence[0].limit, 0);
    assert.equal(current.evidence[0].authorization, 'unverified');
    const history = await f.call('GET', path + '/history?limit=1', f.viewer);
    assert.equal(history.statusCode, 200, history.body);
    assert.equal(history.json().items.length, 1);
    assert.ok(history.json().next_cursor);
    assert.equal(history.json().items[0].actor_user_id, null);
    const next = await f.call('GET', path + '/history?limit=1&cursor=' + encodeURIComponent(history.json().next_cursor), f.viewer);
    assert.equal(next.json().items[0].snapshot.evidence[0].private, null);
    for (const value of [fields().source, fields().finding, fields().claimed_assessor]) assert.equal(next.body.includes(value), false);
    await grant(['View', 'Record configuration evidence']);
    assert.equal(
      (
        await f.call('POST', path + '/evidence', f.viewer, {
          client_uuid: randomUUID(),
          expected_version: 2,
          profile_revision: 1,
          fields: fields(),
        })
      ).statusCode,
      403,
    );
    assert.equal((await f.call('GET', path, bearer(await signIn(app, PERLITA)))).statusCode, 403);
    assert.equal((await f.call('GET', path)).statusCode, 401);
    assert.equal((await f.call('GET', '/staff/centre-configurations/' + randomUUID())).statusCode, 401);
  });
  it('same-body replay/no-op and stale conflicts preserve immutable results and do not invent approval', async () => {
    const value = await inventory(0),
      body = { client_uuid: randomUUID(), expected_version: 2, profile_revision: 1, inventory: value };
    const before = await app.deps.store.repo(C.centreConfigHistory).count();
    const r = await f.call('POST', path + '/inventory', f.sa, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().configuration_version, 2);
    assert.equal(await app.deps.store.repo(C.centreConfigHistory).count(), before);
    assert.deepEqual((await f.call('POST', path + '/inventory', f.sa, body)).json(), r.json());
    assert.equal((await f.call('POST', path + '/inventory', f.sa, { ...body, inventory: { zones: [], rooms: [] } })).statusCode, 409);
    const crowded = { ...value, rooms: value.rooms.map((room) => ({ ...room, people: 10_000_001 })) };
    const refused = await f.call('POST', path + '/inventory', f.sa, { ...body, client_uuid: randomUUID(), inventory: crowded });
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error.details[0].path, '/inventory/rooms/0/people');
    assert.equal(
      (await f.call('POST', path + '/inventory', f.sa, { ...body, client_uuid: randomUUID(), expected_version: 1 })).statusCode,
      409,
    );
    const count = await app.deps.store.repo(C.centreConfigCommands).count();
    assert.equal((await f.call('POST', path + '/approve', f.sa, {})).statusCode, 404);
    assert.equal(await app.deps.store.repo(C.centreConfigCommands).count(), count);
    const current = await read();
    assert.equal(current.approval.available, false);
    assert.equal(current.operational_authority, 'unavailable');
  });
  it('profile edits/reverts require explicit rebind; old evidence binding and history remain invalidated', async () => {
    await f.call('POST', path + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile_revision: 1,
      fields: fields(),
    });
    const profile = { ...f.profile, address: 'Synthetic changed address' };
    assert.equal((await f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: 1, profile })).statusCode, 200);
    assert.equal((await read()).profile_matches, false);
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 2,
          profile_revision: 2,
          inventory: { zones: [], rooms: [] },
        })
      ).statusCode,
      409,
    );
    assert.equal(
      (await f.call('POST', path + '/rebind', f.sa, { client_uuid: randomUUID(), expected_version: 2, profile_revision: 2 })).statusCode,
      200,
    );
    const current = await read();
    assert.equal(current.profile_matches, true);
    assert.ok(current.evidence[0].applicability.reasons.includes('profile_revision_mismatch'));
    assert.equal(
      (await f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: 2, profile: f.profile })).statusCode,
      200,
    );
    assert.equal((await read()).current_profile_revision, 3);
    assert.equal((await read()).profile_matches, false);
  });
  it('proposal submit/withdraw is administrative only and inventory changes invalidate submission', async () => {
    await inventory();
    await f.call('POST', path + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 2,
      profile_revision: 1,
      fields: fields(),
    });
    assert.equal(
      (await f.call('POST', path + '/submit', f.sa, { client_uuid: randomUUID(), expected_version: 3, profile_revision: 1 })).statusCode,
      200,
    );
    assert.equal((await read()).proposal_status, 'submitted');
    assert.equal((await read()).approval.available, false);
    assert.equal(
      (await f.call('POST', path + '/withdraw', f.sa, { client_uuid: randomUUID(), expected_version: 4, profile_revision: 1 })).statusCode,
      200,
    );
    assert.equal((await read()).proposal_status, 'withdrawn');
    assert.equal((await f.raw()).profile_state!.sharing, null);
    assert.equal(await app.deps.store.repo(C.evacuationMembers).count(), 0);
  });
  it('draft policy and proposed offices never assign privileges or configure an approver, including SA', async () => {
    const office = (await app.deps.store.repo(C.offices).find({ limit: 1 }))[0]!,
      before = await app.deps.store.repo(C.evacuationAccess).count();
    const policy = {
      source: 'Synthetic proposed policy',
      source_revision: 'Synthetic rev',
      context: 'Synthetic draft only',
      requirements: 'Synthetic requirements pending validation',
      proposed_roles: ['Synthetic safety reviewers'],
      proposed_approver_ids: ['sa'],
      separation: 'proposed_separate',
      proposed_receiving_office_ids: [office.id],
      effective: null,
      expires: null,
    };
    const r = await f.call('POST', path + '/policy', f.sa, { client_uuid: randomUUID(), expected_version: 1, profile_revision: 1, policy });
    assert.equal(r.statusCode, 200, r.body);
    const current = await read();
    assert.equal(current.policy_revision, 2);
    assert.equal(current.policy.proposed_roles[0], policy.proposed_roles[0]);
    assert.equal(current.approval.policy, 'unconfigured');
    assert.equal(current.approval.available, false);
    assert.equal(await app.deps.store.repo(C.evacuationAccess).count(), before);
    assert.equal((await f.call('POST', path + '/approve', f.sa, {})).statusCode, 404);
    await grant(['View', 'Edit configuration policy', 'View private configuration evidence']);
    const offices = await f.call('GET', '/staff/centre-configuration-offices?limit=1', f.viewer);
    assert.equal(offices.statusCode, 200, offices.body);
    assert.equal(offices.json().items.length, 1);
    assert.equal((await f.call('GET', '/staff/evacuation-context', f.viewer)).statusCode, 403);
  });
  it('receipt/current/history recheck ordinary grants and all historical profile barangays before paging', async () => {
    await grant();
    const body = { client_uuid: randomUUID(), expected_version: 1, profile_revision: 1, fields: fields() },
      r = await f.call('POST', path + '/evidence', f.viewer, body);
    assert.equal(r.statusCode, 200, r.body);
    await grant(['View', 'View configuration history']);
    assert.equal((await f.call('GET', '/staff/centre-configuration-commands/' + body.client_uuid, f.viewer)).statusCode, 403);
    const relocated = { ...f.profile, barangay_id: f.bars[1]!.id };
    assert.equal(
      (await f.call('PATCH', f.path, f.sa, { client_uuid: randomUUID(), expected_version: 1, profile: relocated })).statusCode,
      200,
    );
    await grant(actions, [f.bars[1]!.name]);
    assert.equal((await f.call('GET', path, f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', path + '/history?limit=1', f.viewer)).statusCode, 403);
    assert.equal((await f.call('GET', '/staff/centre-configuration-commands/' + body.client_uuid, f.viewer)).statusCode, 403);
    assert.deepEqual((await f.call('GET', '/staff/centre-configuration-centres?limit=1', f.viewer)).json().items, []);
  });
  it('foreign resource references fail with complete rollback, and competing versions choose one save', async () => {
    const value = await inventory();
    const otherProfile = { ...f.profile, name: 'Synthetic other ' + randomUUID() },
      other = await f.call('POST', f.base, f.sa, { client_uuid: randomUUID(), profile: otherProfile });
    assert.equal(other.statusCode, 200, other.body);
    const otherConfig = await f.call('POST', '/staff/centre-configurations', f.sa, {
      client_uuid: randomUUID(),
      centre_id: other.json().entity_id,
      profile_revision: 1,
    });
    assert.equal(otherConfig.statusCode, 200, otherConfig.body);
    const freshZone = randomUUID(),
      bad = {
        zones: [{ id: freshZone, name: 'Synthetic foreign zone', archived: false }],
        rooms: [{ ...value.rooms[0]!, zone_id: freshZone }],
      };
    const refsBefore = await app.deps.store.repo(C.centreConfigRefs).count();
    const badSave = await f.call('POST', '/staff/centre-configurations/' + otherConfig.json().configuration_id + '/inventory', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile_revision: 1,
      inventory: bad,
    });
    assert.equal(badSave.statusCode, 400, badSave.body);
    assert.equal(await app.deps.store.repo(C.centreConfigRefs).count(), refsBefore);
    const results = await Promise.all(
      [1, 2].map((n) =>
        f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 2,
          profile_revision: 1,
          inventory: { ...value, rooms: [{ ...value.rooms[0]!, people: n }] },
        }),
      ),
    );
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal((await read()).version, 3);
  });
  it('evidence revisions bind current inventory/policy and historical snapshots report current mismatch', async () => {
    const value = await inventory(),
      e = await f.call('POST', path + '/evidence', f.sa, {
        client_uuid: randomUUID(),
        expected_version: 2,
        profile_revision: 1,
        fields: { ...fields(), room_id: value.rooms[0]!.id },
      });
    assert.equal(e.statusCode, 200, e.body);
    const eid = e.json().resource_id;
    const changed = { ...value, rooms: [{ ...value.rooms[0]!, people: 2 }] };
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: randomUUID(),
          expected_version: 3,
          profile_revision: 1,
          inventory: changed,
        })
      ).statusCode,
      200,
    );
    const h = await f.call('GET', path + '/history', f.sa);
    assert.equal(h.statusCode, 200, h.body);
    assert.ok(
      h
        .json()
        .items.find((x: { snapshot: { version: number } }) => x.snapshot.version === 3)
        .snapshot.evidence[0].applicability.reasons.includes('inventory_revision_mismatch'),
    );
    const update = {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_configuration_version: 4,
      profile_revision: 1,
      fields: { ...fields(), room_id: value.rooms[0]!.id },
    };
    const updated = await f.call('PUT', path + '/evidence/' + eid, f.sa, update);
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().resource_version, 2);
    assert.equal((await read()).evidence[0].bindings.inventory_revision, 3);
  });
  it('configuration changes leave an explicitly shared reported profile and public allowlist unchanged', async () => {
    await f.publish();
    const before = await f.raw();
    await inventory(0);
    await f.call('POST', path + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 2,
      profile_revision: 1,
      fields: fields(),
    });
    assert.deepEqual(await f.raw(), before);
    const pub = await f.call('GET', '/centre-profiles/' + f.id);
    assert.equal(pub.statusCode, 200, pub.body);
    assert.equal(pub.json().reported_capacity, null);
    assert.equal(pub.json().occupancy, null);
    assert.equal(pub.json().usable_capacity, null);
    assert.equal(pub.json().admission, 'unavailable');
    assert.equal('configuration' in pub.json(), false);
    assert.equal((await read()).current_profile.reported_capacity, null);
  });
  it('Skip/import/config UUID namespaces collide in both directions without a job or configuration mutation', async () => {
    const imported = await importFixture(app),
      p = await imported.preview(),
      uuid = (await app.deps.store.repo(C.centreConfigCommands).find({ where: { configuration_id: id } }))[0]!.client_uuid;
    assert.equal((await imported.commit(p, 0, 'Skip', uuid as ReturnType<typeof randomUUID>)).statusCode, 409);
    assert.equal(await app.deps.store.repo(C.centreImportJobs).count(), 0);
    const skipUuid = randomUUID();
    assert.equal((await imported.commit(p, 0, 'Skip', skipUuid)).statusCode, 200);
    assert.equal(
      (
        await f.call('POST', path + '/inventory', f.sa, {
          client_uuid: skipUuid,
          expected_version: 1,
          profile_revision: 1,
          inventory: { zones: [], rooms: [] },
        })
      ).statusCode,
      409,
    );
    assert.equal((await read()).version, 1);
  });
  it('a fault after aggregate/ref writes rolls back version, references, history, command and audit together', async () => {
    const store = app.deps.store,
      original = store.run.bind(store),
      before = {
        commands: await store.repo(C.centreConfigCommands).count(),
        history: await store.repo(C.centreConfigHistory).count(),
        refs: await store.repo(C.centreConfigRefs).count(),
        audit: await store.repo(C.auditLog).count(),
      };
    store.run = (fn) =>
      original(async (tx) => {
        const wrapped: RepositoryFactory = {
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.centreConfigHistory.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_CONFIG_FAULT', 'Synthetic post-write fault');
                      };
                    const value = Reflect.get(target, key);
                    return typeof value === 'function' ? value.bind(target) : value;
                  },
                })
              : repo;
          },
        };
        return fn(wrapped);
      });
    try {
      const zone = randomUUID();
      const r = await f.call('POST', path + '/inventory', f.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        profile_revision: 1,
        inventory: { zones: [{ id: zone, name: 'Synthetic fault zone', archived: false }], rooms: [] },
      });
      assert.equal(r.statusCode, 409, r.body);
      assert.equal(r.json().error.code, 'TEST_CONFIG_FAULT');
    } finally {
      store.run = original;
    }
    assert.equal((await read()).version, 1);
    assert.deepEqual(
      {
        commands: await store.repo(C.centreConfigCommands).count(),
        history: await store.repo(C.centreConfigHistory).count(),
        refs: await store.repo(C.centreConfigRefs).count(),
        audit: await store.repo(C.auditLog).count(),
      },
      before,
    );
  });
  it('proposed expiry and administrative evidence withdrawal stay unverified and preserve old snapshots', async () => {
    const data = { ...fields(), expires: new Date(app.deps.clock.now().getTime() - 60000).toISOString() },
      created = await f.call('POST', path + '/evidence', f.sa, {
        client_uuid: randomUUID(),
        expected_version: 1,
        profile_revision: 1,
        fields: data,
      });
    assert.equal(created.statusCode, 200, created.body);
    const eid = created.json().resource_id;
    assert.ok((await read()).evidence[0].applicability.reasons.includes('proposed_expiry_reached'));
    const updated = await f.call('PUT', path + '/evidence/' + eid, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      expected_configuration_version: 2,
      profile_revision: 1,
      fields: { ...data, withdrawn: true },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    const current = await read();
    assert.equal(current.evidence[0].withdrawn, true);
    assert.ok(current.evidence[0].applicability.reasons.includes('evidence_withdrawn'));
    assert.equal(current.approval.available, false);
    const h = await f.call('GET', path + '/history', f.sa);
    assert.equal(
      h.json().items.find((x: { snapshot: { version: number } }) => x.snapshot.version === 2).snapshot.evidence[0].withdrawn,
      false,
    );
  });
  it('a stale submitted proposal can be withdrawn without silently rebinding its original profile source', async () => {
    await inventory();
    await f.call('POST', path + '/evidence', f.sa, {
      client_uuid: randomUUID(),
      expected_version: 2,
      profile_revision: 1,
      fields: fields(),
    });
    assert.equal(
      (await f.call('POST', path + '/submit', f.sa, { client_uuid: randomUUID(), expected_version: 3, profile_revision: 1 })).statusCode,
      200,
    );
    assert.equal(
      (
        await f.call('PATCH', f.path, f.sa, {
          client_uuid: randomUUID(),
          expected_version: 1,
          profile: { ...f.profile, address: 'Synthetic newer canonical source' },
        })
      ).statusCode,
      200,
    );
    const r = await f.call('POST', path + '/withdraw', f.sa, { client_uuid: randomUUID(), expected_version: 4, profile_revision: 2 });
    assert.equal(r.statusCode, 200, r.body);
    const current = await read();
    assert.equal(current.proposal_status, 'withdrawn');
    assert.equal(current.profile_revision, 1);
    assert.equal(current.current_profile_revision, 2);
    assert.equal(current.profile_snapshot.address, f.profile.address);
    assert.equal(current.current_profile.address, 'Synthetic newer canonical source');
    assert.equal(current.profile_matches, false);
    assert.equal(current.approval.available, false);
  });
});
