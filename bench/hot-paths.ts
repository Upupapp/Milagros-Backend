/**
 * Hot-path benchmark (v1 review sweep). Builds the demo app on the memory store, adds N synthetic residents with
 * requests, notifications, delivery logs and audit rows, then times the staff read paths, a single write, the
 * nightly duplicate scan and a whole-LGU broadcast.
 *
 *   npx tsx bench/hot-paths.ts [residents=3000] [dupResidents=1500]
 *
 * Synthetic data only (AGENTS.md rule 1). Prints one JSON object; numbers are milliseconds unless named otherwise.
 */
import { performance } from 'node:perf_hooks';
import { buildApp } from '../src/app.ts';
import { parseConfig } from '../src/config/env.ts';
import { C, type RequestRow, type ResidentAccountRow } from '../src/data/collections.ts';
import { scanAll } from '../src/modules/duplicates/matcher.ts';

const N = Number(process.argv[2] ?? 3000);
const DUP_N = Number(process.argv[3] ?? 1500);
const SECRET = 'bench-secret-bench-secret-bench-secret-01';

async function boot() {
  const config = parseConfig({
    NODE_ENV: 'test',
    DATA_ADAPTER: 'memory',
    LOG_LEVEL: 'silent',
    AUTH_MOCK_SECRET: SECRET,
    STORAGE: 'memory',
    FILES_URL_SECRET: SECRET,
    SEED_DEMO_ON_BOOT: 'true',
    SEED_DEMO_REQUESTS: 'true',
    RATE_LIMIT: 'off',
  });
  const app = await buildApp({ config, logger: false });
  await app.ready();
  return app;
}

const FIRST = [
  'Ana',
  'Ben',
  'Carla',
  'Dante',
  'Elena',
  'Fidel',
  'Gina',
  'Hector',
  'Ines',
  'Jose',
  'Karla',
  'Luis',
  'Mara',
  'Nilo',
  'Olga',
  'Pio',
];
const LAST = [
  'Abad',
  'Bautista',
  'Cruz',
  'Dela Paz',
  'Espiritu',
  'Flores',
  'Garcia',
  'Hernandez',
  'Ignacio',
  'Javier',
  'Lopez',
  'Mendoza',
  'Navarro',
  'Ocampo',
  'Perez',
  'Quinto',
  'Ramos',
  'Santos',
  'Torres',
  'Uy',
];

/** Deterministic synthetic accounts: ~2% share name+birthdate, ~1% share a mobile (so the scan finds real pairs). */
function synthAccounts(
  template: ResidentAccountRow,
  barangays: { id: string; name: string }[],
  n: number,
  prefix: string,
): ResidentAccountRow[] {
  const out: ResidentAccountRow[] = [];
  for (let i = 0; i < n; i++) {
    const b = barangays[i % barangays.length]!;
    const twin = i % 50 === 49 ? i - 1 : i;
    const day = String(1 + (twin % 28)).padStart(2, '0');
    const month = String(1 + (Math.floor(twin / 28) % 12)).padStart(2, '0');
    const year = 1950 + (Math.floor(twin / 336) % 55);
    out.push({
      ...structuredClone(template),
      id: `${prefix}-acc-${i}`,
      user_id: `${prefix}-user-${i}`,
      resident_no: `MM-RES-2025-${prefix}${String(i).padStart(6, '0')}`,
      first_name: FIRST[twin % FIRST.length]!,
      last_name: `${LAST[Math.floor(twin / FIRST.length) % LAST.length]!}${Math.floor(twin / (FIRST.length * LAST.length))}`,
      birthdate: `${year}-${month}-${day}`,
      mobile: i % 100 === 99 ? `0917${String(i - 1).padStart(7, '0')}` : `0917${String(i).padStart(7, '0')}`,
      email: `bench.${prefix}.${i}@example.test`,
      barangay: b.name,
      barangay_id: b.id,
      status: i % 3 === 0 ? 'Approved' : i % 3 === 1 ? 'Pending Review' : 'Unverified',
      blocked: false,
    } as ResidentAccountRow);
  }
  return out;
}

