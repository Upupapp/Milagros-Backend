import { definedOnly } from '../../lib/objects.ts';
import type { FastifyRequest } from 'fastify';
import {
  C,
  type AdvisoryRow,
  type EvacuationCentreRow,
  type HotlineRow,
  type IncidentRow,
  type IncidentStatus,
} from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { UniqueViolationError, type DataStore, type NewRow, type RepositoryFactory } from '../../ports/repository.ts';
import { requireCapability } from '../../plugins/auth.ts';
import { can } from '../access/engine.ts';
import {
  assertAudienceInScope,
  assertCan,
  assertInScope,
  assertSub,
  requireStaff,
  scopeList,
  scopeIn,
  type StaffContext,
} from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, saveChange } from '../audit/no-change.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';
import { attachFile } from '../files/service.ts';
import { fullName } from '../../lib/format-name.ts';
import { foldText, hasWords } from '../../lib/fold-text.ts';
import { phoneDevices } from '../identity/devices.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { assertLegacyChannel, assertLegacyRow, legacyPublicRows } from '../coordination/service.ts';
import { assertLegacyCentreIdentity } from '../centres/service.ts';
import { assertWithin } from '../../lib/row-limits.ts';

const TAB = 'sakuna';
const SUB = {
  incidents: 'Incident reports',
  hotlines: 'Hotlines',
  centres: 'Evacuation centres',
  advisories: 'Advisories & alerts',
} as const;

/** Mobile incident_report_screen kinds (key → label). */
export const INCIDENT_TYPES: Record<string, string> = {
  flood: 'Flooding',
  fire: 'Fire',
  landslide: 'Landslide',
  medical: 'Medical emergency',
  road: 'Road accident',
  other: 'Other concern',
};
/** What the resident app shows for each portal status (mobile request timelines say "Submitted" for a new report). */
const RESIDENT_LABEL: Record<IncidentStatus, string> = { New: 'Submitted', Acknowledged: 'Acknowledged', Closed: 'Closed' };
const NEXT: Record<IncidentStatus, IncidentStatus[]> = { New: ['Acknowledged', 'Closed'], Acknowledged: ['Closed'], Closed: [] };

function typeKey(input: string): string {
  const v = input.trim().toLowerCase();
  const hit = Object.entries(INCIDENT_TYPES).find(([k, label]) => k === v || label.toLowerCase() === v);
  if (!hit)
    throw new AppError(400, 'VALIDATION_FAILED', `Unknown incident type "${input}"; use one of ${Object.keys(INCIDENT_TYPES).join(', ')}`, {
      field: 'type',
    });
  return hit[0];
}

// ---------------------------------------------------------------- incidents (citizen)
interface IncidentInput {
  client_uuid: string;
  type: string;
  title?: string | undefined;
  severity?: 'low' | 'medium' | 'high' | undefined;
  barangay?: string | undefined;
  barangay_id?: string | undefined;
  sitio?: string | undefined;
  landmark?: string | undefined;
  description: string;
  lat?: number | undefined;
  lng?: number | undefined;
  photo_file_id?: string | undefined;
  source?: 'Mobile App' | 'Citizen Portal' | undefined;
}

export function citizenIncidentDto(r: IncidentRow) {
  return {
    id: r.id,
    ref: r.ref,
    client_uuid: r.client_uuid,
    type_key: r.type_key,
    type: r.type,
    title: r.title,
    severity: r.severity,
    barangay: r.barangay,
    sitio: r.sitio,
    description: r.description,
    lat: r.lat,
    lng: r.lng,
    photo_file_id: r.photo_file_id,
    status: r.status,
    status_label: RESIDENT_LABEL[r.status],
    office: 'MDRRMO',
    submitted_at: r.created_at,
    updated_at: r.updated_at,
    history: r.history.map((h) => ({
      status: h.status,
      status_label: RESIDENT_LABEL[h.status],
      at: h.at,
      remarks: r.command_managed ? null : h.remarks,
    })),
  };
}
function staffIncidentDto(r: IncidentRow) {
  return {
    ...citizenIncidentDto(r),
    reporter_name: r.reporter_name,
    reporter_mobile: r.reporter_mobile,
    account_id: r.account_id,
    source: r.source,
    history: r.history,
    version: r.version,
  };
}

