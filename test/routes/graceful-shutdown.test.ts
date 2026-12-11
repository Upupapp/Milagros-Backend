/**
 * Phase 2b graceful shutdown of the real server process (src/server.ts) on a free port, never 3000, with the memory
 * adapters: in-flight requests finish, new connections are refused, the process exits 0; a request that never
 * finishes is cut off by SHUTDOWN_TIMEOUT_MS (exit 1). In-process: the background loop stops (its running job
 * finishes and is recorded) before the store closes. Windows cannot send a POSIX signal to a child, so the signal is
 * delivered through test/fixtures/signal-bridge.mjs to the server's own handlers; on POSIX a real SIGTERM is sent too.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { buildTestApp } from '../helpers.ts';
import { C } from '../../src/data/collections.ts';

interface Server {
  child: ChildProcessWithoutNullStreams;
  port: number;
  logs: () => string;
  exited: Promise<number | null>;
}

/**
 * The server binds a port the system picks (PORT=0, never 3000), read back from Fastify's "Server listening" line: a
 * port picked first and bound later could be taken by a test running beside this one.
 */
async function startServer(extra: Record<string, string> = {}): Promise<Server> {
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './test/fixtures/signal-bridge.mjs', 'src/server.ts'], {
    env: {
      PATH: process.env['PATH'] ?? '',
      SystemRoot: process.env['SystemRoot'] ?? '',
      ENV_FILE: '/nonexistent',
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_ADAPTER: 'memory',
      STORAGE: 'memory',
      AUTH_PROVIDER: 'mock',
      SEED_DEMO_ON_BOOT: 'false',
      LOG_LEVEL: 'info',
      RATE_LIMIT: 'off',
      ...extra,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += String(d)));
  child.stderr.on('data', (d) => (out += String(d)));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  await waitFor(
    () => out.includes('"msg":"API http'),
    () => out,
    60_000,
  );
  const port = Number(/Server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1]);
  assert.ok(port > 0 && port !== 3000, `no listening port in the log:\n${out}`);
  return { child, port, logs: () => out, exited };
}

async function waitFor(ok: () => boolean, what: () => string, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error(`timed out; output so far:\n${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A sign-in request whose body arrives in two parts, so it is in flight while the server shuts down. */
function slowRequest(port: number) {
  const body = JSON.stringify({ identifier: 'nobody@example.test', password: 'synthetic-password' });
  const sock: Socket = connect(port, '127.0.0.1');
  let response = '';
  sock.on('data', (d) => (response += String(d)));
  // The timeout case kills the server under this socket: a reset is expected there and is recorded, not thrown.
  sock.on('error', (e: NodeJS.ErrnoException) => (response += `[socket ${e.code}]`));
  const ended = new Promise<void>((r) => sock.on('close', () => r()));
  sock.write(
    `POST /api/v1/dev/auth/sign-in HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body.slice(0, 10)}`,
  );
  return { finish: () => sock.write(body.slice(10)), response: () => response, ended, sock };
}

/** The server has the slow request's headers (Fastify logs each request as it starts), so it is in flight. */
const started = (srv: Server) =>
  srv
    .logs()
    .split('\n')
    .some((l) => l.includes('"msg":"incoming request"') && l.includes('/dev/auth/sign-in'));

const refused = (port: number) =>
  new Promise<string>((resolve) => {
    const s = connect(port, '127.0.0.1');
    s.on('connect', () => {
      s.destroy();
      resolve('connected');
    });
    s.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
  });

describe('graceful shutdown (server process)', () => {
  it('finishes the in-flight request, refuses new connections, closes and exits 0', async () => {
    const srv = await startServer();
    try {
      assert.equal((await fetch(`http://127.0.0.1:${srv.port}/api/v1/health/live`)).status, 200);
      const req = slowRequest(srv.port);
      await waitFor(() => started(srv), srv.logs); // headers are in; the body is not complete
      srv.child.stdin.write('SIGTERM\n');
      await waitFor(() => srv.logs().includes('shutting down'), srv.logs);
      assert.equal(await refused(srv.port), 'ECONNREFUSED', 'no new connections once shutdown began');
      req.finish();
      await req.ended;
      assert.match(req.response(), /^HTTP\/1\.1 (200|401) /, `the in-flight request got its answer: ${req.response().slice(0, 80)}`);
      assert.equal(await srv.exited, 0, srv.logs());
      assert.ok(srv.logs().includes('shut down cleanly'));
      assert.ok(!srv.logs().includes('synthetic-password'), 'request bodies are not logged');
    } finally {
      srv.child.kill();
    }
  });

  it('gives up after SHUTDOWN_TIMEOUT_MS when a request never finishes (exit 1)', async () => {
    const srv = await startServer({ SHUTDOWN_TIMEOUT_MS: '1500' });
    try {
      const req = slowRequest(srv.port);
      await waitFor(() => started(srv), srv.logs);
      const signalled = Date.now();
      srv.child.stdin.write('SIGINT\n');
      assert.equal(await srv.exited, 1, srv.logs());
      const took = Date.now() - signalled;
      assert.ok(took >= 1400 && took < 10_000, `exited after ${took} ms`);
      assert.ok(srv.logs().includes('shutdown timed out'));
      req.sock.destroy();
    } finally {
      srv.child.kill();
    }
  });

  it(
    'a real SIGTERM (POSIX) shuts down cleanly',
    { skip: process.platform === 'win32' ? 'Windows cannot deliver SIGTERM to a child process' : false },
    async () => {
      const srv = await startServer();
      try {
        srv.child.kill('SIGTERM');
        assert.equal(await srv.exited, 0, srv.logs());
        assert.ok(srv.logs().includes('shut down cleanly'));
      } finally {
        srv.child.kill();
      }
    },
  );
});

describe('graceful shutdown (in process)', () => {
  it('lets the running job finish and record its outcome before the store closes', async () => {
    const app = await buildTestApp();
    const order: string[] = [];
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    app.deps.jobs.register('test.slow', async () => {
      started();
      await new Promise((r) => setTimeout(r, 100));
      order.push('job finished');
    });
    const job = (await app.deps.jobs.enqueue('test.slow', {}))!;
    const stop = app.deps.background.stop.bind(app.deps.background);
    app.deps.background.stop = async () => {
      await stop();
      order.push('background stopped');
    };
    const close = app.deps.store.close.bind(app.deps.store);
    let statusAtClose: string | undefined;
    app.deps.store.close = async () => {
      statusAtClose = (await app.deps.store.repo(C.jobs).get(job.id))?.status;
      order.push('store closed');
      await close();
    };
    // The background loop's timer does not hold the event loop open (unref), so on a quiet process Node could end the
    // test before the job starts ("Promise resolution is still pending"). This keeps it open until the job has run.
    const hold = setInterval(() => {}, 1000);
    try {
      app.deps.background.start(10);
      await running;
      await app.close();
    } finally {
      clearInterval(hold);
    }
    assert.deepEqual(order, ['job finished', 'background stopped', 'store closed']);
    assert.equal(statusAtClose, 'done', 'the outcome was written while the store was open');
  });
});
