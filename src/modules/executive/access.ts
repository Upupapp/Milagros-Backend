import type { FastifyRequest } from 'fastify';
import { C, type DisasterReportRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertInScope, assertSub, requireStaff } from '../access/service.ts';
import { permissions as damagePermissions } from '../damage/access.ts';
import { hash } from '../damage/service.ts';
import { Report } from './schemas.ts';
import { currentSourceAccess } from './current.ts';

export const item = 'Reports & executive';
export const guard = { tab: 'sakuna', sub: item, item, action: 'View' };
export async function access(req: FastifyRequest, tx: RepositoryFactory, action = 'View') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'sakuna', item);
  assertCan(ctx.person, 'sakuna', item, 'View');
  assertCan(ctx.person, 'sakuna', item, action);
  const acl = await tx.repo(C.reportAccess).findOne({ person_id: ctx.person.id });
  return { ...ctx, office_ids: ctx.person.superAdmin ? null : (acl?.office_ids ?? []) };
}
export async function scope(req: FastifyRequest, tx: RepositoryFactory, officeIds: string[], barangayIds: string[], action = 'View') {
  const ctx = await access(req, tx, action);
  for (const id of officeIds) {
    await tx.repo(C.offices).require(id);
    if (ctx.office_ids && !ctx.office_ids.includes(id))
      throw new AppError(403, 'REPORT_OFFICE_OUT_OF_SCOPE', 'Report office assignment is required');
  }
  for (const id of barangayIds) {
    const b = await tx.repo(C.barangays).require(id);
    assertInScope(ctx.person, 'sakuna', b.name);
  }
  return ctx;
}
export const scopeKey = (office_ids: string[], barangay_ids: string[]) =>
  hash({ office_ids: [...office_ids].sort(), barangay_ids: [...barangay_ids].sort() });
export async function sourceAccess(req: FastifyRequest, tx: RepositoryFactory, officeIds: string[]) {
  const ctx = await damagePermissions(req, tx);
  if (ctx.offices && officeIds.some((id) => !ctx.offices!.includes(id)))
    throw new AppError(403, 'SOURCE_OFFICE_OUT_OF_SCOPE', 'Current source office assignment is required');
}
export async function reportAccess(req: FastifyRequest, tx: RepositoryFactory, id: string, action = 'View') {
  const report = await tx.repo(C.disasterReports).require(id);
  const ctx = await scope(req, tx, report.office_ids, report.barangay_ids, action);
  if (report.source_damage) await sourceAccess(req, tx, report.office_ids);
  if (report.manifest.schema_version === 'S09-2') {
    const bindings = report.current_source_bindings;
    if (
      !bindings ||
      report.manifest.current_sources.some(
        (s) => ['available', 'partial'].includes(s.status) && !bindings.some((b) => b.source === s.source),
      )
    )
      throw new AppError(
        403,
        'CURRENT_REPORT_BINDINGS_UNAVAILABLE',
        "This saved report's sources can no longer be checked, so it cannot be opened.",
      );
    for (const binding of bindings) await currentSourceAccess(req, tx, binding);
  }
  return { report, ctx };
}
export const reportDto = (r: DisasterReportRow) =>
  Report.parse({
    id: r.id,
    version: r.version,
    created_at: r.created_at,
    updated_at: r.updated_at,
    manifest: r.manifest,
    manifest_sha256: r.manifest_sha256,
  });
