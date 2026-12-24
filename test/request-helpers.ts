// Shared setup for the staff workflow and appeals tests (Sprints 14–15).
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { C } from '../src/data/collections.ts';
import { optionalAt } from '../src/modules/catalog/service.ts';
import { liveServiceFor, uploadRequired } from '../src/modules/requests/service.ts';
import { bearer, multipart, signIn } from './helpers.ts';

export type H = Record<string, string>;
export const staff = (id: string) => `${id}@milagros-admin.test`;
const ALL_CHECKS = { details: true, id_photo: true, id_matches: true, face: true, residency: true, no_duplicate: true };

export const caller =
  (app: FastifyInstance) =>
  (method: string, url: string, headers: H = {}, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/api/v1${url}`,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

/** v1.1.4: app content purposes need their aspect ratio (banner 16:9, poster 3:4, welcome_screen / welcome 9:19.5). */
const SIZES: Record<string, [number, number]> = { banner: [32, 18], poster: [30, 40], welcome_screen: [18, 39], welcome: [18, 39] };
export async function uploadAs(app: FastifyInstance, h: H, purpose = 'requirement', size?: [number, number]) {
  const [width, height] = size ?? SIZES[purpose] ?? [32, 32];
  const png = await sharp({ create: { width, height, channels: 3, background: '#4a7' } })
    .png()
    .toBuffer();
  const mp = multipart({ purpose }, { data: png, contentType: 'image/png', filename: `${purpose}.png` });
  const res = await app.inject({ method: 'POST', url: '/api/v1/files', headers: { ...h, ...mp.headers }, payload: mp.payload });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id as string;
}

/** Registers a resident in a barangay and verifies them through the S9 flow (approved by the Super Admin). */
export async function verifiedCitizen(app: FastifyInstance, o: { first: string; last: string; mobile: string; barangay: string }) {
  const call = caller(app);
  const email = `${o.first}.${o.last}@example.com`.toLowerCase();
  const reg = await call(
    'POST',
    '/citizen/register',
    {},
    {
      first_name: o.first,
      last_name: o.last,
      birthdate: '1988-03-15',
      sex: 'Female',
      mobile: o.mobile,
      email,
      barangay: o.barangay,
      password: 'Sample-Pass1',
      terms_accepted: true,
    },
  );
  assert.equal(reg.statusCode, 201, reg.body);
  const h = bearer(await signIn(app, email, 'Sample-Pass1'));
  const sub = await call('POST', '/citizen/verification', h, {
    id_type: 'PhilSys',
    id_scan_file_id: await uploadAs(app, h, 'id_scan'),
    selfie_file_id: await uploadAs(app, h, 'selfie'),
    terms_accepted: true,
  });
  assert.equal(sub.statusCode, 201, sub.body);
  const userId = (await call('GET', '/auth/me', h)).json().user.id as string;
  const account = (await app.deps.store.repo(C.residentAccounts).findOne({ user_id: userId }))!;
  const s = (await app.deps.store.repo(C.verificationSubmissions).findOne({ account_id: account.id }))!;
  const sa = bearer(await signIn(app, staff('sa')));
  const ok = await call('POST', `/staff/verification/${s.id}/decision`, sa, { decision: 'approve', checks: ALL_CHECKS });
  assert.equal(ok.statusCode, 200, ok.body);
  return { h, email, userId, accountId: account.id, residentNo: account.resident_no };
}

export async function notesFor(app: FastifyInstance, userId: string) {
  await app.deps.background.drain();
  return (await app.deps.store.repo(C.notifications).all({ user_id: userId })).map((n) => n.kind);
}

/**
 * BE-11: POST /citizen/requests needs a file for every mandatory document requirement, as the app sends them. Adds one
 * fresh upload (owned by `h`) for each such requirement the body does not attach yet. A body for a service that is not
 * live is returned as it is, so the test still sees the route's own answer.
 */
export async function withRequiredFiles<T extends Record<string, unknown>>(app: FastifyInstance, h: H, body: T): Promise<T> {
  const key = (body['service_key'] ?? body['serviceKey']) as string | undefined;
  if (!key) return body;
  let required: string[];
  try {
    const { def } = await liveServiceFor(app.deps.store, key);
    required = uploadRequired(def, await optionalAt(app.deps.store, def.key, def.version));
  } catch {
    return body;
  }
  const given = (body['attachments'] as { requirement: string }[] | undefined) ?? [];
  const add = [];
  for (const requirement of required.filter((q) => !given.some((a) => a.requirement === q)))
    add.push({ requirement, file_id: await uploadAs(app, h) });
  return add.length ? { ...body, attachments: [...given, ...add] } : body;
}

/**
 * Ticks every requirement of a request as received, as staff do after opening each file (E2E 24 Dec 2026: the files a
 * resident sends start unticked, so a test that approves ticks them first). Needs the Process action and the request
 * under verification.
 */
export async function tickAll(app: FastifyInstance, h: H, id: string): Promise<void> {
  const call = caller(app);
  const d = (await call('GET', `/staff/requests/${id}`, h)).json() as { requirements: { label: string; received: boolean }[] };
  for (const q of d.requirements.filter((x) => !x.received)) {
    const res = await call('POST', `/staff/requests/${id}/requirements`, h, { requirement: q.label, received: true });
    if (res.statusCode !== 200) throw new Error(`tick ${q.label}: ${res.statusCode} ${res.body}`);
  }
}
