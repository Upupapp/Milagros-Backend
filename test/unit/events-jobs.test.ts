import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InProcessJobQueue, JOB_LEASE_MS, LEASE_EXPIRED_ERROR, RELEASED_ERROR } from '../../src/adapters/jobs/in-process.ts';
import { MockChannel } from '../../src/adapters/notify/mock.ts';
import { MemoryEngine } from '../../src/adapters/data/memory/engine.ts';
import { C } from '../../src/data/collections.ts';
import { Background } from '../../src/modules/events/background.ts';
import { EventBus } from '../../src/modules/events/bus.ts';
import { Notifier } from '../../src/modules/notifications/notifier.ts';
import { ManualClock, OffsetClock } from '../../src/ports/clock.ts';
import { SequentialIdGen } from '../../src/ports/idgen.ts';

function setup() {
  const clock = new ManualClock();
  const store = new MemoryEngine(clock, new SequentialIdGen());
  const jobs = new InProcessJobQueue(store, clock);
  const events = new EventBus(store, jobs);
  const channel = new MockChannel();
  const notifier = new Notifier(store, jobs, channel, clock);
  const bg = new Background(events, jobs, clock);
  return { clock, store, jobs, events, channel, notifier, bg };
}

describe('job queue (in-process)', () => {
  it('two runners sharing one store (two API instances) run a job exactly once', async () => {
    const { store, clock } = setup();
    const a = new InProcessJobQueue(store, clock);
    const b = new InProcessJobQueue(store, clock);
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    a.register('send', async () => {
      ran.push('a');
      await gate;
    });
    b.register('send', async () => {
      ran.push('b');
      await gate;
    });
    await a.enqueue('send', {});
    // Hold the job until one queue runs it and the other has come back without it (waited for, not timed).
    let settled = 0;
    const track = (p: Promise<number>) => p.finally(() => settled++);
    const both = Promise.all([track(a.runDue()), track(b.runDue())]);
    while (ran.length + settled < 2) await new Promise((r) => setImmediate(r));
    release();
    const [na, nb] = await both;
    assert.equal(ran.length, 1, `ran by ${ran.join(',')}`);
    assert.equal(na + nb, 1);
    assert.equal((await store.repo(C.jobs).all())[0]!.status, 'done');
  });

  it('a job left running by a worker that stopped is run again once its lease expires', async () => {
    const { store, clock } = setup();
    const q = new InProcessJobQueue(store, clock);
    let runs = 0;
    q.register('send', async () => void runs++);
    const job = (await q.enqueue('send', {}))!;
    // A worker claimed it (lease 10 minutes) and died before finishing.
    await store.repo(C.jobs).update(job.id, { status: 'running', run_at: new Date(clock.now().getTime() + JOB_LEASE_MS).toISOString() });
    await q.runDue();
    assert.equal(runs, 0, 'not while the lease holds');
    clock.advance(JOB_LEASE_MS + 1000);
    await q.runDue();
    assert.equal(runs, 1);
    assert.equal((await store.repo(C.jobs).get(job.id))!.status, 'done');
  });

  it('a run lost to a stopped worker counts as an attempt (the handler sees it)', async () => {
    const { store, clock } = setup();
    const q = new InProcessJobQueue(store, clock);
    const seen: number[] = [];
    q.register('send', async (_p, job) => void seen.push(job.attempts));
    const job = (await q.enqueue('send', {}, { maxAttempts: 3 }))!;
    await store.repo(C.jobs).update(job.id, { status: 'running', run_at: new Date(clock.now().getTime() - 1).toISOString() });
    await q.runDue();
    assert.deepEqual(seen, [1], 'one earlier attempt (the lost run)');
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(row.status, 'done');
    assert.equal(row.attempts, 2);
  });

  it('a job whose worker keeps dying is dead-lettered after max_attempts instead of looping', async () => {
    const { store, clock } = setup();
    const errors: string[] = [];
    const q = new InProcessJobQueue(store, clock, { error: (_o, m) => void errors.push(m) });
    let runs = 0;
    q.register('poison', async () => void runs++);
    const job = (await q.enqueue('poison', {}, { maxAttempts: 2 }))!;
    // The first run claimed it and took its worker down (attempts are recorded only by a finished run).
    await store.repo(C.jobs).update(job.id, { status: 'running', attempts: 1, run_at: new Date(clock.now().getTime() - 1).toISOString() });
    assert.equal(await q.runDue(), 0);
    assert.equal(runs, 0, 'not run again');
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(row.status, 'dead');
    assert.equal(row.attempts, 2);
    assert.equal(row.last_error, LEASE_EXPIRED_ERROR);
    assert.ok(row.finished_at);
    assert.deepEqual(errors, ['job failed permanently']);
    clock.advance(JOB_LEASE_MS * 2);
    assert.equal(await q.runDue(), 0, 'a dead job stays dead');
  });

  it('a run that outlived its lease does not overwrite the reclaimed run', async () => {
    const { store, clock } = setup();
    const errors: string[] = [];
    const slow = new InProcessJobQueue(store, clock, { error: (_o, m) => void errors.push(m) });
    const fast = new InProcessJobQueue(store, clock);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    slow.register('send', async () => {
      started();
      await gate;
      throw new Error('late failure');
    });
    fast.register('send', async () => {});
    const job = (await slow.enqueue('send', {}))!;
    const first = slow.runDue();
    await running;
    clock.advance(JOB_LEASE_MS + 1000);
    assert.equal(await fast.runDue(), 1, 'reclaimed after the lease');
    release();
    await first;
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(row.status, 'done', 'the late failure did not reopen it');
    assert.ok(errors.includes('job outlived its lease and was reclaimed; outcome not recorded'));
  });

  it('runs due jobs, holds future ones until the clock reaches them', async () => {
    const { jobs, clock } = setup();
    const ran: string[] = [];
    jobs.register('a', async (p) => void ran.push(String(p['n'])));
    await jobs.enqueue('a', { n: 1 });
    await jobs.enqueue('a', { n: 2 }, { runAt: new Date(clock.now().getTime() + 60_000) });
    assert.equal(await jobs.runDue(), 1);
    assert.deepEqual(ran, ['1']);
    clock.advance(60_000);
    assert.equal(await jobs.runDue(), 1);
    assert.deepEqual(ran, ['1', '2']);
  });

  it('is idempotent by key', async () => {
    const { jobs } = setup();
    assert.ok(await jobs.enqueue('a', {}, { key: 'k' }));
    assert.equal(await jobs.enqueue('a', {}, { key: 'k' }), null);
  });

  it('retries with backoff, then marks the job dead', async () => {
    const { jobs, clock, store } = setup();
    let calls = 0;
    jobs.register('flaky', async () => {
      calls++;
      throw new Error('boom');
    });
    const job = (await jobs.enqueue('flaky', {}, { maxAttempts: 3 }))!;
    await jobs.runDue();
    assert.equal(await jobs.runDue(), 0, 'waits for the backoff');
    clock.advance(1000);
    await jobs.runDue();
    clock.advance(2000);
    await jobs.runDue();
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(calls, 3);
    assert.equal(row.status, 'dead');
    assert.equal(row.last_error, 'boom');
  });

  it('runs recurring jobs by the injected clock, once per slot', async () => {
    const { jobs, clock } = setup();
    let n = 0;
    jobs.register('tick', async () => void n++);
    jobs.every('tick', 3600_000);
    await jobs.runDue();
    assert.equal(n, 0);
    clock.advance(3600_000);
    await jobs.runDue();
    await jobs.runDue();
    assert.equal(n, 1);
    clock.advance(5 * 3600_000);
    await jobs.runDue();
    assert.equal(n, 2, 'missed slots collapse into one run');
  });

  it('a daily job with atStart runs right after a start that finds its day without a run, and once per Manila day', async () => {
    const { store, clock } = setup();
    let n = 0;
    /** A server that starts now, on the same data. */
    const start = () => {
      const q = new InProcessJobQueue(store, clock);
      q.register('daily', async () => void n++);
      q.every('daily', 24 * 3600_000, {}, { atStart: true, offsetMs: 8 * 3600_000 });
      return q;
    };
    clock.set('2026-10-04T01:00:00.000Z'); // 9:00 AM in Manila
    await start().runDue();
    assert.equal(n, 1, 'right after the start');
    clock.advance(3600_000);
    await start().runDue();
    assert.equal(n, 1, 'started again on the same day');
    clock.set('2026-10-04T15:59:59.000Z');
    const last = start();
    await last.runDue();
    assert.equal(n, 1);
    clock.set('2026-10-04T16:00:00.000Z'); // midnight in Manila
    await last.runDue();
    await last.runDue();
    assert.equal(n, 2, 'a new day');
    clock.set('2026-10-07T03:00:00.000Z');
    await start().runDue();
    assert.equal(n, 3, 'off for two days: one run');
  });
});