export async function reportIncident(
  req: FastifyRequest,
  input: IncidentInput,
): Promise<{ created: boolean; dto: ReturnType<typeof citizenIncidentDto> }> {
  const { user, account } = await requireCapability(req, 'sakuna_incident');
  const { store, refs, clock, events } = req.server.deps;
  const prior = await store.repo(C.incidents).findOne({ user_id: user.id, client_uuid: input.client_uuid });
  if (prior) {
    if (prior.command_managed) throw new AppError(409, 'COMMAND_ENDPOINT_REQUIRED', 'Report this from the incident report screen.');
    return { created: false, dto: citizenIncidentDto(prior) };
  }
  // A report is never refused over the phone's position (25 Dec 2026): one coordinate alone is no position, so it is left out.
  const paired = input.lat !== undefined && input.lng !== undefined;
  const key = typeKey(input.type);
  const description = input.description.trim();
  if (description.length < 10)
    throw new AppError(400, 'VALIDATION_FAILED', 'Describe what happened (at least 10 characters)', { field: 'description' });
  const ref = await refs.next('IR');
  try {
    return await store.run(async (tx) => {
      const b =
        input.barangay === undefined && input.barangay_id === undefined
          ? await resolveBarangayRef(tx, { barangay_id: account.barangay_id })
          : await resolveBarangayRef(tx, { barangay: input.barangay, barangay_id: input.barangay_id });
      const at = clock.now().toISOString();
      const row = await tx.repo(C.incidents).insert({
        ref,
        client_uuid: input.client_uuid,
        user_id: user.id,
        account_id: account.id,
        reporter_name: fullName(account),
        reporter_mobile: account.mobile,
        type_key: key,
        type: INCIDENT_TYPES[key]!,
        title: input.title?.trim() || INCIDENT_TYPES[key]!,
        severity: input.severity ?? null,
        barangay: b.name,
        sitio: (input.sitio ?? input.landmark)?.trim() || null,
        description,
        lat: paired ? input.lat! : null,
        lng: paired ? input.lng! : null,
        photo_file_id: input.photo_file_id ?? null,
        status: 'New',
        source: input.source ?? 'Mobile App',
        history: [{ status: 'New', by: fullName(account), at, remarks: null }],
      });
      if (input.photo_file_id) {
        const f = await attachFile(
          tx,
          input.photo_file_id,
          { entity: 'incident', entity_id: row.id },
          { purposes: ['incident_photo'], ownerUserId: user.id, field: 'photo_file_id' },
        );
        // The report's barangay is the scope key, so MDRRMO / barangay staff there can open the photo.
        await tx.repo(C.files).update(f.id, { barangay: b.name, barangay_id: b.id });
      }
      await events.emit(
        tx,
        {
          type: 'incident.reported',
          entity: 'incident',
          entity_id: row.id,
          payload: { user_id: user.id, ref, barangay: b.name, type: row.type },
        },
        { actor_user_id: user.id, request_id: req.id },
      );
      return { created: true, dto: citizenIncidentDto(row) };
    });
  } catch (e) {
    // Two replays racing: the unique (user_id, client_uuid) key lets one win; return it. Any other error surfaces.
    if (!(e instanceof UniqueViolationError)) throw e;
    const again = await store.repo(C.incidents).findOne({ user_id: user.id, client_uuid: input.client_uuid });
    if (again) {
      if (again.command_managed) throw new AppError(409, 'COMMAND_ENDPOINT_REQUIRED', 'Report this from the incident report screen.');
      return { created: false, dto: citizenIncidentDto(again) };
    }
    throw e;
  }
}

export async function myIncidents(req: FastifyRequest) {
  const { user } = await requireCapability(req, 'sakuna_incident');
  const rows = await req.server.deps.store.repo(C.incidents).all({ user_id: user.id });
  return { items: rows.sort((a, b) => b.created_at.localeCompare(a.created_at)).map(citizenIncidentDto) };
}

// ---------------------------------------------------------------- incidents (staff)
async function incidentForStaff(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const repo = tx.repo(C.incidents);
  const r = (await repo.get(id)) ?? (await repo.findOne({ ref: id }));
  if (!r) throw new AppError(404, 'NOT_FOUND', `No incident report "${id}"`);
  // Scope first (Sakuna v2 QA): an out-of-scope caller must not learn whether the report is command-managed.
  assertInScope(ctx.person, TAB, r.barangay);
  if (r.command_managed) throw new AppError(409, 'COMMAND_ENDPOINT_REQUIRED', 'Open this incident from Command & response.');
  return r;
}

