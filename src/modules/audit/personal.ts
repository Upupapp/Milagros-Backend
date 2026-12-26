import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { C } from '../../data/collections.ts';
import { undoOnRerun } from '../../lib/unit-objects.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { appendAudit } from './audit.ts';
import {
  AUDITED_READS,
  AUDITED_WRITES,
  BOOKKEEPING_FIELDS,
  FREE_TEXT_FILTERS,
  responseAt,
  WITHHELD,
  type OwnRecord,
  type ReadRule,
  type WriteRule,
} from './policy.ts';

type Entry = Parameters<typeof appendAudit>[2];

declare module 'fastify' {
  interface FastifyRequest {
    /** Item 16: a handler names the personal record it disclosed (a signed URL for a resident's file); written on success. */
    personalRead?: Entry;
    /** What a resident's save made different, when the app sends the whole form: kept beside the names it sent. */
    residentChanged?: string[];
  }
}

/** Called by a handler whose route is not in AUDITED_READS but which disclosed personal data on this request. */
export function markPersonalRead(req: FastifyRequest, entry: Entry): void {
  const before = req.personalRead;
  req.personalRead = entry;
  undoOnRerun(() => {
    req.personalRead = before;
  });
}

/**
 * Called by a resident's own route whose body is always the whole form (26 Dec 2026): the names of what is different now, so
 * that "who changed this family's address" doesn't find every family that corrected its number of rooms.
 */
export function markResidentChanged(req: FastifyRequest, names: string[]): void {
  const before = req.residentChanged;
  req.residentChanged = names;
  undoOnRerun(() => {
    req.residentChanged = before;
  });
}

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The field names a resident sent (one level into nested objects), never values; bookkeeping keys dropped. */
function fieldNames(body: unknown): string[] {
  if (!isPlain(body)) return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(body)) {
    if (BOOKKEEPING_FIELDS.has(k) || !SAFE_KEY.test(k) || v === undefined) continue;
    const inner = isPlain(v) ? Object.keys(v).filter((i) => SAFE_KEY.test(i)) : [];
    if (inner.length) out.push(...inner.map((i) => `${k}.${i}`));
    else out.push(k);
  }
  return out.slice(0, 80);
}

/** A list's filter for the audit row: keys and enumerated values; free-text values withheld, paging cursor dropped. */
function filterOf(query: unknown): Record<string, unknown> {
  if (!isPlain(query)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(query)) {
    if (k === 'cursor' || v === undefined || !SAFE_KEY.test(k)) continue;
    out[k] = FREE_TEXT_FILTERS.has(k) ? WITHHELD : v;
  }
  return out;
}

function readEntry(route: string, rule: ReadRule, req: FastifyRequest, res: unknown): Entry {
  const params = isPlain(req.params) ? (req.params as Record<string, string>) : {};
  const others = Object.fromEntries(Object.entries(params).filter(([k]) => k !== rule.id));
  const answered = rule.at ? responseAt(res, rule.at) : undefined;
  return {
    action: rule.action,
    entity: rule.entity,
    entity_id: typeof answered === 'string' ? answered : rule.id ? (params[rule.id] ?? null) : null,
    after: { route, ...(Object.keys(others).length ? { params: others } : {}), ...(rule.list ? { filter: filterOf(req.query) } : {}) },
  };
}