describe('transactional outbox', () => {
  it('an event emitted inside a failed unit of work sends nothing', async () => {
    const { store, events, notifier, bg, channel } = setup();
    let handled = 0;
    events.on('thing.happened', 'h', async (e) => {
      handled++;
      await store.run((tx) =>
        notifier.notify(tx, { user_id: 'u1', category: 'account', kind: 'k', level: 'info', title: 't', body: 'b', event_id: e.id }),
      );
    });
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'tok-1', platform: 'android', app_version: null, last_seen_at: 'x' });
    await assert.rejects(
      store.run(async (tx) => {
        await events.emit(tx, { type: 'thing.happened', entity: 'x', entity_id: '1' });
        throw new Error('rollback');
      }),
    );
    await bg.drain();
    assert.equal(handled, 0);
    assert.equal(channel.sent.length, 0);
    assert.equal(await store.repo(C.outboxEvents).count(), 0);
    // The same emit in a committed unit of work is delivered exactly once.
    await store.run((tx) => events.emit(tx, { type: 'thing.happened', entity: 'x', entity_id: '1' }));
    await bg.drain();
    await bg.drain();
    assert.equal(handled, 1);
    assert.equal(channel.sent.length, 1);
  });

  it('each handler retries on its own; a retried handler never notifies twice', async () => {
    const { store, events, notifier, bg, channel, clock } = setup();
    let failOnce = true;
    let other = 0;
    events.on('e', 'flaky', async (e) => {
      await store.run((tx) =>
        notifier.notify(tx, { user_id: 'u1', category: 'requests', kind: 'k', level: 'success', title: 't', body: 'b', event_id: e.id }),
      );
      if (failOnce) {
        failOnce = false;
        throw new Error('after notify');
      }
    });
    events.on('e', 'other', async () => void other++);
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'tok-1', platform: 'ios', app_version: null, last_seen_at: 'x' });
    await store.run((tx) => events.emit(tx, { type: 'e', entity: 'x', entity_id: null }));
    await bg.drain();
    clock.advance(5000);
    await bg.drain();
    assert.equal(other, 1);
    assert.equal(await store.repo(C.notifications).count(), 1);
    assert.equal(channel.sent.length, 1);
  });

  it('a push that fails is retried without re-sending to devices that already got it', async () => {
    const { store, notifier, bg, channel, clock } = setup();
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'a', platform: 'android', app_version: null, last_seen_at: 'x' });
    await store.repo(C.devices).insert({ user_id: 'u1', push_token: 'b', platform: 'android', app_version: null, last_seen_at: 'x' });
    channel.failNext(1);
    await store.run((tx) => notifier.notify(tx, { user_id: 'u1', category: 'account', kind: 'k', level: 'info', title: 't', body: 'b' }));
    await bg.drain();
    assert.equal(channel.sent.length, 1);
    clock.advance(1000);
    await bg.drain();
    assert.deepEqual(channel.sent.map((m) => m.to).sort(), ['a', 'b']);
    const log = await store.repo(C.deliveryLog).all();
    assert.deepEqual(log.map((l) => l.status).sort(), ['failed', 'sent', 'sent']);
  });

  it('the mock channel records the FCM v1 message a real push would carry', async () => {
    const { store, notifier, bg, channel } = setup();
    await store
      .repo(C.devices)
      .insert({ user_id: 'u1', push_token: 'fcm-token-1', platform: 'android', app_version: null, last_seen_at: 'x' });
    const n = await store.run((tx) =>
      notifier.notify(tx, {
        user_id: 'u1',
        category: 'requests',
        kind: 'request.approved',
        level: 'success',
        title: 'Approved',
        body: 'Your Cedula is approved',
        deep_link: 'milagros://requests/1',
        data: { request_id: 'r1' },
      }),
    );
    await bg.drain();
    assert.deepEqual(channel.sent[0], {
      transport: 'push',
      to: 'fcm-token-1',
      message: {
        token: 'fcm-token-1',
        notification: { title: 'Approved', body: 'Your Cedula is approved' },
        data: {
          notification_id: n!.id,
          kind: 'request.approved',
          level: 'success',
          category: 'requests',
          deep_link: 'milagros://requests/1',
          request_id: 'r1',
        },
        android: { priority: 'high', notification: { channel_id: 'requests' } },
        apns: { payload: { aps: { sound: 'default', 'thread-id': 'requests' } } },
      },
    });
    for (const v of Object.values((channel.sent[0] as { message: { data: Record<string, unknown> } }).message.data))
      assert.equal(typeof v, 'string', 'FCM data values are strings');
  });

  it('no device → logged as no_device, nothing sent', async () => {
    const { store, notifier, bg, channel } = setup();
    await store.run((tx) =>
      notifier.notify(tx, { user_id: 'nobody', category: 'account', kind: 'k', level: 'info', title: 't', body: 'b' }),
    );
    await bg.drain();
    assert.equal(channel.sent.length, 0);
    assert.equal((await store.repo(C.deliveryLog).all())[0]!.status, 'no_device');
  });
});