export async function listIncidents(
  req: FastifyRequest,
  q: { status?: IncidentStatus | undefined; barangay?: string | undefined; type?: string | undefined; q?: string | undefined },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.incidents);
  let rows = scopeList(
    ctx.person,
    TAB,
    await req.server.deps.store
      .repo(C.incidents)
      .find({ in: { ...scopeIn<IncidentRow>(ctx.person, TAB), command_managed: [false, undefined] }, limit: 501 }),
    (r) => r.barangay,
  );
  if (rows.length > 500)
    throw new AppError(409, 'LEGACY_INCIDENT_LIST_LIMIT', 'Use the paginated dedicated command workflow for larger registries');
  const counts = { New: 0, Acknowledged: 0, Closed: 0 };
  for (const r of rows) counts[r.status]++;
  if (q.status) rows = rows.filter((r) => r.status === q.status);
  if (q.barangay) rows = rows.filter((r) => r.barangay.toLowerCase() === q.barangay!.toLowerCase());
  if (q.type) {
    const k = typeKey(q.type);
    rows = rows.filter((r) => r.type_key === k);
  }
  if (q.q) {
    const typed = q.q,
      n = foldText(typed);
    // As in the register: the report as typed, the person who sent it by any of their names, in any order.
    rows = rows.filter(
      (r) => [r.ref, r.title, r.description, r.sitio ?? ''].some((v) => foldText(v).includes(n)) || hasWords(r.reporter_name, typed),
    );
  }
  return { items: rows.sort((a, b) => b.created_at.localeCompare(a.created_at)).map(staffIncidentDto), counts };
}

export async function getIncident(req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.incidents);
  return staffIncidentDto(await incidentForStaff(req.server.deps.store, ctx, id));
}

export async function transitionIncident(
  req: FastifyRequest,
  id: string,
  body: { to: IncidentStatus; remarks?: string | undefined; version?: number | undefined },
) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.incidents);
  assertCan(ctx.person, TAB, SUB.incidents, 'Respond');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await incidentForStaff(tx, ctx, id);
    if (body.version !== undefined && body.version !== r.version)
      throw new AppError(409, 'VERSION_CONFLICT', 'Someone else updated this report; reload it');
    if (!NEXT[r.status].includes(body.to))
      throw new AppError(409, 'INVALID_TRANSITION', `A ${r.status} report cannot move to ${body.to}`, {
        from: r.status,
        to: body.to,
        allowed: NEXT[r.status],
      });
    const remarks = body.remarks?.trim() || null;
    if (body.to === 'Closed' && (!remarks || remarks.length < 5))
      throw new AppError(400, 'REMARKS_REQUIRED', 'Say how the report was resolved (at least 5 characters)', { field: 'remarks' });
    const at = clock.now().toISOString();
    const updated = await tx
      .repo(C.incidents)
      .update(r.id, { status: body.to, history: [...r.history, { status: body.to, by: ctx.actor.name, at, remarks }] }, r.version);
    await appendAudit(tx, req, {
      action: 'incident.transition',
      entity: 'incident',
      entity_id: r.id,
      before: { status: r.status },
      after: { status: updated.status, remarks },
    });
    await events.emit(
      tx,
      {
        type: 'incident.status_changed',
        entity: 'incident',
        entity_id: r.id,
        payload: { user_id: r.user_id, ref: r.ref, status: updated.status, status_label: RESIDENT_LABEL[updated.status], remarks },
      },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffIncidentDto(updated);
  });
}

// ---------------------------------------------------------------- hotlines
const hotlineDto = (h: HotlineRow) => ({
  id: h.id,
  name: h.name,
  office: h.office,
  number: h.number,
  kind: h.kind,
  source: h.source,
  shown: h.shown,
  sort: h.sort,
  updated_at: h.updated_at,
  version: h.version,
});
const publicHotline = (h: HotlineRow) => ({ id: h.id, name: h.name, office: h.office, number: h.number!, kind: h.kind, source: h.source });

export async function publicHotlines(store: DataStore) {
  const rows = (await legacyPublicRows(store)).sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  return { items: rows.map(publicHotline), notice: 'Life in danger? Call 911. Municipal numbers are as published by the LGU.' };
}

interface HotlineInput {
  name?: string | undefined;
  office?: string | undefined;
  number?: string | null | undefined;
  kind?: 'emergency' | 'municipal' | undefined;
  source?: string | undefined;
  shown?: boolean | undefined;
  sort?: number | undefined;
}
function checkHotline(h: Pick<HotlineRow, 'number' | 'shown' | 'source'>) {
  if (h.shown && !h.number) throw new AppError(400, 'VALIDATION_FAILED', 'A hotline without a number cannot be shown', { field: 'shown' });
  if (h.source.trim().length < 5)
    throw new AppError(400, 'SOURCE_REQUIRED', 'Hotlines are LGU-sourced only: say where the number is published (at least 5 characters)', {
      field: 'source',
    });
}

async function staffFor(req: FastifyRequest, sub: string, action: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, sub);
  if (action !== 'View') assertCan(ctx.person, TAB, sub, action);
  return ctx;
}

type Page = { limit?: number | undefined; cursor?: string | undefined };

export async function staffHotlines(req: FastifyRequest, q: Page = {}) {
  await staffFor(req, SUB.hotlines, 'View');
  const rows = await req.server.deps.store.repo(C.hotlines).find({ in: { managed_directory: [undefined, false] }, limit: 501 });
  assertWithin(rows.length, 500, 'directory contacts', { message: 'Narrow the legacy directory' });
  rows.sort((a, b) => a.sort - b.sort);
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  return { items: page.items.map(hotlineDto), next_cursor: page.next_cursor };
}

