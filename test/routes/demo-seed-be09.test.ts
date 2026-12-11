import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { C } from '../../src/data/collections.ts';
import { ManualClock } from '../../src/ports/clock.ts';
import { seedDemoRequests } from '../../src/seed/demo-requests.ts';
import { PERLITA, bearer, buildDemoApp, signIn } from '../helpers.ts';
import { caller } from '../request-helpers.ts';

interface Notice {
  kind: string;
  title: string;
  body: string;
  data: Record<string, string>;
}
interface PublicEvent {
  title: string;
  date: string;
  startsOn: string;
  endsOn: string | null;
  upcoming: boolean;
}

/** What each seeded request's inbox holds: the filing notice and the notice for the status it is in. */
const EXPECTED: Record<string, string[]> = {
  'DOK-2026-0014': ['request.approved', 'request.submitted'],
  'DOK-2026-0015': ['request.submitted', 'request.under_verification'],
  'DOK-2026-0016': ['request.rejected', 'request.submitted'],
  'TUL-2026-0004': ['request.submitted', 'request.under_verification'],
  'TUL-2026-0005': ['request.approved', 'request.submitted'],
  'TUL-2026-0006': ['request.rejected', 'request.submitted'],
};
const byReference = (items: Notice[]) => {
  const out: Record<string, string[]> = {};
  for (const n of items) (out[n.data['reference'] ?? ''] ??= []).push(n.kind);
  for (const k of Object.keys(out)) out[k]!.sort();
  return out;
};

describe('BE-09 demo seed: upcoming events and the notices of seeded requests', () => {
  const clock = new ManualClock('2026-11-12T01:00:00.000Z');
  let app: FastifyInstance;
  let reboot: FastifyInstance | undefined;
  let call: ReturnType<typeof caller>;
  const inbox = async (a: FastifyInstance) => {
    const res = await caller(a)('GET', '/citizen/notifications?limit=50', bearer(await signIn(a, PERLITA)));
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as { items: Notice[]; unread: Record<string, number> };
  };

  before(async () => {
    app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
    await app.deps.background.drain();
    call = caller(app);
  });
  after(async () => {
    await reboot?.close();
    await app.close();
  });

  it('seeds upcoming events dated from the seed day, and keeps the dated occasions past', async () => {
    const up = (await call('GET', '/events?when=upcoming')).json().items as PublicEvent[];
    assert.deepEqual(
      up.map((e) => [e.title, e.startsOn, e.endsOn, e.date]),
      [
        ['Eye & Hearing Screening', '2026-11-15', null, '15 Nov 2026'],
        ['Milagros Fiesta Bazaar', '2026-11-22', '2026-11-23', '22–23 Nov 2026'],
        ['Palit Basura, Balyo Bugas at Pagkain', '2026-11-29', null, '29 Nov 2026'],
      ],
    );
    const past = (await call('GET', '/events?when=past')).json().items as PublicEvent[];
    assert.deepEqual(
      past.map((e) => e.startsOn),
      ['2026-09-19', '2026-05-19', '2026-05-17'],
    );
  });

  it('gives the resident the notices her seeded requests would have sent, through the request handlers', async () => {
    const box = await inbox(app);
    assert.equal(box.items.length, 12);
    assert.equal(box.unread['requests'], 12);
    assert.deepEqual(byReference(box.items), EXPECTED);
    const perlita = (await app.deps.store.repo(C.users).findOne({ email: PERLITA }))!;
    const requests = await app.deps.store.repo(C.requests).all({ applicant_user_id: perlita.id });
    for (const n of box.items)
      assert.ok(
        requests.some((r) => r.id === n.data['request_id'] && r.reference_no === n.data['reference']),
        n.data['reference'],
      );
    const find = (ref: string, kind: string) => box.items.find((n) => n.data['reference'] === ref && n.kind === kind)!;
    assert.equal(find('TUL-2026-0006', 'request.submitted').title, 'Application received');
    assert.equal(find('DOK-2026-0014', 'request.submitted').title, 'Request received');
    assert.equal(find('TUL-2026-0006', 'request.rejected').title, 'Application not approved');
    assert.match(find('TUL-2026-0006', 'request.rejected').body, /Upload an updated school document/);
    assert.equal(find('DOK-2026-0015', 'request.under_verification').title, 'Being verified');
  });

  it('a reboot weeks later neither repeats nor drops a notice, and moves only untouched ended samples forward', async () => {
    const events = app.deps.store.repo(C.calendarEvents);
    const palit = (await events.findOne({ title: 'Palit Basura, Balyo Bugas at Pagkain' }))!;
    await events.update(palit.id, { venue: 'Barangay Paraiso covered court' }); // a staff edit
    clock.advance(40 * 86_400_000); // 22 Dec 2026: every sample has ended
    reboot = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock, store: app.deps.store });
    await reboot.deps.background.drain();
    assert.equal(await events.count(), 6);
    const at = async (title: string) => (await events.findOne({ title }))!;
    assert.deepEqual(
      [(await at('Eye & Hearing Screening')).starts_on, (await at('Eye & Hearing Screening')).date_label],
      ['2026-12-25', '25 Dec 2026'],
    );
    const bazaar = await at('Milagros Fiesta Bazaar');
    assert.deepEqual([bazaar.starts_on, bazaar.ends_on, bazaar.date_label], ['2027-01-01', '2027-01-02', '1–2 Jan 2027']);
    assert.equal((await at('Palit Basura, Balyo Bugas at Pagkain')).starts_on, '2026-11-29', 'edited by staff: left alone');
    assert.equal(
      (await at('Pagdangan Festival free concert · 160th founding anniversary')).starts_on,
      '2026-05-17',
      'a dated occasion keeps its date',
    );
    const box = await inbox(reboot);
    assert.equal(box.items.length, 12);
    assert.deepEqual(byReference(box.items), EXPECTED);
  });
});

