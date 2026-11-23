import { createHash } from 'node:crypto';
import { C, type BarangayRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/** Fixed namespace for barangay ids (UUID v5), so every seed of every environment gives each barangay the same id. */
const NAMESPACE = 'a7c5e1f2-3b4d-5e6f-8a9b-0c1d2e3f4a5b';

export function uuidV5(name: string, namespace = NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const h = createHash('sha1')
    .update(Buffer.concat([ns, Buffer.from(name, 'utf8')]))
    .digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Stable barangay id: same in every seed, every environment (and a Postgres import later). */
export const barangayId = (code: string) => uuidV5(`barangay:${code}`);

interface BarangayInput {
  /** Name, code or alternate name (e.g. "Taisan"). */
  barangay?: string | undefined;
  /** Stable id from GET /barangays. */
  barangay_id?: string | undefined;
}

/**
 * Accepts either the canonical name (alias: code / alt name) or the stable `barangay_id`. If both are sent they must
 * name the same barangay. Returns the barangay row or throws 400.
 */
export async function resolveBarangayRef(tx: RepositoryFactory, input: BarangayInput, field = 'barangay'): Promise<BarangayRow> {
  const all = await tx.repo(C.barangays).all();
  let byId: BarangayRow | undefined;
  let byName: BarangayRow | undefined;
  if (input.barangay_id !== undefined) {
    byId = all.find((b) => b.id === input.barangay_id);
    if (!byId) throw new AppError(400, 'VALIDATION_FAILED', `Unknown barangay. Choose one from the list.`, { field: `${field}_id` });
  }
  if (input.barangay !== undefined) {
    const needle = input.barangay.trim().toLowerCase();
    byName = all.find((b) => b.name.toLowerCase() === needle || b.code === needle || b.alt_name?.toLowerCase() === needle);
    if (!byName)
      throw new AppError(400, 'VALIDATION_FAILED', `Unknown barangay "${input.barangay}"; use one of the 27 (GET /api/v1/barangays)`, {
        field,
      });
  }
  if (byId && byName && byId.id !== byName.id) {
    throw new AppError(400, 'VALIDATION_FAILED', `${field} and ${field}_id name different barangays`, { field });
  }
  const hit = byId ?? byName;
  if (!hit) throw new AppError(400, 'VALIDATION_FAILED', `${field} or ${field}_id is required`, { field });
  return hit;
}

/** For list filters: either alias → canonical name, or undefined when no filter was given. */
export async function barangayFilter(tx: RepositoryFactory, input: BarangayInput): Promise<string | undefined> {
  if (input.barangay === undefined && input.barangay_id === undefined) return undefined;
  return (await resolveBarangayRef(tx, input)).name;
}