/** v1.1.3: one hotline (same access as the list). */
export async function staffHotline(req: FastifyRequest, id: string) {
  await staffFor(req, SUB.hotlines, 'View');
  const h = await req.server.deps.store.repo(C.hotlines).get(id);
  if (!h) throw new AppError(404, 'NOT_FOUND', `No hotline "${id}"`);
  assertLegacyRow(h);
  return hotlineDto(h);
}

export async function createHotline(req: FastifyRequest, input: Required<Pick<HotlineInput, 'name' | 'office' | 'source'>> & HotlineInput) {
  await staffFor(req, SUB.hotlines, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const row: NewRow<HotlineRow> = {
      name: input.name.trim(),
      office: input.office.trim(),
      number: input.number ?? null,
      kind: input.kind ?? 'municipal',
      source: input.source.trim(),
      shown: input.shown ?? false,
      sort: input.sort ?? 100,
    };
    checkHotline(row);
    await assertLegacyChannel(tx, row.number);
    const saved = await tx.repo(C.hotlines).insert(row);
    await appendAudit(tx, req, {
      action: 'hotline.create',
      entity: 'hotline',
      entity_id: saved.id,
      before: null,
      after: hotlineDto(saved),
    });
    return hotlineDto(saved);
  });
}

export async function updateHotline(req: FastifyRequest, id: string, input: HotlineInput & { expected_version?: number | undefined }) {
  await staffFor(req, SUB.hotlines, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const h = await tx.repo(C.hotlines).get(id);
    if (!h) throw new AppError(404, 'NOT_FOUND', `No hotline "${id}"`);
    assertLegacyRow(h);
    const { expected_version, ...fields } = input;
    assertVersion('hotline', h, expected_version);
    const patch = definedOnly(fields) as Partial<HotlineRow>;
    checkHotline({ ...h, ...patch });
    await assertLegacyChannel(tx, patch.number ?? h.number);
    const { saved } = await saveChange(tx, req, tx.repo(C.hotlines), h, patch, {
      audit: (saved) => ({ action: 'hotline.update', entity: 'hotline', entity_id: h.id, before: hotlineDto(h), after: hotlineDto(saved) }),
    });
    return hotlineDto(saved);
  });
}

