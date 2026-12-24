import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { C } from '../src/data/collections.ts';
import { manilaDate } from '../src/lib/time.ts';
import type { ContentType } from '../src/modules/alerts/schemas.ts';
import { bearer, PERLITA, signIn } from './helpers.ts';
import { staff } from './request-helpers.ts';
/** MDRRMO Staff 1: writes and reviews advisories for the MDRRMO office, never approves them (BE-14). */
export async function alertAuthor(app: FastifyInstance): Promise<Record<string, string>> {
  return bearer(await signIn(app, staff('mdrrmo1')));
}
export async function alertFixture(
  app: FastifyInstance,
  sa: Record<string, string>,
  phase: 'Draft' | 'Approved' | 'Published' = 'Draft',
  publicAudience = false,
  patch: Partial<ContentType> = {},
) {
  const citizen = bearer(await signIn(app, PERLITA));
  const account = (await app.deps.store.repo(C.residentAccounts).findOne({ email: PERLITA }))!;
  const office = (await app.deps.store.repo(C.offices).findOne({ key: 'mdrrmo' }))!;
  const at = app.deps.clock.now().toISOString(),
    expiry = new Date(app.deps.clock.now().getTime() + 86400000).toISOString(),
    sourceExpiry = new Date(app.deps.clock.now().getTime() + 2 * 86400000).toISOString();
  const request = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT', path: string, body?: unknown, headers = sa, status = 200) => {
    const r = await app.inject({ method, url: '/api/v1' + path, headers, ...(body ? { payload: body as object } : {}) });
    assert.equal(r.statusCode, status, r.body);
    return r.json();
  };
  const community = await request(
    'POST',
    '/staff/alert-communities',
    {
      client_uuid: randomUUID(),
      data: {
        office_id: office.id,
        barangay_id: account.barangay_id,
        name: 'Synthetic sourced community ' + randomUUID(),
        provenance: { source: 'Synthetic source, not official geometry', checked_at: at, expires_at: sourceExpiry },
        active: true,
      },
    },
    sa,
    201,
  );
  // BE-21: the community is new, so Perlita's membership of it is new (version 0); her other communities stay as they are.
  await request('PUT', `/staff/alert-communities/${community.id}/members/${account.user_id}`, {
    client_uuid: randomUUID(),
    expected_version: 0,
    provenance: { source: 'Synthetic explicit membership', checked_at: at, expires_at: sourceExpiry },
    active: true,
  });
  const content: ContentType = {
    office_id: office.id,
    title: 'Synthetic advisory exercise',
    authority: 'Synthetic authorized office exercise',
    authority_source: 'Synthetic source only',
    level: 'warning',
    audience: publicAudience ? 'municipality_public' : 'communities',
    community_ids: publicAudience ? [] : [community.id],
    body: 'Synthetic authoritative message exercise; no real warning',
    protective_action: 'Synthetic protective instruction for testing only',
    assistance: 'Synthetic assistance route, not an emergency contact',
    assistance_source: 'Synthetic verified source',
    source_url: null,
    issued_at: new Date(app.deps.clock.now().getTime() - 60000).toISOString(),
    expires_at: expiry,
    push_text: 'Synthetic protective message',
    sms_text: 'Synthetic protective message',
    ...patch,
  };
  const createBody = { client_uuid: randomUUID(), content };
  // Live test 24 Dec 2026 (B5.12): the writer can't approve their own advisory, so MDRRMO Staff 1 writes it and the
  // caller (usually the Super Admin) can review and approve it.
  const author = await alertAuthor(app);
  const initial = await request('POST', '/staff/alert-advisories', createBody, author, 201);
  const path = '/staff/alert-advisories/' + initial.advisory.id;
  let bundle = initial;
  const key = () => ({ client_uuid: randomUUID(), expected_version: bundle.advisory.version });
  if (phase !== 'Draft') {
    bundle = await request('POST', path + '/review', {
      ...key(),
      checks: { audience: true, action: true, equivalence: true },
      source: 'Synthetic independent checks',
    });
    bundle = await request('POST', path + '/approve', {
      ...key(),
      checks: { audience: true, action: true, equivalence: true },
      source: 'Synthetic actual approver',
    });
  }
  if (phase === 'Published') {
    if (!publicAudience)
      bundle = await request('POST', path + '/followup', {
        ...key(),
        community_id: community.id,
        owner_person_id: 'sa',
        finding: 'Unknown membership/transport reach remains',
        action: 'Synthetic accountable coverage follow-up',
        due_on: manilaDate(app.deps.clock.now()),
      });
    bundle = await request('POST', path + '/publish', { ...key(), reason: 'Synthetic explicitly published exercise' });
  }
  return { request, path, initial, bundle, content, community, office, account, citizen, createBody, author };
}