describe('BE-09 demo seed: requests seeded without the event bus get their notices on the next demo boot', () => {
  const clock = new ManualClock('2026-11-12T01:00:00.000Z');
  let app: FastifyInstance;
  before(async () => {
    app = await buildDemoApp({}, { clock }); // SEED_DEMO_REQUESTS off, as in the other tests
  });
  after(async () => app.close());

  it('back-fills once, and skips a request staff have moved since', async () => {
    const { store, events, background } = app.deps;
    assert.equal(await seedDemoRequests(store, clock), 7, 'as `npm run seed` does: requests only (BE-18: one more, filed in Tawad)');
    await background.drain();
    const perlita = (await store.repo(C.users).findOne({ email: PERLITA }))!;
    const notices = () => store.repo(C.notifications).all({ user_id: perlita.id, category: 'requests' });
    assert.equal((await notices()).length, 0);
    const moved = (await store.repo(C.requests).findOne({ reference_no: 'DOK-2026-0015' }))!;
    await store.repo(C.requests).update(moved.id, {
      status: 'Approved',
      status_history: [
        ...moved.status_history,
        { status: 'Approved', at: clock.now().toISOString(), remarks: null, actor: 'Sample officer', by_user_id: null },
      ],
    });
    assert.equal(await seedDemoRequests(store, clock, events), 0, 'no request is added again');
    await background.drain();
    const first = await notices();
    assert.equal(first.length, 10);
    assert.ok(!first.some((n) => n.data['reference'] === 'DOK-2026-0015'));
    await seedDemoRequests(store, clock, events);
    await background.drain();
    assert.equal((await notices()).length, 10, 'idempotent');
  });
});

/**
 * The demo numbers (owner, 24 Nov 2026; standards batch 4, 6 Dec 2026): a store seeded under SAMPLE-DOK-0014 (before
 * 24 Nov) or DOK-0014 (before batch 4), with the SAMPLE-PAY-0014 receipt, is renumbered to DOK-2026-0014 and
 * PAY-2026-0014 on boot, and the counters move past the demo numbers.
 */