export async function deleteHotline(req: FastifyRequest, id: string, expectedVersion?: number) {
  await staffFor(req, SUB.hotlines, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const h = await tx.repo(C.hotlines).get(id);
    if (!h) throw new AppError(404, 'NOT_FOUND', `No hotline "${id}"`);
    assertLegacyRow(h);
    assertVersion('hotline', h, expectedVersion);
    if (h.kind === 'emergency' && h.number === '911') throw new AppError(409, 'PROTECTED', 'The national 911 line cannot be removed');
    await tx.repo(C.hotlines).delete(h.id);
    await appendAudit(tx, req, { action: 'hotline.delete', entity: 'hotline', entity_id: h.id, before: hotlineDto(h), after: null });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- evacuation centres
const centreDto = (e: EvacuationCentreRow) => ({
  id: e.id,
  name: e.name,
  barangay: e.barangay,
  total_capacity: e.total_capacity,
  current_occupancy: e.current_occupancy,
  available: Math.max(0, e.total_capacity - e.current_occupancy),
  services: e.services,
  amenities: e.amenities,
  contact_number: e.contact_number,
  status: e.status,
  lat: e.lat,
  lng: e.lng,
  is_sample: e.is_sample,
  updated_at: e.updated_at,
  version: e.version,
});

export async function publicCentres(store: DataStore, q: { barangay?: string | undefined }) {
  let rows = (await store.repo(C.evacuationCentres).all()).filter((r) => !r.managed_profile);
  if (q.barangay) rows = rows.filter((r) => r.barangay.toLowerCase() === q.barangay!.toLowerCase());
  return { items: rows.sort((a, b) => a.name.localeCompare(b.name)).map(centreDto) };
}

export async function staffCentres(req: FastifyRequest, q: Page = {}) {
  const ctx = await staffFor(req, SUB.centres, 'View');
  const rows = scopeList(
    ctx.person,
    TAB,
    (await req.server.deps.store.repo(C.evacuationCentres).all()).filter((r) => !r.managed_profile),
    (r) => r.barangay,
  ).sort((a, b) => a.name.localeCompare(b.name));
  const page = optionalPageAfterId(rows, q.cursor, q.limit);
  return { items: page.items.map(centreDto), next_cursor: page.next_cursor };
}

/** v1.1.3: one centre (the centre's barangay must be in scope). */
export async function staffCentre(req: FastifyRequest, id: string) {
  const ctx = await staffFor(req, SUB.centres, 'View');
  const e = await req.server.deps.store.repo(C.evacuationCentres).get(id);
  if (!e) throw new AppError(404, 'NOT_FOUND', `No evacuation center "${id}"`);
  if (e.managed_profile) throw new AppError(409, 'CENTRE_MANAGED', 'Use scoped managed center profiles');
  assertInScope(ctx.person, TAB, e.barangay);
  return centreDto(e);
}

interface CentreInput {
  name?: string | undefined;
  barangay?: string | undefined;
  total_capacity?: number | undefined;
  current_occupancy?: number | undefined;
  services?: string[] | undefined;
  amenities?: string[] | undefined;
  contact_number?: string | null | undefined;
  status?: EvacuationCentreRow['status'] | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
}
function checkCentre(e: Pick<EvacuationCentreRow, 'total_capacity' | 'current_occupancy'>) {
  if (e.current_occupancy > e.total_capacity)
    throw new AppError(400, 'VALIDATION_FAILED', 'Occupancy cannot exceed capacity', { field: 'current_occupancy' });
}

export async function createCentre(req: FastifyRequest, input: CentreInput & { name: string; barangay: string; total_capacity: number }) {
  const ctx = await staffFor(req, SUB.centres, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const b = await resolveBarangayRef(tx, { barangay: input.barangay });
    assertInScope(ctx.person, TAB, b.name);
    const row: NewRow<EvacuationCentreRow> = {
      name: input.name.trim(),
      barangay: b.name,
      total_capacity: input.total_capacity,
      current_occupancy: input.current_occupancy ?? 0,
      services: input.services ?? [],
      amenities: input.amenities ?? [],
      contact_number: input.contact_number ?? null,
      status: input.status ?? 'Standby',
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      is_sample: false,
    };
    checkCentre(row);
    await assertLegacyCentreIdentity(tx, row.name, row.barangay);
    if (await tx.repo(C.evacuationCentres).findOne({ name: row.name }))
      throw new AppError(409, 'DUPLICATE', `An evacuation center named "${row.name}" exists`);
    const saved = await tx.repo(C.evacuationCentres).insert(row);
    await appendAudit(tx, req, {
      action: 'evacuation_centre.create',
      entity: 'evacuation_centre',
      entity_id: saved.id,
      before: null,
      after: centreDto(saved),
    });
    return centreDto(saved);
  });
}

/**
 * Edits a centre. Occupancy and status alone are field updates during an emergency (Respond); anything else is a
 * listing change (Publish). Editing a sample row makes it LGU data (`is_sample` false).
 */
export async function updateCentre(req: FastifyRequest, id: string, body: CentreInput & { expected_version?: number | undefined }) {
  const { expected_version, ...input } = body;
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, SUB.centres);
  const fieldOnly = Object.entries(input).every(([k, v]) => v === undefined || k === 'current_occupancy' || k === 'status');
  const action = fieldOnly && can(ctx.person, TAB, SUB.centres, 'Respond') ? 'Respond' : 'Publish';
  assertCan(ctx.person, TAB, SUB.centres, action);
  return req.server.deps.store.run(async (tx) => {
    const e = await tx.repo(C.evacuationCentres).get(id);
    if (!e) throw new AppError(404, 'NOT_FOUND', `No evacuation center "${id}"`);
    if (e.managed_profile) throw new AppError(409, 'CENTRE_MANAGED', 'Use managed center command protocol');
    assertInScope(ctx.person, TAB, e.barangay);
    assertVersion('evacuation_centre', e, expected_version);
    const patch = definedOnly(input) as Partial<EvacuationCentreRow>;
    if (input.barangay) {
      const b = await resolveBarangayRef(tx, { barangay: input.barangay });
      assertInScope(ctx.person, TAB, b.name);
      patch.barangay = b.name;
    }
    if (patch.name && patch.name !== e.name && (await tx.repo(C.evacuationCentres).findOne({ name: patch.name })))
      throw new AppError(409, 'DUPLICATE', `An evacuation center named "${patch.name}" exists`);
    checkCentre({ ...e, ...patch });
    await assertLegacyCentreIdentity(tx, patch.name ?? e.name, patch.barangay ?? e.barangay, e.id);
    const { saved } = await saveChange(tx, req, tx.repo(C.evacuationCentres), e, patch, {
      meta: action === 'Publish' && e.is_sample ? { is_sample: false } : undefined,
      audit: (saved) => ({
        action: 'evacuation_centre.update',
        entity: 'evacuation_centre',
        entity_id: e.id,
        before: centreDto(e),
        after: centreDto(saved),
      }),
    });
    return centreDto(saved);
  });
}

