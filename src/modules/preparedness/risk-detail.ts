import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { C, type BarangayRow, type DamageRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { access as centreAccess } from '../centres/service.ts';
import { access as commandAccess } from '../command/access.ts';
import { effectiveReady } from '../command/resources.ts';
import { access as directoryAccess, scoped as contactScoped } from '../coordination/service.ts';
import { opensSakuna } from '../disasters/access.ts';
import { registerRows } from '../sakuna-insights/register.ts';
import { requireStaff, scopeList } from '../access/service.ts';

/**
 * The barangay page's lower row (owner, 11 Dec 2026, A2): past disasters, incident pins, centers, response teams and
 * directory contacts for one barangay. Each part is read with the same access its own page uses; a part the person may
 * not read is null, never empty.
 */
const n = z.number().int();
export const Detail = z.object({
  disasters: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        started_on: z.string().nullable(),
        families_affected: n.nullable().meta({ description: 'Families in the validated damage assessment' }),
        evacuated: n.nullable().meta({ description: 'Families evacuated from this barangay; null until check-ins are tied to a disaster' }),
      }),
    )
    .nullable()
    .meta({ description: 'Needs Damage & needs; validated assessments in your offices only, newest first' }),
  incidents: z
    .object({
      total: n,
      located: n,
      pins: z.array(z.object({ lat: z.number(), lng: z.number(), flood: z.boolean() })),
    })
    .nullable()
    .meta({ description: 'Incidents received in the last 365 days; needs Incident reports or Command & response' }),
  centres: z
    .array(z.object({ id: z.string(), name: z.string(), capacity: n.nullable(), services: z.array(z.string()), status: z.string() }))
    .nullable()
    .meta({ description: 'Center profiles in this barangay, as reported; needs Centre profiles' }),
  teams: z
    .array(z.object({ name: z.string(), office: z.string(), coverage: z.array(z.string()), status: z.string() }))
    .nullable()
    .meta({ description: 'Command response teams covering this barangay in your offices; needs Command & response' }),
  contacts: n.nullable().meta({ description: 'Coordination directory contacts for this barangay; needs Coordination directory' }),
});
export type DetailOut = z.infer<typeof Detail>;

/** Runs one part; a 403 (no access) makes it null. */
async function part<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof AppError && e.statusCode === 403) return null;
    throw e;
  }
}
const SERVICE_WORDS: Record<string, string> = {
  water: 'water',
  hygiene: 'toilets',
  medical_support: 'medical',
  generator: 'generator',
  food: 'food',
  child_friendly_space: 'child-friendly space',
  accessible_zones: 'accessible areas',
  security: 'security',
  relief: 'relief',
};
const current = (r: DamageRow) => r.status === 'validated' && r.validated_revision === r.content_revision;

/** Incidents in the range with a map location, for the pins (outside a unit of work: the register opens its own). */
export function incidentPins(req: FastifyRequest, b: BarangayRow, range: { from: string; to: string }) {
  return part(async () => {
    const { rows } = await registerRows(req, { ...range, barangay_id: b.id });
    const pins = rows
      .filter((r) => r.location.lat !== null && r.location.lng !== null)
      .map((r) => ({ lat: r.location.lat!, lng: r.location.lng!, flood: r.type === 'flood' }));
    return { total: rows.length, located: pins.length, pins };
  });
}

/** Everything but the incident pins, inside one unit of work. */
export async function riskDetail(req: FastifyRequest, tx: RepositoryFactory, b: BarangayRow): Promise<Omit<DetailOut, 'incidents'>> {
  const { person } = await requireStaff(req);

  let disasters: DetailOut['disasters'] = null;
  if (opensSakuna(person, 'Damage & needs')) {
    let rows = scopeList(person, 'sakuna', await tx.repo(C.damageAssessments).find({ where: { barangay_id: b.id } }), (r) => r.barangay);
    if (!person.superAdmin) {
      const acl = await tx.repo(C.damageAccess).findOne({ person_id: person.id });
      rows = rows.filter((r) => (acl?.office_ids ?? []).includes(r.office_id));
    }
    const out: NonNullable<DetailOut['disasters']> = [];
    for (const r of rows.filter(current)) {
      const e = await tx.repo(C.damageEvents).get(r.event_id);
      if (e) out.push({ id: e.id, name: e.name, started_on: e.started_on ?? null, families_affected: r.data.families, evacuated: null });
    }
    disasters = out.sort((a, c) => (c.started_on ?? '').localeCompare(a.started_on ?? '') || a.name.localeCompare(c.name));
  }

  const centres = await part(async () => {
    await centreAccess(req, tx);
    const rows = await tx.repo(C.evacuationCentres).find({ where: { managed_profile: true, barangay: b.name } });
    return rows
      .flatMap((row) => {
        const p = row.profile_state?.profile;
        if (!p) return [];
        const s = Object.entries(p.reported_services ?? {});
        const services = [
          ...s.filter(([, v]) => v === 'available').map(([k]) => SERVICE_WORDS[k] ?? k),
          ...s.filter(([k, v]) => v === 'unavailable' && k === 'generator').map(() => 'no generator'),
        ];
        return [{ id: row.id, name: p.name, capacity: p.reported_capacity, services, status: p.reported_status.toLowerCase() }];
      })
      .sort((a, c) => a.name.localeCompare(c.name));
  });

  const teams = await part(async () => {
    const ctx = await commandAccess(req, tx);
    const areas = await tx.repo(C.commandResourceAreas).find({ where: { barangay_id: b.id } });
    const now = req.server.deps.clock.now().toISOString();
    const out: NonNullable<DetailOut['teams']> = [];
    for (const a of areas) {
      if (ctx.offices && !ctx.offices.includes(a.office_id)) continue;
      const r = await tx.repo(C.commandResources).get(a.resource_id);
      if (!r || r.kind !== 'team') continue;
      const office = await tx.repo(C.offices).get(r.office_id);
      const coverage: string[] = [];
      for (const id of r.barangay_ids) {
        const c = await tx.repo(C.barangays).get(id);
        if (c) coverage.push(c.name);
      }
      const ready = await effectiveReady(tx, r, now);
      out.push({
        name: r.name,
        office: office ? office.key.toUpperCase() : '',
        coverage,
        status: ready.available ? 'available' : ready.current ? (r.readiness?.state ?? 'unknown') : 'unknown',
      });
    }
    return out.sort((a, c) => a.name.localeCompare(c.name));
  });

  const contacts = await part(async () => {
    await directoryAccess(req, tx);
    let count = 0;
    for (const row of await tx.repo(C.hotlines).find({ where: { managed_directory: true }, limit: 501 })) {
      if (!row.coordination?.data.barangay_ids.includes(b.id)) continue;
      if (await part(() => contactScoped(req, tx, row.id))) count++;
    }
    return count;
  });

  return { disasters, centres, teams, contacts };
}