for (const [era, yearless] of [
  ['before 24 Nov 2026', (s: string) => s.replace(/\b(DOK|TUL)-2026-(\d{4})\b/g, 'SAMPLE-$1-$2')],
  ['before standards batch 4', (s: string) => s.replace(/\b(DOK|TUL)-2026-(\d{4})\b/g, '$1-$2')],
] as const)
  describe(`Demo numbers: a store seeded ${era} is renumbered to PREFIX-YYYY-#### on boot`, () => {
    const clock = new ManualClock('2026-11-12T01:00:00.000Z');
    let app: FastifyInstance;
    let reboot: FastifyInstance | undefined;
    before(async () => {
      app = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock });
      await app.deps.background.drain();
    });
    after(async () => {
      await reboot?.close();
      await app.close();
    });

    it('keeps each request (same id, history, payment, notices, chat) and gives it the new number', async () => {
      const { store } = app.deps;
      const requests = store.repo(C.requests);
      const seeded = (await requests.all({})).filter((r) => /^(DOK|TUL)-2026-00(0[4-6]|1[4-7])$/.test(r.reference_no));
      assert.equal(seeded.length, 7);
      // Put the store back as the seed left it then: every copy of the number the seed wrote reads the old way.
      const old = (s: string) => yearless(s).replace('PAY-2026-0014', 'SAMPLE-PAY-0014');
      for (const r of seeded) {
        await requests.update(r.id, {
          reference_no: old(r.reference_no),
          receipt: r.receipt
            ? {
                ...r.receipt,
                request_reference_number: old(r.receipt.request_reference_number),
                reference_number: old(r.receipt.reference_number),
              }
            : null,
        });
        for (const p of await store.repo(C.payments).all({ request_id: r.id }))
          await store.repo(C.payments).update(p.id, { request_ref: old(p.request_ref), ref: old(p.ref) });
      }
      const notices = () => store.repo(C.notifications).all({ category: 'requests' });
      for (const n of await notices())
        await store.repo(C.notifications).update(n.id, {
          title: old(n.title),
          body: old(n.body),
          data: Object.fromEntries(Object.entries(n.data).map(([k, v]) => [k, old(v)])),
        });
      const oldNotices = await notices();
      assert.ok(oldNotices.some((n) => n.data['reference'] === old('DOK-2026-0014')));
      assert.ok(await store.repo(C.payments).findOne({ ref: 'SAMPLE-PAY-0014' }));
      const chats = await store.repo(C.requestChats).count();
      const payments = await store.repo(C.payments).count();

      reboot = await buildDemoApp({ SEED_DEMO_REQUESTS: 'true' }, { clock, store });
      await reboot.deps.background.drain();

      const renumbered = (await requests.all({})).filter((r) => /^(DOK|TUL)-2026-\d{4}$/.test(r.reference_no));
      assert.deepEqual(
        renumbered.map((r) => [r.id, r.reference_no, r.status_history.length]).sort(),
        seeded.map((r) => [r.id, r.reference_no, r.status_history.length]).sort(),
        'the same rows, renumbered, nothing filed twice',
      );
      const paid = (await requests.findOne({ reference_no: 'DOK-2026-0014' }))!;
      assert.equal(paid.receipt?.request_reference_number, 'DOK-2026-0014');
      assert.equal(paid.receipt?.reference_number, 'PAY-2026-0014');
      const payment = (await store.repo(C.payments).findOne({ request_id: paid.id }))!;
      assert.deepEqual([payment.request_ref, payment.ref], ['DOK-2026-0014', 'PAY-2026-0014']);
      assert.equal(await store.repo(C.payments).count(), payments, 'no payment added');
      assert.equal(await store.repo(C.requestChats).count(), chats, 'no chat added');
      const now = await notices();
      assert.equal(now.length, oldNotices.length, 'no notice repeated');
      assert.deepEqual(
        now.filter((n) => /SAMPLE-|\b(DOK|TUL)-\d{4}(?![-\d])/.test(JSON.stringify([n.title, n.body, n.data]))),
        [],
      );
      assert.ok(now.some((n) => n.data['reference'] === 'TUL-2026-0006' && n.kind === 'request.rejected'));
      // The counters of 2026 are past the demo numbers, so a number given later never collides with one.
      assert.equal(await reboot.deps.refs.next('DR'), 'DOK-2026-0018');
      assert.equal(await reboot.deps.refs.next('AR'), 'TUL-2026-0007');
      assert.equal(await reboot.deps.refs.next('PAY'), 'PAY-2026-0015');
    });
  });