export async function deleteCentre(req: FastifyRequest, id: string, expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.centres, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const e = await tx.repo(C.evacuationCentres).get(id);
    if (!e) throw new AppError(404, 'NOT_FOUND', `No evacuation center "${id}"`);
    if (e.managed_profile) throw new AppError(409, 'CENTRE_MANAGED', 'Managed center history cannot be deleted through legacy routes');
    assertInScope(ctx.person, TAB, e.barangay);
    assertVersion('evacuation_centre', e, expectedVersion);
    if (e.current_occupancy > 0) throw new AppError(409, 'CENTRE_OCCUPIED', 'Set occupancy to 0 before removing a center');
    await tx.repo(C.evacuationCentres).delete(e.id);
    await appendAudit(tx, req, {
      action: 'evacuation_centre.delete',
      entity: 'evacuation_centre',
      entity_id: e.id,
      before: centreDto(e),
      after: null,
    });
    return { deleted: true as const };
  });
}

// ---------------------------------------------------------------- advisories
const advisoryDto = (a: AdvisoryRow) => ({
  id: a.id,
  title: a.title,
  body: a.body,
  level: a.level,
  audience_barangays: a.audience_barangays,
  audience: a.audience_barangays.length ? a.audience_barangays.join(', ') : 'All barangays',
  status: a.status,
  published_at: a.published_at,
  expires_at: a.expires_at,
  created_at: a.created_at,
  updated_at: a.updated_at,
});
const staffAdvisoryDto = (a: AdvisoryRow) => ({
  ...advisoryDto(a),
  created_by: a.created_by,
  published_by: a.published_by,
  notified: a.notified,
  version: a.version,
});

export async function publicAdvisories(store: DataStore, now: Date, q: { barangay?: string | undefined }) {
  const iso = now.toISOString();
  let rows = (await store.repo(C.advisories).all({ status: 'Published' })).filter(
    (a) => !a.alert_managed && (!a.expires_at || a.expires_at > iso),
  );
  if (q.barangay) {
    const b = await resolveBarangayRef(store, { barangay: q.barangay });
    rows = rows.filter((a) => a.audience_barangays.length === 0 || a.audience_barangays.includes(b.name));
  }
  return { items: rows.sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '')).map(advisoryDto) };
}

/** A barangay-scoped author may only address their barangays (and not the whole municipality). */
async function audienceFor(tx: RepositoryFactory, ctx: StaffContext, names: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const n of names) out.push((await resolveBarangayRef(tx, { barangay: n }, 'audience_barangays')).name);
  const uniq = [...new Set(out)];
  assertAudienceInScope(ctx.person, TAB, uniq, 'Choose your barangays: only LGU-wide staff can address every barangay');
  return uniq;
}

const advisoryVisible = (ctx: StaffContext, a: AdvisoryRow) =>
  a.audience_barangays.length === 0 || a.audience_barangays.some((b) => scopeList(ctx.person, TAB, [b], (x) => x).length > 0);

export async function staffAdvisories(req: FastifyRequest, q: { status?: AdvisoryRow['status'] | undefined } & Page) {
  const ctx = await staffFor(req, SUB.advisories, 'View');
  let rows = (await req.server.deps.store.repo(C.advisories).all()).filter((a) => !a.alert_managed && advisoryVisible(ctx, a));
  if (q.status) rows = rows.filter((a) => a.status === q.status);
  const page = optionalPageAfterId(
    rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id)),
    q.cursor,
    q.limit,
  );
  return { items: page.items.map(staffAdvisoryDto), next_cursor: page.next_cursor };
}

/** v1.1.3: one advisory, visible on the same terms as the list (addressed to all, or to one of my barangays). */
export async function staffAdvisory(req: FastifyRequest, id: string) {
  const ctx = await staffFor(req, SUB.advisories, 'View');
  const a = await req.server.deps.store.repo(C.advisories).get(id);
  if (!a) throw new AppError(404, 'NOT_FOUND', `No advisory "${id}"`);
  if (a.alert_managed) throw new AppError(409, 'ALERT_ENDPOINT_REQUIRED', 'Use dedicated advisory actions and office/community scope');
  if (!advisoryVisible(ctx, a)) throw new AppError(403, 'OUT_OF_SCOPE', 'This advisory is addressed to barangays outside your scope');
  return staffAdvisoryDto(a);
}

/**
 * v1.1.4: how many residents an advisory would reach, before it is sent. Same audience rule as the publish fan-out
 * (accounts in the barangays, or the whole LGU, that are not blocked) and the same delivery rules as the notifier:
 * every resident gets the inbox notice; a push goes to those who have not turned General advisories off, except
 * `danger`, which is Emergency (always on, the locked channel) and is pushed to everyone. A Paused template holds
 * non-emergency pushes. Reads are column projections on indexed keys (accounts by barangay, preferences by their unique
 * user_id, devices by user_id): no row bodies are loaded.
 */
