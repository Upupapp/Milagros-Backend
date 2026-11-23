/* global fetch, performance */
// Dependency-free load smoke (Sprint 28) for machines without k6: N requests at concurrency C against a running server.
//   node scripts/load-smoke.mjs [baseUrl] [requests=500] [concurrency=20]
// Run the server with RATE_LIMIT=off (or raise the limits): one demo user is far above the per-user read limit.
const base = process.argv[2] ?? 'http://127.0.0.1:3000/api/v1';
const total = Number(process.argv[3] ?? 500);
const conc = Number(process.argv[4] ?? 20);
const sign = await fetch(`${base}/dev/auth/sign-in`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ identifier: 'perlita.quiambao@example.com', password: 'demo' }),
});
if (!sign.ok) {
  console.error('sign-in failed', sign.status, await sign.text());
  process.exit(1);
}
const { token } = await sign.json();
const paths = [
  ['/app-content', false],
  ['/posts?limit=10', false],
  ['/auth/me', true],
  ['/citizen/notifications?limit=20', true],
  ['/directory', false],
];
const times = [];
let failed = 0;
let next = 0;
async function worker() {
  while (next < total) {
    const [p, auth] = paths[next++ % paths.length];
    const t = performance.now();
    const r = await fetch(base + p, { headers: auth ? { authorization: `Bearer ${token}` } : {} });
    await r.arrayBuffer();
    times.push(performance.now() - t);
    if (r.status >= 400) failed++;
  }
}
const t0 = performance.now();
await Promise.all(Array.from({ length: conc }, worker));
const secs = (performance.now() - t0) / 1000;
times.sort((a, b) => a - b);
const pct = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))].toFixed(1);
console.log(
  JSON.stringify({
    requests: times.length,
    failed,
    concurrency: conc,
    rps: Math.round(times.length / secs),
    p50_ms: pct(0.5),
    p95_ms: pct(0.95),
    p99_ms: pct(0.99),
  }),
);
process.exit(failed ? 1 : 0);
