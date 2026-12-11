/**
 * The WHERE clause of the Postgres store's portable reads (find, project, countBy, count, list), apart from the store so
 * its SQL can be checked without a database (test/unit/pg-where.test.ts).
 */
import type { FindQuery, Row } from '../../../ports/repository.ts';
import { lit, SYSTEM, uniqueKeyExpr, type SpecShape } from './ddl.ts';

/**
 * The fields whose equality buildWhere writes over their unique key's index expression: every field of a unique key,
 * except one that leads a plain index (`indexes`), whose `data->'f'` index the plain form already uses (for example
 * `staff_profiles.person_id`, migration 0017).
 */
export function keyLookupFields(spec: Pick<SpecShape, 'unique' | 'indexes'>): ReadonlySet<string> {
  const plain = new Set((spec.indexes ?? []).map((fields) => fields[0]));
  return new Set((spec.unique ?? []).flat().filter((f) => !SYSTEM.has(f) && !plain.has(f)));
}

/**
 * WHERE for the portable query shape. Equality compares jsonb (strings, numbers, booleans, arrays and objects; a
 * missing field never equals null, as in the other adapters). IN with an empty list matches nothing. Range is a
 * half-open byte-order comparison on a string field.
 *
 * Postgres text and jsonb cannot hold U+0000, so no stored value contains it: an equality or IN value containing it
 * matches nothing (rather than failing), and a range bound is cut at its first U+0000, which is exact for the
 * strings that can be stored (an `lt` of `at` plus U+0000 means "<= at"; a `gte` of `at` plus U+0000 means "> at").
 *
 * Index use (11 Dec 2026, production readiness): a unique key's index is on `NULLIF(data->'f', 'null'::jsonb)` (ddl.ts
 * `uniqueKeyExpr`), which a plain `data->'f' = $1` cannot use, so every lookup by a unique key was a sequential scan.
 * For a field in `keyed` (keyLookupFields), an equality or IN with non-null values is written over that same
 * expression. The result is the same: for a non-null value NULLIF changes nothing that could match (it only turns a
 * JSON null into SQL NULL, which equals nothing). A null value keeps the plain form, which matches an explicit JSON null.
 */
export function buildWhere<T extends Row>(
  q: Pick<FindQuery<T>, 'where' | 'in' | 'range'>,
  keyed: ReadonlySet<string> = new Set(),
): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  for (const [k, v] of Object.entries(q.where ?? {})) {
    if (v === undefined) continue;
    if (hasNul(v)) parts.push('FALSE');
    else if (SYSTEM.has(k)) parts.push(v === null ? 'FALSE' : `${k} = ${p(v)}`);
    else parts.push(`${keyed.has(k) && v !== null ? uniqueKeyExpr(k) : `data->${lit(k)}`} = ${p(JSON.stringify(v))}::jsonb`);
  }
  for (const [k, vs] of Object.entries((q.in ?? {}) as Record<string, ReadonlyArray<unknown> | undefined>)) {
    if (!vs) continue;
    if (vs.length === 0) {
      parts.push('FALSE');
      continue;
    }
    if (SYSTEM.has(k)) {
      parts.push(`${k} = ANY(${p(vs.filter((v) => v !== undefined && !hasNul(v)))})`);
      continue;
    }
    // As in the other adapters, `undefined` in the list matches a row without the field (not an explicit null),
    // e.g. `{command_managed: [false, undefined]}` for rows written before the field existed.
    const values = vs.filter((v) => v !== undefined && !hasNul(v));
    const col = keyed.has(k) && !values.includes(null) ? uniqueKeyExpr(k) : `data->${lit(k)}`;
    const terms = values.length ? [`${col} = ANY(${p(values.map((v) => JSON.stringify(v)))}::jsonb[])`] : [];
    if (vs.includes(undefined)) terms.push(`NOT (data ? ${lit(k)})`);
    parts.push(terms.length === 0 ? 'FALSE' : terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`);
  }
  if (q.range) {
    const f = q.range.field;
    const col = SYSTEM.has(f) ? f : `(data->>${lit(f)}) COLLATE "C"`;
    if (!SYSTEM.has(f)) parts.push(`jsonb_typeof(data->${lit(f)}) = 'string'`);
    const bound = (v: string, open: string, closed: string) => {
      const cut = v.indexOf(NUL);
      parts.push(cut < 0 ? `${col} ${open} ${p(v)}` : `${col} ${closed} ${p(v.slice(0, cut))}`);
    };
    if (q.range.gte !== undefined) bound(q.range.gte, '>=', '>');
    if (q.range.lt !== undefined) bound(q.range.lt, '<', '<=');
  }
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}

const NUL = String.fromCharCode(0);
/**
 * Whether a filter value holds U+0000 anywhere (in a string, or in a key or string inside an array or object). Such a
 * value can never equal a stored one, so it matches nothing, as on the other adapters. (JSON.stringify escapes U+0000 as
 * `\u0000`, so the serialised text cannot be searched for the character itself.)
 */
function hasNul(v: unknown): boolean {
  if (typeof v === 'string') return v.includes(NUL);
  if (Array.isArray(v)) return v.some(hasNul);
  if (v !== null && typeof v === 'object') return Object.entries(v).some(([k, x]) => k.includes(NUL) || hasNul(x));
  return false;
}