export async function advisoryAudienceCount(
  req: FastifyRequest,
  q: { level?: AdvisoryRow['level'] | undefined; barangays?: string | undefined },
) {
  const ctx = await staffFor(req, SUB.advisories, 'View');
  const { store } = req.server.deps;
  const names = (q.barangays ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const audience = await audienceFor(store, ctx, names);
  const level = q.level ?? 'info';
  const emergency = level === 'danger';
  const accounts = (
    await store.repo(C.residentAccounts).project(audience.length ? { in: { barangay: audience } } : {}, ['user_id', 'blocked'])
  ).filter((a): a is { user_id: string; blocked: boolean } => !a.blocked && !!a.user_id);
  const userIds = accounts.map((a) => a.user_id);
  const prefs = userIds.length
    ? await store.repo(C.notificationPreferences).project({ in: { user_id: userIds } }, ['user_id', 'channels'])
    : [];
  const muted = new Set(prefs.filter((p) => p.channels?.['general_advisories'] === false).map((p) => p.user_id));
  const tpl = await store.repo(C.notificationTemplates).findOne({ key: 'advisory.published' });
  const paused = !emergency && tpl?.status === 'Paused';
  const pushTo = paused ? [] : emergency ? userIds : userIds.filter((u) => !muted.has(u));
  // Placeholder tokens are not phones (Final-QA F-4), so they are not counted as devices.
  const devices = pushTo.length
    ? phoneDevices(await store.repo(C.devices).project({ in: { user_id: pushTo } }, ['user_id', 'push_token']))
    : [];
  return {
    level,
    emergency,
    audience_barangays: audience,
    audience: audience.length ? audience.join(', ') : 'All barangays',
    residents: userIds.length,
    inbox: userIds.length,
    push_recipients: pushTo.length,
    devices: devices.length,
    muted: emergency ? 0 : userIds.filter((u) => muted.has(u)).length,
    template_paused: tpl?.status === 'Paused',
  };
}

interface AdvisoryInput {
  title?: string | undefined;
  body?: string | undefined;
  level?: AdvisoryRow['level'] | undefined;
  audience_barangays?: string[] | undefined;
  expires_at?: string | null | undefined;
}

export async function createAdvisory(req: FastifyRequest, input: AdvisoryInput & { title: string; body: string }) {
  const ctx = await staffFor(req, SUB.advisories, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const saved = await tx.repo(C.advisories).insert({
      title: input.title.trim(),
      body: input.body.trim(),
      level: input.level ?? 'info',
      audience_barangays: await audienceFor(tx, ctx, input.audience_barangays ?? []),
      status: 'Draft',
      created_by: ctx.actor.name,
      published_at: null,
      published_by: null,
      expires_at: input.expires_at ?? null,
      notified: 0,
    });
    await appendAudit(tx, req, {
      action: 'advisory.create',
      entity: 'advisory',
      entity_id: saved.id,
      before: null,
      after: advisoryDto(saved),
    });
    return staffAdvisoryDto(saved);
  });
}

async function advisoryForStaff(tx: RepositoryFactory, ctx: StaffContext, id: string) {
  const a = await tx.repo(C.advisories).get(id);
  if (!a) throw new AppError(404, 'NOT_FOUND', `No advisory "${id}"`);
  if (a.alert_managed) throw new AppError(409, 'ALERT_ENDPOINT_REQUIRED', 'Use dedicated advisory actions and office/community scope');
  await audienceFor(tx, ctx, a.audience_barangays);
  return a;
}

export async function updateAdvisory(req: FastifyRequest, id: string, input: AdvisoryInput & { expected_version?: number | undefined }) {
  const ctx = await staffFor(req, SUB.advisories, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const a = await advisoryForStaff(tx, ctx, id);
    assertVersion('advisory', a, input.expected_version);
    if (a.status !== 'Draft') throw new AppError(409, 'NOT_DRAFT', 'Only a draft can be edited; archive it and write a new one');
    const patch: Partial<AdvisoryRow> = {};
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.body !== undefined) patch.body = input.body.trim();
    if (input.level !== undefined) patch.level = input.level;
    if (input.expires_at !== undefined) patch.expires_at = input.expires_at;
    if (input.audience_barangays !== undefined) patch.audience_barangays = await audienceFor(tx, ctx, input.audience_barangays);
    const { saved } = await saveChange(tx, req, tx.repo(C.advisories), a, patch, {
      audit: (saved) => ({
        action: 'advisory.update',
        entity: 'advisory',
        entity_id: a.id,
        before: advisoryDto(a),
        after: advisoryDto(saved),
      }),
    });
    return staffAdvisoryDto(saved);
  });
}

