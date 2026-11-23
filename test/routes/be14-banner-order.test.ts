// BE-14: a Home banner's edited Order is its position once published, in the staff list and in GET /app-content alike.
// Seeded banners only (keys 1, 2, 3 at positions 0, 1, 2).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller, staff, type H } from '../request-helpers.ts';

describe('BE-14: banner order follows the published Order', () => {
  let app: FastifyInstance;
  let call: ReturnType<typeof caller>;
  let mio: H;

  const staffOrder = async () =>
    ((await call('GET', '/staff/banners', mio)).json().items as Array<{ key: string; sort: number }>).map((b) => [b.key, b.sort]);
  const appOrder = async () => ((await call('GET', '/app-content')).json().banners as Array<{ key: string }>).map((b) => b.key);
  const idOf = async (key: string) =>
    ((await call('GET', '/staff/banners', mio)).json().items as Array<{ id: string; key: string; version: number }>).find(
      (b) => b.key === key,
    )!;
  const move = async (key: string, sort: number) => {
    const b = await idOf(key);
    const e = await call('PATCH', `/staff/banners/${b.id}`, mio, { sort, expected_version: b.version });
    assert.equal(e.statusCode, 200, e.body);
    return e.json() as { id: string; version: number };
  };
  const publish = async (b: { id: string; version: number }) => {
    const p = await call('POST', `/staff/banners/${b.id}/publish?expected_version=${b.version}`, mio);
    assert.equal(p.statusCode, 200, p.body);
    return p.json() as { sort: number; live: Record<string, unknown> };
  };

  before(async () => {
    app = await buildDemoApp();
    call = caller(app);
    mio = bearer(await signIn(app, staff('mio1')));
  });
  after(() => app.close());

  it('moves the first seeded banner to the end on Publish, not before', async () => {
    assert.deepEqual(await appOrder(), ['1', '2', '3']);
    const draft = await move('1', 2); // "Order 3" in the portal
    assert.deepEqual(await appOrder(), ['1', '2', '3'], 'a draft does not reorder the app');
    const published = await publish(draft);
    assert.equal(published.sort, 2);
    assert.equal('sort' in published.live, false, 'the position is kept on the item, not in its data');
    assert.deepEqual(await staffOrder(), [
      ['2', 0],
      ['3', 1],
      ['1', 2],
    ]);
    assert.deepEqual(await appOrder(), ['2', '3', '1']);
    const body = (await call('GET', '/app-content')).json();
    assert.ok(
      body.banners.every((b: Record<string, unknown>) => !('sort' in b)),
      'the app follows the order sent',
    );
  });

  it('moves a banner back to the front and clamps an Order past the end', async () => {
    await publish(await move('1', 0));
    assert.deepEqual(await appOrder(), ['1', '2', '3']);
    await publish(await move('2', 100));
    assert.deepEqual(await staffOrder(), [
      ['1', 0],
      ['3', 1],
      ['2', 2],
    ]);
    assert.deepEqual(await appOrder(), ['1', '3', '2']);
  });
});