describe('shutdown with a backlog (QA D5)', () => {
  it('stop() finishes the running job only; the rest stay pending with no attempt counted, and run later', async () => {
    const { store, jobs, bg } = setup();
    const ran: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const first = new Promise<void>((r) => (started = r));
    jobs.register('work', async (p) => {
      if (p['n'] === 0) {
        started();
        await gate;
      }
      ran.push(p['n'] as number);
    });
    for (let n = 0; n < 6; n++) await jobs.enqueue('work', { n });
    const draining = bg.drain();
    await first;
    const stopped = bg.stop();
    release();
    await stopped;
    await draining;
    assert.deepEqual(ran, [0], 'only the job that was running finished');
    const rows = await store.repo(C.jobs).all();
    assert.deepEqual(rows.map((j) => j.status).sort(), ['done', 'pending', 'pending', 'pending', 'pending', 'pending']);
    for (const j of rows.filter((x) => x.status === 'pending')) {
      assert.equal(j.attempts, 0, 'not claimed, so no attempt counted toward dead-letter');
      assert.equal(j.last_error, null);
    }
    // The next worker (or a later drain) runs the backlog.
    await bg.drain();
    assert.deepEqual(ran.sort(), [0, 1, 2, 3, 4, 5]);
  });

  it('a job cut off by the shutdown timeout is released, not counted, and runs again', async () => {
    const { store, clock, jobs } = setup();
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const seen: number[] = [];
    let hang = true;
    jobs.register('slow', async (_p, job) => {
      seen.push(job.attempts);
      if (!hang) return;
      started();
      await new Promise(() => undefined); // never finishes in this process
    });
    const job = (await jobs.enqueue('slow', {}, { maxAttempts: 1 }))!;
    void jobs.runDue();
    await running;
    assert.equal(await jobs.release(), true);
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 0, 'a released run is not an attempt');
    assert.equal(row.last_error, RELEASED_ERROR);
    // Another worker runs it: with max_attempts 1 it would be dead if the cut-off run had counted.
    hang = false;
    const other = new InProcessJobQueue(store, clock);
    other.register('slow', async (_p, j) => void seen.push(j.attempts));
    await other.runDue();
    assert.deepEqual(seen, [0, 0]);
    assert.equal((await store.repo(C.jobs).get(job.id))!.status, 'done');
    assert.equal(await jobs.release(), false, 'nothing of this worker is left to release');
  });

  it('a release racing a handler that is returning never makes a finished job run again (QA3 M5)', async () => {
    const { store, clock } = setup();
    const errors: string[] = [];
    const jobs = new InProcessJobQueue(store, clock, { error: (_o, m) => void errors.push(m) });
    let releasing: Promise<boolean> | undefined;
    let runs = 0;
    jobs.register('edge', async () => {
      runs++;
      releasing = jobs.release(); // the shutdown timeout fires as the handler returns
    });
    const job = (await jobs.enqueue('edge', {}))!;
    await jobs.runDue();
    await releasing;
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.equal(row.status, 'done');
    assert.equal(row.attempts, 1);
    assert.equal(await jobs.runDue(), 0, 'nothing to run again');
    assert.equal(runs, 1);
    assert.ok(!errors.some((m) => /reclaimed/.test(m)), errors.join(' / '));
  });

  it('a handler that finishes after its release records its outcome over the release; a reclaimed one does not (QA3 M5)', async () => {
    const { store, clock } = setup();
    const errors: string[] = [];
    const jobs = new InProcessJobQueue(store, clock, { error: (_o, m) => void errors.push(m) });
    let finish!: () => void;
    let started!: () => void;
    let running = new Promise<void>((r) => (started = r));
    jobs.register('slow', async () => {
      started();
      await new Promise<void>((r) => (finish = r));
    });
    const job = (await jobs.enqueue('slow', {}))!;
    const pass = jobs.runDue();
    await running;
    assert.equal(await jobs.release(), true);
    assert.equal((await store.repo(C.jobs).get(job.id))!.last_error, RELEASED_ERROR);
    finish();
    await pass;
    const row = (await store.repo(C.jobs).get(job.id))!;
    assert.deepEqual([row.status, row.attempts, row.last_error], ['done', 1, null]);
    assert.deepEqual(errors, [
      'job released at shutdown before it finished; it runs again (attempt not counted)',
      'job finished after it was released at shutdown; its outcome is recorded over the release',
    ]);

    // Released and then claimed by another worker: that claim owns the job, and the late outcome is dropped.
    errors.length = 0;
    const second = (await jobs.enqueue('slow', { n: 2 }))!;
    running = new Promise<void>((r) => (started = r));
    const late = jobs.runDue();
    await running;
    assert.equal(await jobs.release(), true);
    const other = new InProcessJobQueue(store, clock);
    other.register('slow', async () => {
      throw new Error('synthetic failure on the other worker');
    });
    assert.equal(await other.runDue(), 1);
    finish();
    await late;
    const reclaimed = (await store.repo(C.jobs).get(second.id))!;
    assert.deepEqual([reclaimed.status, reclaimed.attempts, reclaimed.last_error], ['pending', 1, 'synthetic failure on the other worker']);
    assert.equal(errors.at(-1), 'job outlived its lease and was reclaimed; outcome not recorded');
  });
});

describe('offset clock', () => {
  it('follows real time plus an offset', () => {
    const base = new ManualClock('2026-01-01T00:00:00Z');
    const c = new OffsetClock(base);
    c.advance(86_400_000);
    assert.equal(c.now().toISOString(), '2026-01-02T00:00:00.000Z');
    base.advance(1000);
    assert.equal(c.now().toISOString(), '2026-01-02T00:00:01.000Z');
    c.set('2027-01-01T00:00:00Z');
    assert.equal(c.now().toISOString(), '2027-01-01T00:00:00.000Z');
    c.reset();
    assert.equal(c.offset(), 0);
  });
});