export async function publishAdvisory(req: FastifyRequest, id: string, expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.advisories, 'Publish');
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const a = await advisoryForStaff(tx, ctx, id);
    assertVersion('advisory', a, expectedVersion);
    if (a.status !== 'Draft') throw new AppError(409, 'NOT_DRAFT', `This advisory is already ${a.status}`);
    const at = clock.now().toISOString();
    if (a.expires_at && a.expires_at <= at)
      throw new AppError(400, 'VALIDATION_FAILED', 'The end time is in the past. Choose a later time.', { field: 'expires_at' });
    const saved = await tx
      .repo(C.advisories)
      .update(a.id, { status: 'Published', published_at: at, published_by: ctx.actor.name }, a.version);
    await appendAudit(tx, req, {
      action: 'advisory.publish',
      entity: 'advisory',
      entity_id: a.id,
      before: { status: a.status },
      after: { status: 'Published', audience: saved.audience_barangays },
    });
    // QA-04 H6 (BE-14): no resident notice. The app opens advisory notices only for S04 advisories, so this older route's
    // notice could not be opened; `notified` stays 0. To reach residents, adopt it (POST /staff/alert-legacy-advisories/{id}/adopt).
    return staffAdvisoryDto(saved);
  });
}

export async function archiveAdvisory(req: FastifyRequest, id: string, expectedVersion?: number) {
  const ctx = await staffFor(req, SUB.advisories, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const a = await advisoryForStaff(tx, ctx, id);
    assertVersion('advisory', a, expectedVersion);
    if (a.status === 'Archived') throw new AppError(409, 'ALREADY_ARCHIVED', 'This advisory is already archived');
    const saved = await tx.repo(C.advisories).update(a.id, { status: 'Archived' }, a.version);
    await appendAudit(tx, req, {
      action: 'advisory.archive',
      entity: 'advisory',
      entity_id: a.id,
      before: { status: a.status },
      after: { status: 'Archived' },
    });
    return staffAdvisoryDto(saved);
  });
}

// ---------------------------------------------------------------- seed
/** Portal hotlines seed: only 911 has a number until the LGU publishes theirs (milagrosmasbate.gov.ph contact page). */
const HOTLINE_SEED: NewRow<HotlineRow>[] = [
  {
    name: 'National emergency hotline',
    office: 'National',
    number: '911',
    kind: 'emergency',
    source: 'National Emergency Hotline (EO 56, s. 2018)',
    shown: true,
    sort: 0,
  },
  {
    name: 'MDRRMO Milagros',
    office: 'Municipal Disaster Risk Reduction Management Office',
    number: null,
    kind: 'municipal',
    source: 'As published by the LGU (milagrosmasbate.gov.ph contact page)',
    shown: false,
    sort: 10,
  },
  {
    name: 'LGU main line',
    office: 'Office of the Mayor',
    number: null,
    kind: 'municipal',
    source: 'As published by the LGU (milagrosmasbate.gov.ph contact page)',
    shown: false,
    sort: 20,
  },
];
/** Mobile mock_catalog.dart centres: samples until MDRRMO lists the real ones. */
const CENTRE_SEED: NewRow<EvacuationCentreRow>[] = [
  {
    name: 'Poblacion East Covered Court',
    barangay: 'Poblacion East',
    total_capacity: 300,
    current_occupancy: 0,
    services: ['Shelter', 'Relief goods'],
    amenities: ['Toilets', 'Water'],
    contact_number: null,
    status: 'Standby',
    lat: null,
    lng: null,
    is_sample: true,
  },
  {
    name: 'Tawad Elementary School',
    barangay: 'Tawad',
    total_capacity: 180,
    current_occupancy: 0,
    services: ['Shelter'],
    amenities: ['Toilets', 'Classrooms'],
    contact_number: null,
    status: 'Standby',
    lat: null,
    lng: null,
    is_sample: true,
  },
  {
    name: 'Barangay San Antonio Hall',
    barangay: 'San Antonio',
    total_capacity: 120,
    current_occupancy: 0,
    services: ['Shelter', 'First aid'],
    amenities: ['Toilets'],
    contact_number: null,
    status: 'Standby',
    lat: null,
    lng: null,
    is_sample: true,
  },
];

/** Seeds hotlines and sample centres once (only into empty collections, so staff edits survive restarts). */
export async function seedSakuna(store: DataStore) {
  return store.run(async (tx) => {
    let hotlines = 0;
    let centres = 0;
    if ((await tx.repo(C.hotlines).all()).length === 0)
      for (const h of HOTLINE_SEED) {
        await tx.repo(C.hotlines).insert(structuredClone(h));
        hotlines++;
      }
    if ((await tx.repo(C.evacuationCentres).all()).length === 0) {
      const names = new Set((await tx.repo(C.barangays).all()).map((b) => b.name));
      for (const e of CENTRE_SEED)
        if (names.has(e.barangay)) {
          await tx.repo(C.evacuationCentres).insert(structuredClone(e));
          centres++;
        }
    }
    return { hotlines, centres };
  });
}