async function time<T>(fn: () => Promise<T>, runs = 5): Promise<{ ms: number; result: T }> {
  let result!: T;
  const t: number[] = [];
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    result = await fn();
    t.push(performance.now() - s);
  }
  t.sort((a, b) => a - b);
  return { ms: Math.round(t[Math.floor(t.length / 2)]! * 10) / 10, result };
}

async function main() {
  const app = await boot();
  const { store } = app.deps;
  const barangays = (await store.repo(C.barangays).all())
    .map((b) => ({ id: b.id, name: b.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const accTpl = (await store.repo(C.residentAccounts).all()).sort((a, b) => a.resident_no.localeCompare(b.resident_no))[0]!;
  const reqTpl = (await store.repo(C.requests).all({ kind: 'dokyu' })).sort((a, b) =>
    a.reference_no.localeCompare(b.reference_no),
  )[0] as RequestRow;
  const noteTpl = (await store.repo(C.notifications).all()).sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title),
  )[0];

  const accounts = synthAccounts(accTpl, barangays, N, 'b');
  const seedStart = performance.now();
  await store.run(async (tx) => {
    for (const a of accounts) await tx.repo(C.residentAccounts).insert(a);
    for (let i = 0; i < N * 2; i++) {
      const a = accounts[i % N]!;
      await tx.repo(C.requests).insert({
        ...structuredClone(reqTpl),
        id: `b-req-${i}`,
        reference_no: `DOK-B-${i}`,
        client_uuid: `b-req-${i}`,
        applicant_user_id: a.user_id,
        applicant_account_id: a.id,
        applicant_name: `${a.first_name} ${a.last_name}`,
        barangay: a.barangay,
        barangay_id: a.barangay_id,
        status: ['Submitted', 'Under Verification', 'Approved', 'Released'][i % 4]!,
        claimed_by_user_id: null,
      } as RequestRow);
    }
    if (noteTpl) {
      for (let i = 0; i < N * 4; i++) {
        const a = accounts[i % N]!;
        await tx.repo(C.notifications).insert({
          ...structuredClone(noteTpl),
          id: `b-note-${i}`,
          user_id: a.user_id!,
          event_id: `b-evt-${i}`,
          dedupe_key: null,
          data: i % 2 ? { broadcast_id: `b-bc-${i % 10}` } : {},
        });
        await tx.repo(C.deliveryLog).insert({
          notification_id: `b-note-${i}`,
          user_id: a.user_id,
          device_id: null,
          transport: 'push',
          to: null,
          status: 'no_device',
          error: null,
          payload: null,
          provider: 'mock',
        });
      }
    }
    for (let i = 0; i < N * 4; i++)
      await tx.repo(C.auditLog).insert({
        actor_user_id: null,
        actor_person_id: null,
        actor_name: 'Bench',
        viewing_as_person_id: null,
        viewing_as_name: null,
        action: 'bench.row',
        entity: 'bench',
        entity_id: String(i),
        before: null,
        after: { i },
        request_id: null,
        ip: null,
      });
  });
  const seedMs = Math.round(performance.now() - seedStart);

  const tok = async (id: string) =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/dev/auth/sign-in',
        payload: { identifier: `${id}@milagros-admin.test`, password: 'demo' },
      })
    ).json().token as string;
  const sa = { authorization: `Bearer ${await tok('sa')}` };
  const get = (url: string) => async () => {
    const r = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: sa });
    if (r.statusCode !== 200) throw new Error(`${url} → ${r.statusCode} ${r.body.slice(0, 200)}`);
    return r.json();
  };
  if (process.env['BENCH_GOLDEN']) {
    // Equivalence check for refactors: dump the staff read models (minus timestamps) instead of timing them.
    const dump: Record<string, unknown> = {};
    for (const id of ['sa', 'viewer']) {
      const h = { authorization: `Bearer ${await tok(id)}` };
      for (const url of [
        '/staff/dashboard',
        '/staff/work-queue?limit=500',
        '/staff/search?q=Bautista',
        '/staff/search?q=DOK-B-12',
        '/staff/delivery-log?limit=500',
      ]) {
        const r = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: h });
        const body = r.json();
        delete body.generated_at;
        dump[`${id} ${url}`] = { status: r.statusCode, body };
      }
    }
    process.stdout.write(JSON.stringify(dump) + '\n');
    await app.close();
    return;
  }
  const out: Record<string, unknown> = {
    residents: N,
    requests: N * 2,
    notifications: N * 4,
    delivery_log: N * 4,
    audit_log: N * 4,
    seed_ms: seedMs,
  };
  out['dashboard_ms'] = (await time(get('/staff/dashboard'))).ms;
  out['work_queue_ms'] = (await time(get('/staff/work-queue?limit=50'))).ms;
  // Cold: right after a write to a searched collection (the old code always paid this); warm: repeated queries.
  out['search_cold_ms'] = (
    await time(async () => {
      const a = (await store.repo(C.residentAccounts).findOne({ id: accounts[0]!.id }))!;
      await store.repo(C.residentAccounts).update(a.id, { occupation: `bench ${Math.random()}` });
      const s = performance.now();
      await get('/staff/search?q=Bautista')();
      return Math.round((performance.now() - s) * 10) / 10;
    })
  ).result;
  out['search_ms'] = (await time(get('/staff/search?q=Bautista'))).ms;
  out['delivery_log_ms'] = (await time(get('/staff/delivery-log?limit=50'))).ms;
  // One small write while big collections exist (the unit of work used to copy every collection it touched).
  out['single_audit_write_ms'] = (
    await time(
      () =>
        store.run(async (tx) =>
          tx.repo(C.auditLog).insert({
            actor_user_id: null,
            actor_person_id: null,
            actor_name: 'Bench',
            viewing_as_person_id: null,
            viewing_as_name: null,
            action: 'bench.one',
            entity: 'bench',
            entity_id: null,
            before: null,
            after: null,
            request_id: null,
            ip: null,
          }),
        ),
      20,
    )
  ).ms;

  // Whole-LGU broadcast: create, then time the job run(s) until the outbox is empty.
  const create = await app.inject({
    method: 'POST',
    url: '/api/v1/staff/broadcasts',
    headers: sa,
    payload: { title: 'Bench broadcast', body: 'Synthetic broadcast for the benchmark.' },
  });
  if (create.statusCode !== 201 && create.statusCode !== 200) throw new Error(`broadcast → ${create.statusCode} ${create.body}`);
  const writes: number[] = [];
  const origRun = store.run.bind(store);
  let depth = 0;
  // Counts the notifications each top-level unit of work adds (how big one transaction gets).
  (store as { run: typeof store.run }).run = async (fn) => {
    if (depth > 0) return origRun(fn);
    depth++;
    const before = await store.repo(C.notifications).count();
    try {
      return await origRun(fn);
    } finally {
      depth--;
      const after = await store.repo(C.notifications).count();
      if (after > before) writes.push(after - before);
    }
  };
  const bs = performance.now();
  await app.deps.background.drain();
  out['broadcast_send_ms'] = Math.round(performance.now() - bs);
  (store as { run: typeof store.run }).run = origRun;
  out['broadcast_list_ms'] = (await time(get('/staff/broadcasts'))).ms;
  out['broadcast_recipients'] = writes.reduce((s, x) => s + x, 0);
  out['broadcast_largest_unit_of_work'] = Math.max(0, ...writes);
  out['broadcast_units_of_work'] = writes.length;
  await app.close();

  // Nightly duplicate scan on a fresh store with DUP_N accounts.
  const app2 = await boot();
  const dupAccounts = synthAccounts(accTpl, barangays, DUP_N, 'd');
  await app2.deps.store.run(async (tx) => {
    for (const a of dupAccounts) await tx.repo(C.residentAccounts).insert(a);
  });
  const ds = performance.now();
  const flagged = await scanAll(app2.deps.store, app2.deps.clock);
  out['duplicate_scan_accounts'] = DUP_N;
  out['duplicate_scan_ms'] = Math.round(performance.now() - ds);
  out['duplicate_pairs_flagged'] = flagged;
  await app2.close();
  process.stdout.write(JSON.stringify(out, null, 1) + '\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