function parse(payload: unknown, reply: FastifyReply): unknown {
  if (typeof payload !== 'string' || !String(reply.getHeader('content-type') ?? '').includes('json')) return undefined;
  try {
    return JSON.parse(payload);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

function writeEntry(route: string, rule: WriteRule, req: FastifyRequest, res: unknown): Entry | null {
  if (rule.when && !rule.when(res)) return null;
  const params = isPlain(req.params) ? (req.params as Record<string, string>) : {};
  const named = (path: string): string | null => {
    const v = path.startsWith(':') ? params[path.slice(1)] : responseAt(res, path);
    return typeof v === 'string' || typeof v === 'number' ? String(v) : null;
  };
  const actor = rule.actorFrom ? responseAt(res, rule.actorFrom) : undefined;
  const user = req.auth?.user,
    sent = fieldNames(req.body),
    changed = req.residentChanged ?? [];
  return {
    action: rule.action,
    entity: rule.entity,
    entity_id: rule.id ? named(rule.id) : null,
    after: {
      route,
      fields: sent,
      // Only when it says more than what was sent.
      ...(changed.length && changed.length < sent.length ? { changed } : {}),
      ...(rule.member ? { member_id: named(rule.member) } : {}),
      ...(rule.detail?.(req.body, res) ?? {}),
    },
    ...(rule.actorFrom
      ? { resident: { user_id: typeof actor === 'string' ? actor : null } }
      : user?.kind === 'citizen'
        ? { resident: { user_id: user.id } }
        : {}),
  };
}

/** The record a resident changed when neither the address nor the answer names it: theirs (26 Dec 2026). */
async function ownRecord(tx: RepositoryFactory, userId: string, own: OwnRecord): Promise<string | null> {
  const account = await tx.repo(C.residentAccounts).findOne({ user_id: userId });
  if (!account || own === 'account') return account?.id ?? null;
  if (own === 'household') return (await tx.repo(C.households).findOne({ owner_account_id: account.id }))?.id ?? null;
  if (own === 'needs') return (await tx.repo(C.vulnerability).findOne({ owner_account_id: account.id }))?.id ?? null;
  // By attempt, not by time: two attempts can carry the same instant.
  const sent = await tx.repo(C.verificationSubmissions).find({ where: { account_id: account.id } });
  return sent.reduce<(typeof sent)[number] | null>((a, b) => (a && a.attempt >= b.attempt ? a : b), null)?.id ?? null;
}

/**
 * Item 16 (RA 10173): one audit row for every successful staff read of residents' personal data (AUDITED_READS, or a
 * handler's markPersonalRead) and every successful resident write that changes their personal data or creates a
 * record about them (AUDITED_WRITES). Never content: the route, record id, filter keys and field names. One insert
 * in its own short unit of work, before the response leaves: if the row cannot be written the request fails (500)
 * rather than disclose unaudited. A handler that already wrote a row on this request (auditCount) gets no second one.
 */
export function registerPersonalDataAudit(app: FastifyInstance, prefix: string): void {
  app.addHook('onSend', async (req, reply, payload) => {
    if (reply.statusCode >= 300 || (req.auditCount ?? 0) > 0) return payload;
    const url = req.routeOptions.url;
    const route = url?.startsWith(prefix) ? `${req.method} ${url.slice(prefix.length)}` : null;
    let entry: Entry | null = req.personalRead ?? null;
    let own: OwnRecord | undefined;
    if (!entry && route) {
      const read = req.method === 'GET' ? AUDITED_READS[route] : undefined;
      // A save that changed nothing leaves no line, as for staff (no-change.ts).
      const write = req.method !== 'GET' && !req.auditNoChange ? AUDITED_WRITES[route] : undefined;
      if (read?.unless?.(isPlain(req.query) ? req.query : {})) return payload;
      if (read) entry = readEntry(route, read, req, read.at ? parse(payload, reply) : undefined);
      else if (write) {
        const inAnswer = [write.id, write.member].some((path) => path && !path.startsWith(':'));
        const needsResponse = inAnswer || !!write.when || !!write.actorFrom || !!write.detail;
        entry = writeEntry(route, write, req, needsResponse ? parse(payload, reply) : undefined);
        own = write.own;
      }
    }
    if (!entry) return payload;
    const e = entry,
      user = req.auth?.user;
    await app.deps.store.run(async (tx) => appendAudit(tx, req, own && user ? { ...e, entity_id: await ownRecord(tx, user.id, own) } : e));
    return payload;
  });
}
