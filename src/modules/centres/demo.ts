import type { FastifyInstance, FastifyRequest } from 'fastify';
import { C, type EvacuationCentreRow, type UserRow } from '../../data/collections.ts';
import { Create, Sharing } from './schemas.ts';
import { create, share } from './service.ts';

/**
 * BE-09b (owner decision, option b): sample centre profiles for the demo, so residents of a demo build see centres
 * through the public GET /centre-profiles. Separate managed profiles, never the three staff sample centres (which stay in
 * GET /evacuation-centres for the portal). Each name says it is a sample; the barangays are real (the reference list),
 * nothing else about them is: no address, capacity, manager, contact or location. They are marked samples durably
 * (sample_origin, is_sample) through `create`'s demo-only option.
 *
 * Saved and shared by the demo Super Admin through the same service calls the routes use (access, actual actor, private
 * grant, scope, duplicate guard, command receipt, history, audit, sharing window). Idempotent per name. On a later demo
 * boot a sample nobody edited or withdrew is shared again when its sharing has ended or ends within RENEW_DAYS.
 */
const BARANGAYS = ['Matanglad', 'Jamorawon', 'Tawad', 'Bacolod'];
const sampleCentreName = (barangay: string) => `Sample Centre: ${barangay}`;
const NOTE = 'Demo sample, not an LGU-listed evacuation centre. Nothing about it was checked.';
const SHARE_DAYS = 90;
const RENEW_DAYS = 30;
const DAY = 86_400_000;
const STAFF_ACTIONS = new Set(['edit', 'withdraw', 'adopt']);

/** The request the service calls read: the demo Super Admin, signed in as themselves, on the route that would carry the call. */
function seedRequest(app: FastifyInstance, user: UserRow, url: string, params: Record<string, string>): FastifyRequest {
  return {
    server: app,
    auth: { identity: { uid: user.auth_uid }, user },
    headers: {},
    id: 'seed:demo-centres',
    ip: undefined,
    params,
    routeOptions: { url },
  } as unknown as FastifyRequest;
}

export async function seedDemoCentres(app: FastifyInstance): Promise<{ created: number; shared: number; skipped?: string }> {
  const { store, clock, ids } = app.deps;
  const profile = await store.repo(C.staffProfiles).findOne({ person_id: 'sa' });
  const user = profile ? await store.repo(C.users).get(profile.user_id) : null;
  if (!profile?.super_admin || !user?.demo || user.disabled_at) return { created: 0, shared: 0, skipped: 'no demo Super Admin' };
  let created = 0,
    shared = 0;
  for (const barangay of BARANGAYS) {
    const ref = await store.repo(C.barangays).findOne({ name: barangay });
    if (!ref) continue;
    const name = sampleCentreName(barangay);
    let row: EvacuationCentreRow | null = await store.repo(C.evacuationCentres).findOne({ name });
    if (row && !(row.managed_profile && row.profile_state?.sample_origin)) continue; // that name belongs to someone else's record
    if (!row) {
      const body = Create.parse({
        client_uuid: ids.uuid(),
        profile: {
          name,
          barangay_id: ref.id,
          address: `Sample address only (Barangay ${barangay}, Milagros, Masbate)`,
          manager: 'Sample: no manager on record',
          contact: '',
          reported_capacity: null,
          reported_status: 'Standby',
          latitude: null,
          longitude: null,
          location_source: '',
          source_evidence: NOTE,
        },
      });
      const receipt = await store.run((tx) =>
        create(seedRequest(app, user, '/staff/centre-profiles', {}), tx, body, undefined, undefined, { sample: true }),
      );
      row = await store.repo(C.evacuationCentres).require(receipt.entity_id);
      created++;
    }
    const s = row.profile_state!;
    const now = clock.now().getTime();
    if (s.sharing && s.sharing.content_revision === s.content_revision && Date.parse(s.sharing.expires_at) - now > RENEW_DAYS * DAY)
      continue;
    if (s.content_revision !== 1) continue; // edited by staff: sharing it again is theirs to decide
    const history = await store.repo(C.centreHistory).find({ where: { centre_id: row.id }, limit: 501 });
    // A history past 500 rows was not read in full (round 2 item 8): treat it as edited by staff and leave it alone.
    if (history.length > 500 || history.some((h) => STAFF_ACTIONS.has(h.action))) continue;
    const body = Sharing.parse({
      client_uuid: ids.uuid(),
      expected_version: row.version,
      attested: true,
      checked_at: new Date(now).toISOString(),
      expires_at: new Date(now + SHARE_DAYS * DAY).toISOString(),
      evidence: NOTE,
    });
    const id = row.id;
    await store.run((tx) => share(seedRequest(app, user, '/staff/centre-profiles/:id/share', { id }), tx, id, body));
    shared++;
  }
  return { created, shared };
}
