/* global __ENV */
// k6 load test against the local runner (Sprint 28). Not run in CI: install k6, start `npm start`, then
//   k6 run load/k6-smoke.js            (BASE_URL defaults to http://127.0.0.1:3000/api/v1)
// Targets are the plan's local acceptance bar; real numbers come from the deployed stack.
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:3000/api/v1';
export const options = {
  scenarios: {
    residents: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: '30s', target: 20 },
        { duration: '1m', target: 20 },
        { duration: '15s', target: 0 },
      ],
    },
  },
  thresholds: { http_req_failed: ['rate<0.01'], http_req_duration: ['p(95)<300'] },
};

export function setup() {
  const r = http.post(`${BASE}/dev/auth/sign-in`, JSON.stringify({ identifier: 'perlita.quiambao@example.com', password: 'demo' }), {
    headers: { 'Content-Type': 'application/json' },
  });
  return { token: r.json('token') };
}

export default function (data) {
  const auth = { headers: { Authorization: `Bearer ${data.token}` } };
  check(http.get(`${BASE}/app-content`), { 'app content 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/posts?limit=10`), { 'posts 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/auth/me`, auth), { 'me 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/citizen/notifications?limit=20`, auth), { 'inbox 200': (r) => r.status === 200 });
  check(http.get(`${BASE}/catalog/services`, auth), { 'catalog ok': (r) => r.status === 200 || r.status === 404 });
  sleep(1);
}
