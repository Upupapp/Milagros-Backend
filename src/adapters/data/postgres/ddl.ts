/**
 * The SQL shape of one collection, shared by the store's on-demand table creation and the numbered migrations, so the
 * two can never disagree. A table is `(id, version, created_at, updated_at, data jsonb)`; every other field lives in
 * `data`. Index names are part of the contract: the store maps a unique violation on `<table>__u<n>` back to the
 * spec's n-th unique key, so a migration that changes a key keeps its name.
 */

export const SYSTEM: ReadonlySet<string> = new Set(['id', 'version', 'created_at', 'updated_at']);
export const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
/** The migrations' tracking table, in the same schema as the collection tables (no collection may use the name). */
export const MIGRATIONS_TABLE = 'schema_migrations';

/** Any collection spec, whatever its row type (the DDL only needs names). */
export interface SpecShape {
  readonly name: string;
  readonly unique?: ReadonlyArray<ReadonlyArray<string>>;
  readonly indexes?: ReadonlyArray<ReadonlyArray<string>>;
  readonly sorted?: ReadonlyArray<string>;
}

export interface DdlStatement {
  kind: 'table' | 'index';
  /** Table or index name (unqualified; an index always lives in its table's schema). */
  name: string;
  sql: string;
}

/**
 * The two-key advisory lock that serialises units of work on one schema (`pg_advisory_xact_lock(WRITE_LOCK, key)`):
 * every API instance and the file-store import take it, so they never interleave writes on the same schema.
 */
export const WRITE_LOCK = 7_313_001;
export const schemaLockKey = (schema: string): number => hash32(schema) | 0;

/** A SQL string literal for a field name (field names are code, but quote them anyway). */
export function lit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * The expression a unique key's index is built on, for one field: NULLIF turns a JSON null into SQL NULL, so a key with
 * a null part never collides (SQL semantics, as in the other adapters). where.ts writes an equality on such a field over
 * this same expression, so the planner can use the index; keep the two the same text.
 */
export function uniqueKeyExpr(field: string): string {
  return `NULLIF(data->${lit(field)}, 'null'::jsonb)`;
}

/** Index names: `<table>__<suffix>`, kept under Postgres's 63-byte limit. */
function idx(table: string, suffix: string): string {
  const name = `${table}__${suffix}`;
  return name.length <= 63 ? name : `${table.slice(0, 63 - suffix.length - 11)}_${hash(table)}__${suffix}`;
}

/** FNV-1a, 32 bits. */
function hash32(s: string): number {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

function hash(s: string): string {
  return hash32(s).toString(16).padStart(8, '0');
}

/**
 * CREATE statements for one collection, in order (table first). With `schema` the table name is qualified (the
 * store's on-demand path); without it the statements are for a migration file, which runs with search_path set to
 * the target schema. Every statement is one line and idempotent (IF NOT EXISTS).
 */
export function collectionDdl(spec: SpecShape, schema?: string): DdlStatement[] {
  if (!IDENT.test(spec.name)) throw new Error(`invalid collection name ${spec.name}`);
  const t = schema ? `"${schema}"."${spec.name}"` : `"${spec.name}"`;
  const out: DdlStatement[] = [
    {
      kind: 'table',
      name: spec.name,
      sql:
        `CREATE TABLE IF NOT EXISTS ${t} (id text COLLATE "C" PRIMARY KEY, version integer NOT NULL, ` +
        `created_at text COLLATE "C" NOT NULL, updated_at text COLLATE "C" NOT NULL, data jsonb NOT NULL);`,
    },
  ];
  const index = (suffix: string, unique: boolean, cols: string) => {
    const name = idx(spec.name, suffix);
    out.push({ kind: 'index', name, sql: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${name}" ON ${t} (${cols});` });
  };
  index('order', false, 'created_at, id');
  // A unique key with a null part never collides (SQL semantics, as in the other adapters): NULLIF turns a JSON null
  // into SQL NULL, and jsonb keeps 1 and "1" distinct.
  for (const [i, fields] of (spec.unique ?? []).entries()) {
    index(`u${i}`, true, fields.map((f) => `(${uniqueKeyExpr(f)})`).join(', '));
  }
  for (const [i, fields] of (spec.indexes ?? []).entries()) {
    index(`i${i}`, false, fields.map((f) => (SYSTEM.has(f) ? f : `(data->${lit(f)})`)).join(', '));
  }
  for (const [i, f] of (spec.sorted ?? []).entries()) {
    if (SYSTEM.has(f)) continue;
    index(`s${i}`, false, `((data->>${lit(f)}) COLLATE "C")`);
  }
  return out;
}
