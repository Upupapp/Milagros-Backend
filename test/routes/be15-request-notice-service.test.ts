import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { PERLITA, buildDemoApp } from '../helpers.ts';

/**
 * BE-15: every request notice says which service it is about (`data.service`, `dokyu` or `tulong`), read from the
 * request, so the app's Alerts inbox labels a Tulong notice Tulong and a Dokyu one Dokyu even when the request is not
 * cached on the phone, whatever its reference reads (DOK-/TUL-, DR-/AR- before 24 Nov 2026; the demo TUL-2026-0006).
 */
describe('BE-15 request notices carry their service', () => {
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock: new ManualClock('2026-11-18T01:00:00.000Z') });
    await app.deps.background.drain();
  });
  after(() => app.close());

  it('Tulong request notices say tulong and Dokyu ones dokyu, matching the request', async () => {
    const user = (await app.deps.store.repo(C.users).findOne({ email: PERLITA }))!;
    const notes = (await app.deps.store.repo(C.notifications).all({ user_id: user.id })).filter(
      (n) => n.kind.startsWith('request.') || n.kind.startsWith('payment.'),
    );
    const services = new Set<string>();
    for (const n of notes) {
      const id = n.data['request_id'];
      const row = id
        ? await app.deps.store.repo(C.requests).get(id)
        : await app.deps.store.repo(C.requests).findOne({ reference_no: n.deep_link!.replace('milagros://requests/', '') });
      assert.ok(row, `${n.kind}: its request`);
      assert.equal(n.data['service'], row.kind, `${n.kind} ${row.reference_no}`);
      services.add(row.kind);
    }
    assert.deepEqual([...services].sort(), ['dokyu', 'tulong'], 'the demo inbox has both');
    const tul = notes.find((n) => n.body.includes('TUL-2026-0006'));
    assert.equal(tul?.data['service'], 'tulong');
  });
});
