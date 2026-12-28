import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { buildDemoApp, multipart, bearer, signIn } from '../helpers.ts';
import { originalFixture } from '../original-fixtures.ts';
import { C } from '../../src/data/collections.ts';
import { cleanupOrphans, attachFile } from '../../src/modules/files/service.ts';
import { inspectOriginal } from '../../src/modules/centre-originals/validate.ts';
import { actions } from '../../src/modules/centre-config/service.ts';
import { setTimeout as pause } from 'node:timers/promises';
import { claim, publish } from '../../src/modules/centre-originals/service.ts';
import type { FastifyRequest } from 'fastify';
import type { RepositoryFactory } from '../../src/ports/repository.ts';
import type { ManualClock } from '../../src/ports/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { signFileUrl } from '../../src/modules/files/signing.ts';
describe('S05-OE private original bytes and fenced intent protocol', () => {
  let app: FastifyInstance, f: Awaited<ReturnType<typeof originalFixture>>;
  beforeEach(async () => {
    app = await buildDemoApp();
    f = await originalFixture(app);
  });
  afterEach(() => app.close());
  const get = (path: string, headers?: Record<string, string>) => f.call('GET', path, headers ?? f.sa);
  async function current() {
    return (await get(f.configPath)).json();
  }
  async function attach(file: string, cv = 3, ev = 1) {
    return f.call('POST', f.root + '/attach', f.sa, {
      client_uuid: randomUUID(),
      file_id: file,
      expected_version: ev,
      expected_configuration_version: cv,
      profile_revision: 1,
    });
  }
  it('reserves without aggregate revision, publishes exact original, recovers unknown file ID and blocks generic paths', async () => {
    const file = await f.upload();
    assert.equal((await current()).version, 3);
    const recovered = await get(f.root + '/intents/' + f.uuid);
    assert.equal(recovered.json().file_id, file);
    assert.equal('declaration' in recovered.json(), false);
    assert.equal((await f.transfer()).statusCode, 409);
    const metadata = await get(f.root + '/intents/' + f.uuid + '/file');
    assert.equal(metadata.json().sha256, f.body.declaration.sha256);
    assert.equal(metadata.json().available, true);
    const row = await app.deps.store.repo(C.files).require(file);
    assert.deepEqual(await app.deps.storage.get(row.key), f.bytes);
    assert.ok((await sharp(f.bytes).metadata()).exif);
    for (const path of ['/files/' + file, '/files/' + file + '/url', '/files/' + file + '/raw?exp=1&sig=x'])
      assert.equal((await get(path)).statusCode, 403, path);
    const exp = Math.floor(app.deps.clock.now().getTime() / 1000) + 300,
      sig = signFileUrl(app.deps.secrets.filesUrl, file, exp);
    assert.equal((await get('/files/' + file + '/raw?exp=' + exp + '&sig=' + sig)).statusCode, 403);
    assert.equal((await f.call('DELETE', '/files/' + file, f.sa)).statusCode, 403);
    const mp = multipart({ purpose: 'centre_configuration_evidence' }, { data: f.bytes, filename: 'a.png', contentType: 'image/png' });
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/files?purpose=centre_configuration_evidence',
          headers: { ...f.sa, ...mp.headers },
          payload: mp.payload,
        })
      ).statusCode,
      403,
    );
    await assert.rejects(() =>
      attachFile(app.deps.store, file, { entity: 'other', entity_id: randomUUID() }, { purposes: ['centre_configuration_evidence'] }),
    );
  });
  it('separate attach/unlink versions preserve original receipts, actor/reason/time history and retained original bytes', async () => {
    const file = await f.upload(),
      attached = await attach(file);
    assert.equal(attached.statusCode, 200, attached.body);
    assert.deepEqual(
      [attached.json().resource_version, attached.json().configuration_version, attached.json().dependency_revision],
      [2, 4, 4],
    );
    const downloaded = await get(f.root + '/files/' + file + '/download');
    assert.equal(downloaded.statusCode, 200);
    assert.deepEqual(downloaded.rawPayload, f.bytes);
    assert.match(downloaded.headers['content-disposition'] as string, /^attachment;/);
    assert.equal(downloaded.headers['cache-control'], 'private, no-store');
    assert.equal(downloaded.headers['x-content-type-options'], 'nosniff');
    const body = {
        client_uuid: randomUUID(),
        file_id: file,
        expected_version: 2,
        expected_configuration_version: 4,
        profile_revision: 1,
        reason: 'Synthetic administrative unlink',
      },
      unlinked = await f.call('POST', f.root + '/unlink', f.sa, body);
    assert.equal(unlinked.statusCode, 200, unlinked.body);
    assert.equal(unlinked.json().resource_version, 3);
    const view = (await get(f.root)).json();
    assert.equal(view.current, null);
    assert.equal(view.history.length, 2);
    assert.equal(view.history[1].reason, body.reason);
    assert.equal(view.history[1].actor_user_id, (await app.deps.store.repo(C.files).require(file)).owner_user_id);
    assert.equal(view.history[0].evidence_version, 2);
    assert.equal(view.history[1].evidence_version, 3);
    assert.equal((await get(f.root + '/files/' + file + '/download')).statusCode, 200);
    assert.equal((await attach(file, 5, 3)).statusCode, 409);
    const receipt = await get('/staff/centre-configuration-commands/' + attached.json().client_uuid);
    assert.equal(receipt.json().resource_version, 2);
    assert.equal((await current()).version, 5);
    await cleanupOrphans(app.deps, -1);
    assert.equal((await get(f.root + '/files/' + file + '/download')).statusCode, 200);
  });
  it('unknown404 is not absence; explicit terminal fence blocks reserve and late transfer with same UUID', async () => {
    const uuid = randomUUID();
    assert.equal((await get(f.root + '/intents/' + uuid)).statusCode, 404);
    const fenced = await f.call('POST', f.root + '/intents/' + uuid + '/cancel', f.sa, {});
    assert.equal(fenced.statusCode, 200, fenced.body);
    assert.equal(fenced.json().definitive_no_publication, true);
    assert.equal((await f.call('POST', f.root + '/intents', f.sa, { ...f.body, client_uuid: uuid })).statusCode, 409);
    assert.equal((await get(f.root + '/intents/' + uuid)).json().state, 'closed_without_commit');
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
  });
  it('cancel wins after claim; committed outcome wins cancellation after publication', async () => {
    const reserved = await f.reserve();
    assert.equal(reserved.statusCode, 200);
    const cancelled = await f.call('POST', f.root + '/intents/' + f.uuid + '/cancel', f.sa, {});
    assert.equal(cancelled.json().state, 'closed_without_commit');
    assert.equal((await f.transfer()).statusCode, 409);
    const next = await originalFixture(app),
      file = await next.upload(),
      won = await next.call('POST', next.root + '/intents/' + next.uuid + '/cancel', next.sa, {});
    assert.equal(won.json().state, 'committed');
    assert.equal(won.json().file_id, file);
  });
  it('declaration mismatch retains unresolved claimed journal, no file publication; cancellation remains recoverable', async () => {
    await f.reserve();
    const bytes = await sharp({ create: { width: 9, height: 9, channels: 3, background: '#fff' } })
        .png()
        .toBuffer(),
      bad = await f.transfer(bytes);
    assert.equal(bad.statusCode, 422, bad.body);
    assert.equal((await get(f.root + '/intents/' + f.uuid)).json().state, 'receiving');
    assert.equal((await f.transfer()).statusCode, 409);
    assert.equal((await f.call('POST', f.root + '/intents/' + f.uuid + '/cancel', f.sa, {})).json().state, 'closed_without_commit');
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
  });
  it('strict stale parent/version and UUID namespace rules, one pending reservation and wrong target cannot adopt upload', async () => {
    assert.equal((await f.call('POST', f.root + '/intents', f.sa, { ...f.body, expected_configuration_version: 2 })).statusCode, 409);
    assert.equal((await f.call('POST', f.root + '/intents', f.sa, { ...f.body, client_uuid: f.evidenceBody.client_uuid })).statusCode, 409);
    await f.reserve();
    assert.equal((await f.call('POST', f.root + '/intents', f.sa, { ...f.body, client_uuid: randomUUID() })).statusCode, 409);
    assert.equal(
      (await f.call('POST', f.configPath + '/submit', f.sa, { client_uuid: f.uuid, expected_version: 3, profile_revision: 1 })).statusCode,
      409,
    );
    assert.equal((await f.call('PATCH', f.path, f.sa, { client_uuid: f.uuid, expected_version: 1, profile: f.profile })).statusCode, 409);
    assert.equal(
      (await f.call('POST', f.root + '/intents', f.sa, { ...f.body, declaration: { ...f.body.declaration, original_name: 'Changed' } }))
        .statusCode,
      409,
    );
  });
  it('an upload cut off by a lost line is closed by that person’s next start; a young one and other people’s stay', async () => {
    const minutes = (n: number) => (app.deps.clock as ManualClock).advance(n * 60_000),
      start = (headers: Record<string, string>, uuid: string) =>
        f.call('POST', f.root + '/intents', headers, { ...f.body, client_uuid: uuid }),
      state = async (uuid: string, headers?: Record<string, string>) =>
        (await get(f.root + '/intents/' + uuid, headers)).json().state as string;
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': actions } } },
    });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test')),
      theirs = randomUUID(),
      next = randomUUID();
    assert.equal((await start(viewer, theirs)).statusCode, 200);
    // What arrived isn't the whole file, so the upload stays "receiving", as it does when the line drops.
    await f.reserve();
    assert.equal((await f.transfer(f.bytes.subarray(0, 40))).statusCode, 422);
    assert.equal(await state(f.uuid), 'receiving');

    minutes(4);
    const early = await start(f.sa, next);
    assert.equal(early.statusCode, 409, early.body);
    assert.equal(early.json().error.code, 'ORIGINAL_CONFLICT');
    assert.equal(await state(f.uuid), 'receiving');

    minutes(2);
    const started = await start(f.sa, next);
    assert.equal(started.statusCode, 200, started.body);
    assert.equal(started.json().state, 'reserved');
    assert.equal(await state(f.uuid), 'closed_without_commit');
    assert.equal(await state(theirs, viewer), 'reserved');
    const intents = app.deps.store.repo(C.centreOriginalIntents),
      old = (await intents.findOne({ client_uuid: f.uuid }))!,
      row = (await intents.findOne({ client_uuid: next }))!,
      audited = await app.deps.store.repo(C.auditLog).find({ where: { entity_id: row.id } });
    assert.ok(old.closed_at);
    assert.deepEqual(
      audited.map((r) => [r.action, r.after]),
      [['centre_original.reserve', { closed_unfinished_uploads: [old.id] }]],
    );

    // The one that was cut off can't come back, and the new one goes through.
    assert.equal((await f.transfer()).statusCode, 409);
    const mp = multipart({}, { data: f.bytes, filename: 'Synthetic original.png', contentType: 'image/png' }),
      saved = await app.inject({
        method: 'POST',
        url: '/api/v1' + f.root + '/intents/' + next + '/transfer',
        headers: { ...f.sa, ...mp.headers },
        payload: mp.payload,
      });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().state, 'committed');
  });
  it('an upload that was started but never sent is closed the same way, five minutes later', async () => {
    await f.reserve();
    const start = () => f.call('POST', f.root + '/intents', f.sa, { ...f.body, client_uuid: randomUUID() });
    // The test app's clock runs on by itself, so there is room before the five minutes and none is needed after them.
    (app.deps.clock as ManualClock).advance(4 * 60_000);
    assert.equal((await start()).statusCode, 409);
    (app.deps.clock as ManualClock).advance(60_000);
    assert.equal((await start()).statusCode, 200);
    assert.equal((await get(f.root + '/intents/' + f.uuid)).json().state, 'closed_without_commit');
  });
  it('ordinary dedicated current grants control private metadata/history/download/recovery before uploader fallback', async () => {
    const grant = async (list: string[]) =>
      f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': list } } },
      });
    await grant(actions);
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const file = await f.upload();
    assert.equal((await get(f.root + '/intents/' + f.uuid, viewer)).statusCode, 404);
    assert.equal((await attach(file)).statusCode, 200);
    await grant(['View', 'View configuration history']);
    const redacted = (await get(f.root, viewer)).json();
    assert.equal(redacted.private_fields, 'withheld');
    assert.equal(redacted.current, null);
    assert.deepEqual(redacted.history, []);
    assert.equal((await get(f.root + '/files/' + file + '/download', viewer)).statusCode, 403);
  });
  it('unavailable or corrupted original is never replaced by placeholder; original intent receipt still recovers identity', async () => {
    const file = await f.upload();
    await attach(file);
    const row = await app.deps.store.repo(C.files).require(file);
    await app.deps.storage.put(row.key, Buffer.from('corrupt'));
    assert.equal((await get(f.root)).json().current.available, false);
    assert.equal((await get(f.root + '/files/' + file + '/download')).statusCode, 503);
    assert.equal((await get(f.root + '/intents/' + f.uuid)).json().file_id, file);
  });
  it('a cancellation after a real receiving claim fences late publication; concurrent transfer never publishes twice', async () => {
    await f.reserve();
    const pending = f.transfer();
    let seen = false;
    for (let i = 0; i < 100; i++) {
      const state = (await get(f.root + '/intents/' + f.uuid)).json().state;
      if (state === 'receiving') {
        seen = true;
        break;
      }
      await pause(1);
    }
    assert.ok(seen);
    const cancelled = await f.call('POST', f.root + '/intents/' + f.uuid + '/cancel', f.sa, {});
    assert.equal(cancelled.json().state, 'closed_without_commit');
    const result = await pending;
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
    const next = await originalFixture(app);
    await next.reserve();
    const results = await Promise.all([next.transfer(), next.transfer()]);
    assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
    assert.ok(results.some((r) => [409, 503].includes(r.statusCode)));
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 1);
  });
  it('object-written metadata-failed state survives cleanup as journaled nonpublished bytes; no implicit transfer retry', async () => {
    await f.reserve();
    const store = app.deps.store,
      run = store.run.bind(store);
    store.run = (fn) =>
      run(async (tx) => {
        const wrapped: RepositoryFactory = {
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.files.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'insert')
                      return async () => {
                        throw new AppError(503, 'TEST_ORIGINAL_METADATA_FAULT', 'Synthetic metadata insert failure after object write');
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
    let result;
    try {
      result = await f.transfer();
    } finally {
      store.run = run;
    }
    assert.equal(result.statusCode, 503);
    const row = (await app.deps.store
      .repo(C.centreOriginalIntents)
      .findOne({ client_uuid: f.uuid, actor_user_id: (await app.deps.store.repo(C.users).findOne({ person_id: 'sa' }))!.id }))!;
    assert.equal(row.state, 'receiving');
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
    assert.deepEqual(await app.deps.storage.get(row.object_key), f.bytes);
    const list = app.deps.storage.list.bind(app.deps.storage);
    app.deps.storage.list = async () =>
      (await list()).map((o) => ({ ...o, modifiedAt: new Date(app.deps.clock.now().getTime() - 7200000) }));
    try {
      await cleanupOrphans(app.deps, -1);
    } finally {
      app.deps.storage.list = list;
    }
    assert.deepEqual(await app.deps.storage.get(row.object_key), f.bytes);
    assert.equal((await f.transfer()).statusCode, 409);
    assert.equal((await f.call('POST', f.root + '/intents/' + f.uuid + '/cancel', f.sa, {})).json().definitive_no_publication, true);
    assert.equal((await current()).version, 3);
  });
  it('ordinary uploader loses receipt, private metadata and download when current private grant is revoked', async () => {
    const grant = async (list: string[]) =>
      f.call('PUT', '/staff/users/viewer/grants', f.sa, {
        scope: 'lgu',
        tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': list } } },
      });
    await grant(actions);
    const headers = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    const body = { ...f.body, client_uuid: randomUUID() };
    assert.equal((await f.call('POST', f.root + '/intents', headers, body)).statusCode, 200);
    const mp = multipart({}, { data: f.bytes, filename: 'Synthetic.png', contentType: 'image/png' }),
      saved = await app.inject({
        method: 'POST',
        url: '/api/v1' + f.root + '/intents/' + body.client_uuid + '/transfer',
        headers: { ...headers, ...mp.headers },
        payload: mp.payload,
      });
    assert.equal(saved.statusCode, 200, saved.body);
    const file = saved.json().file_id;
    const attached = await f.call('POST', f.root + '/attach', headers, {
      client_uuid: randomUUID(),
      file_id: file,
      expected_version: 1,
      expected_configuration_version: 3,
      profile_revision: 1,
    });
    assert.equal(attached.statusCode, 200, attached.body);
    await grant(['View', 'Record configuration evidence', 'View configuration history']);
    for (const path of [
      f.root + '/intents/' + body.client_uuid,
      f.root + '/intents/' + body.client_uuid + '/file',
      f.root + '/files/' + file + '/download',
      '/staff/centre-configuration-commands/' + attached.json().client_uuid,
      '/files/' + file,
    ])
      assert.equal((await get(path, headers)).statusCode, 403, path);
    assert.equal(
      (
        await f.call('POST', f.root + '/attach', headers, {
          client_uuid: attached.json().client_uuid,
          file_id: file,
          expected_version: 1,
          expected_configuration_version: 3,
          profile_revision: 1,
        })
      ).statusCode,
      403,
    );
    assert.equal((await current()).version, 4);
  });
  it('current originals remain readable without history grant, but retained unlink bytes/events require history', async () => {
    const file = await f.upload();
    await attach(file);
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: 'lgu',
      tabs: {
        sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': ['View', 'View private configuration evidence'] } },
      },
    });
    const viewer = bearer(await signIn(app, 'viewer@milagros-admin.test'));
    assert.equal((await get(f.root + '/files/' + file + '/download', viewer)).statusCode, 200);
    assert.equal((await get(f.root, viewer)).json().history_fields, 'withheld');
    const u = await f.call('POST', f.root + '/unlink', f.sa, {
      client_uuid: randomUUID(),
      file_id: file,
      expected_version: 2,
      expected_configuration_version: 4,
      profile_revision: 1,
      reason: 'Synthetic private history',
    });
    assert.equal(u.statusCode, 200);
    assert.equal((await get(f.root + '/files/' + file + '/download', viewer)).statusCode, 403);
  });
  it('publication rechecks current authority after claimed transfer and rejects another session', async () => {
    let request: FastifyRequest | undefined;
    const isolated = await buildDemoApp({}, {}, (app) => {
      app.addHook('preHandler', async (req) => {
        if (req.routeOptions.url?.endsWith('/intents')) request = req;
      });
    });
    try {
      const x = await originalFixture(isolated);
      assert.equal((await x.reserve()).statusCode, 200);
      assert.ok(request);
      const claimed = await isolated.deps.store.run((tx) => claim(request!, tx, x.configurationId, x.evidenceId, x.uuid));
      await isolated.deps.store.run(async (tx) => {
        const user = await tx.repo(C.users).require(request!.auth!.user!.id);
        await tx.repo(C.users).update(user.id, { token_version: user.token_version + 1 });
      });
      await assert.rejects(
        () =>
          isolated.deps.store.run((tx) =>
            publish(request!, tx, x.configurationId, x.evidenceId, x.uuid, claimed, x.bytes, {
              mime: 'image/png',
              width: 16,
              height: 12,
              scan_status: 'skipped',
            }),
          ),
        { statusCode: 401 },
      );
      assert.equal(await isolated.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
    } finally {
      await isolated.close();
    }
    await f.reserve();
    const other = bearer(await signIn(app, 'sa@milagros-admin.test'));
    const mp = multipart({}, { data: f.bytes, filename: 'Synthetic.png', contentType: 'image/png' });
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1' + f.root + '/intents/' + f.uuid + '/transfer',
          headers: { ...other, ...mp.headers },
          payload: mp.payload,
        })
      ).statusCode,
      403,
    );
  });
  it('historical centre scope cannot be bypassed on current links, retained downloads or own upload lookup', async () => {
    const file = await f.upload();
    await attach(file);
    await f.call('PATCH', f.path, f.sa, {
      client_uuid: randomUUID(),
      expected_version: 1,
      profile: { ...f.profile, barangay_id: f.bars[1]!.id },
    });
    await f.call('PUT', '/staff/users/viewer/grants', f.sa, {
      scope: [f.bars[1]!.name],
      tabs: { sakuna: { subs: ['centre-configuration'], items: { 'Centre configuration': actions } } },
    });
    for (const path of [f.root, f.root + '/files/' + file + '/download', f.root + '/intents/' + f.uuid])
      assert.equal((await get(path, f.viewer)).statusCode, 403, path);
  });
  it('wrong target/purpose, competing attachment and stale evidence versions cannot create extra refs/history', async () => {
    const file = await f.upload();
    const other = await originalFixture(app);
    assert.equal(
      (
        await other.call('POST', other.root + '/attach', other.sa, {
          client_uuid: randomUUID(),
          file_id: file,
          expected_version: 1,
          expected_configuration_version: 3,
          profile_revision: 1,
        })
      ).statusCode,
      409,
    );
    assert.equal((await attach(randomUUID())).statusCode, 409);
    const mp = multipart({}, { data: f.bytes, filename: 'Synthetic other purpose.png', contentType: 'image/png' }),
      legacy = await app.inject({
        method: 'POST',
        url: '/api/v1/files?purpose=requirement',
        headers: { ...f.sa, ...mp.headers },
        payload: mp.payload,
      });
    assert.equal(legacy.statusCode, 201, legacy.body);
    assert.equal((await attach(legacy.json().id)).statusCode, 409);
    const results = await Promise.all([attach(file), attach(file)]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409]);
    assert.equal((await current()).version, 4);
    assert.equal(await app.deps.store.repo(C.centreOriginalLinks).count(), 1);
    assert.equal(await app.deps.store.repo(C.centreOriginalEvents).count(), 1);
    const denied = await f.call('POST', f.root + '/unlink', f.sa, {
      client_uuid: randomUUID(),
      file_id: file,
      expected_version: 1,
      expected_configuration_version: 4,
      profile_revision: 1,
      reason: 'Synthetic stale evidence',
    });
    assert.equal(denied.statusCode, 409);
    assert.equal((await get('/public-files/' + file)).statusCode, 404);
    assert.equal((await get(f.root + '/intents/' + f.uuid + '/download')).statusCode, 200);
  });
  it('attachment post-write history failure rolls back aggregate, link, event, command and audit', async () => {
    const file = await f.upload(),
      store = app.deps.store,
      run = store.run.bind(store),
      before = {
        c: await store.repo(C.centreConfigCommands).count(),
        h: await store.repo(C.centreConfigHistory).count(),
        a: await store.repo(C.auditLog).count(),
      };
    store.run = (fn) =>
      run(async (tx) => {
        const wrapped: RepositoryFactory = {
          repo: (spec) => {
            const repo = tx.repo(spec);
            return spec.name === C.centreConfigHistory.name
              ? new Proxy(repo, {
                  get(target, key) {
                    if (key === 'insert')
                      return async () => {
                        throw new AppError(409, 'TEST_ORIGINAL_FAULT', 'Synthetic original history failure');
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
      assert.equal((await attach(file)).statusCode, 409);
    } finally {
      store.run = run;
    }
    assert.equal((await current()).version, 3);
    assert.equal(await store.repo(C.centreOriginalLinks).count(), 0);
    assert.equal(await store.repo(C.centreOriginalEvents).count(), 0);
    assert.equal((await store.repo(C.files).require(file)).attached_to, null);
    assert.deepEqual(
      {
        c: await store.repo(C.centreConfigCommands).count(),
        h: await store.repo(C.centreConfigHistory).count(),
        a: await store.repo(C.auditLog).count(),
      },
      before,
    );
  });
  it('declared-byte quotas include cancelled journals and never auto-purge to allow replacement', async () => {
    await f.reserve();
    const row = (await app.deps.store.repo(C.centreOriginalIntents).find({ where: { configuration_id: f.configurationId } }))[0]!;
    await app.deps.store.repo(C.centreOriginalIntents).update(row.id, { state: 'closed_without_commit' });
    const { id: _id, version: _v, created_at: _created, updated_at: _updated, ...data } = row;
    for (let i = 1; i < 64; i++) {
      const file = randomUUID();
      await app.deps.store.repo(C.centreOriginalIntents).insert({
        ...data,
        client_uuid: randomUUID(),
        file_id: file,
        object_key: '2026/10/' + file + '.bin',
        state: 'closed_without_commit',
      });
    }
    const r = await f.call('POST', f.root + '/intents', f.sa, { ...f.body, client_uuid: randomUUID() });
    assert.equal(r.statusCode, 503, r.body);
    assert.equal(r.json().error.code, 'ORIGINAL_QUOTA');
    assert.equal(await app.deps.store.repo(C.centreOriginalIntents).count({ configuration_id: f.configurationId }), 64);
  });
  it('default parser wall deadline fails closed and terminates the isolated worker', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const result = inspectOriginal(f.bytes);
      t.mock.timers.tick(5001);
      await assert.rejects(result, { statusCode: 422, code: 'ORIGINAL_RESOURCE_LIMIT' });
    } finally {
      t.mock.timers.reset();
    }
  });
  it('HTTP multipart file/envelope/field limits fail closed without publishing a file', async () => {
    await f.reserve();
    const send = async (data: Buffer, extra: Record<string, string> = {}, fields: Record<string, string> = {}) => {
      const mp = multipart(fields, { data, filename: 'Synthetic.png', contentType: 'image/png' });
      return app.inject({
        method: 'POST',
        url: '/api/v1' + f.root + '/intents/' + f.uuid + '/transfer',
        headers: { ...f.sa, ...mp.headers, ...extra },
        payload: mp.payload,
      });
    };
    const envelope = await send(f.bytes, { 'content-length': String(10 * 1024 * 1024 + 128 * 1024 + 1) });
    assert.equal(envelope.statusCode, 413, envelope.body);
    assert.equal((await get(f.root + '/intents/' + f.uuid)).json().state, 'reserved');
    const large = await send(Buffer.alloc(10 * 1024 * 1024 + 1));
    assert.equal(large.statusCode, 413, large.body);
    assert.equal((await get(f.root + '/intents/' + f.uuid)).json().state, 'receiving');
    assert.equal(await app.deps.store.repo(C.files).count({ purpose: 'centre_configuration_evidence' }), 0);
  });
  it('JPEG/PNG/WebP/PDF parser preserves originals with explicit type/image/page/size rejection bounds', async () => {
    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const data = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#abc' } })
        [format]()
        .toBuffer();
      assert.equal((await inspectOriginal(data)).mime, 'image/' + format);
    }
    const pdf = await PDFDocument.create();
    pdf.addPage();
    assert.equal((await inspectOriginal(Buffer.from(await pdf.save()))).mime, 'application/pdf');
    pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: 'Standard' }));
    const encryptionMarked = Buffer.from(await pdf.save({ useObjectStreams: false }));
    await assert.rejects(() => inspectOriginal(encryptionMarked), { statusCode: 422 });
    const huge = await PDFDocument.create();
    for (let i = 0; i < 101; i++) huge.addPage();
    const hugeBytes = Buffer.from(await huge.save());
    await assert.rejects(() => inspectOriginal(hugeBytes));
    await assert.rejects(() => inspectOriginal(Buffer.from('%PDF-invalid')));
    await assert.rejects(() => inspectOriginal(Buffer.alloc(0)));
    await assert.rejects(() => inspectOriginal(Buffer.alloc(10 * 1024 * 1024 + 1)));
    await assert.rejects(() => inspectOriginal(Buffer.from('not an image')));
    const large = await sharp({ create: { width: 8193, height: 1, channels: 3, background: '#000' } })
      .png()
      .toBuffer();
    await assert.rejects(() => inspectOriginal(large));
    const ctx = await get('/staff/centre-original-context');
    assert.deepEqual(ctx.json().actions, actions);
    assert.equal(ctx.json().limits.max_bytes, 10485760);
    assert.equal(ctx.json().limits.os_memory_sandbox, false);
  });
  it('an own-intent download reads the object once for both the integrity check and the bytes (QA3 M6)', async () => {
    const file = await f.upload(),
      row = await app.deps.store.repo(C.files).require(file),
      storage = app.deps.storage,
      read = storage.get.bind(storage);
    const reads: string[] = [];
    storage.get = async (key) => (reads.push(key), read(key));
    try {
      const q = await get(f.root + '/intents/' + f.uuid + '/download');
      assert.equal(q.statusCode, 200, q.body);
      assert.deepEqual(reads, [row.key], 'one read for the check and the bytes');
      assert.deepEqual(q.rawPayload, await read(row.key));
    } finally {
      storage.get = read;
    }
  });
});
