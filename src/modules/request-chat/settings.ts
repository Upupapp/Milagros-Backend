import type { FastifyRequest } from 'fastify';
import { C, type ChatOfficeHoursDay, type ChatQuickReplyRow, type ChatSettingsRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { manilaMinutes } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, saveChange } from '../audit/no-change.ts';
import { assertNoFullId } from '../requests/id-check.ts';
import { assertOffice, officeAccess, officeItems } from './offices.ts';

/** At most this many quick replies per office (contract). */
export const QUICK_REPLY_CAP = 30;

/**
 * Default chat settings until someone saves the office's own. The hours are a SAMPLE (Monday to Friday, 8:00 to 17:00):
 * office hours must come from the LGU, so `sample` stays true until a person saves them. The auto-reply starts off, so
 * no resident is told sample hours as if they were the office's.
 */
const DEFAULT_DAYS: ChatOfficeHoursDay[] = [1, 2, 3, 4, 5].map((day) => ({ day, open: '08:00', close: '17:00' }));
const DEFAULT_AUTO_REPLY_MESSAGE =
  'Thank you for your message. The office is closed right now. Staff will reply when it opens: {next_open}.';

interface ChatSettingsView {
  office: string;
  auto_reply: ChatSettingsRow['auto_reply'] & { sample: boolean };
  version: number;
}

const defaults = (office: string): ChatSettingsView => ({
  office,
  auto_reply: {
    enabled: false,
    message: DEFAULT_AUTO_REPLY_MESSAGE,
    hours: { tz: 'Asia/Manila', days: DEFAULT_DAYS.map((d) => ({ ...d })) },
    sample: true,
  },
  version: 0,
});

export async function settingsFor(tx: RepositoryFactory, office: string): Promise<ChatSettingsView> {
  const row = await tx.repo(C.chatSettings).findOne({ office });
  return row ? { office, auto_reply: { ...row.auto_reply, sample: false }, version: row.version } : defaults(office);
}

const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
/** ISO weekday (1 Monday … 7 Sunday) in Manila. */
const manilaWeekday = (d: Date) => ((new Date(d.getTime() + 8 * 3600_000).getUTCDay() + 6) % 7) + 1;
const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Whether `now` falls inside the office hours (Asia/Manila; `close` is exclusive). */
export function withinHours(days: readonly ChatOfficeHoursDay[], now: Date): boolean {
  const day = manilaWeekday(now);
  const min = manilaMinutes(now);
  return days.some((d) => d.day === day && toMin(d.open) <= min && min < toMin(d.close));
}

function clock12(hhmm: string): string {
  const h = Number(hhmm.slice(0, 2));
  return `${h % 12 === 0 ? 12 : h % 12}:${hhmm.slice(3, 5)} ${h < 12 ? 'AM' : 'PM'}`;
}

/** When the office next opens, in words ("today at 1:00 PM", "tomorrow at 8:00 AM", "Monday at 8:00 AM"). */
export function nextOpening(days: readonly ChatOfficeHoursDay[], now: Date): string {
  const today = manilaWeekday(now);
  const min = manilaMinutes(now);
  for (let ahead = 0; ahead < 8; ahead++) {
    const day = ((today - 1 + ahead) % 7) + 1;
    const opens = days
      .filter((d) => d.day === day && (ahead > 0 || toMin(d.open) > min))
      .map((d) => d.open)
      .sort();
    if (!opens.length) continue;
    const when = ahead === 0 ? 'today' : ahead === 1 ? 'tomorrow' : DAY_NAMES[day]!;
    return `${when} at ${clock12(opens[0]!)}`;
  }
  return 'during office hours';
}

/** The automatic reply's text: the office's message with `{next_open}` filled in. */
export const autoReplyText = (message: string, days: readonly ChatOfficeHoursDay[], now: Date) =>
  message.replaceAll('{next_open}', nextOpening(days, now));

/** 400 VALIDATION_FAILED naming one field the way schema errors do (`details[]` of `{path, message}`), plus `field`. */
export function fieldError(field: string, message: string): AppError {
  return new AppError(400, 'VALIDATION_FAILED', message, [{ path: `/${field.replaceAll('.', '/')}`, message, field }]);
}

function checkDays(days: readonly ChatOfficeHoursDay[]): ChatOfficeHoursDay[] {
  const seen = new Set<string>();
  for (const [i, d] of days.entries()) {
    if (toMin(d.open) >= toMin(d.close)) throw fieldError(`auto_reply.hours.days.${i}.close`, 'Closing time must be after opening time');
    const key = `${d.day} ${d.open}`;
    if (seen.has(key)) throw fieldError(`auto_reply.hours.days.${i}`, 'That day and opening time are listed twice');
    seen.add(key);
  }
  return [...days].map((d) => ({ day: d.day, open: d.open, close: d.close })).sort((a, b) => a.day - b.day || a.open.localeCompare(b.open));
}

/** The office the person asked for, or the only one they can see (400 when that is not one office). */
async function officeOf(tx: RepositoryFactory, req: FastifyRequest, office: string | undefined, need: 'view' | 'edit'): Promise<string> {
  const { person } = await requireStaff(req);
  if (office) {
    await assertOffice(tx, person, office, need);
    return office;
  }
  const offices = await officeItems(tx);
  const mine = [...offices.keys()].filter((o) => officeAccess(person, offices, o)[need]);
  if (mine.length !== 1) throw fieldError('office', 'Choose the office');
  return mine[0]!;
}

export async function getChatSettings(req: FastifyRequest, office: string | undefined) {
  const { store } = req.server.deps;
  return settingsFor(store, await officeOf(store, req, office, 'view'));
}

interface SettingsInput {
  office: string;
  auto_reply: { enabled: boolean; message: string; hours: { tz: 'Asia/Manila'; days: ChatOfficeHoursDay[] }; sample?: boolean | undefined };
  expected_version: number;
}

/** Saves an office's settings (version-checked; the first save is version 0). A save changing nothing is a no-op. */
export async function putChatSettings(req: FastifyRequest, body: SettingsInput) {
  const ctx = await requireStaff(req);
  return req.server.deps.store.run(async (tx) => {
    await assertOffice(tx, ctx.person, body.office, 'edit');
    const message = body.auto_reply.message.trim();
    if (!message) throw fieldError('auto_reply.message', 'Write the automatic reply');
    assertNoFullId('auto_reply.message', message);
    const auto_reply: ChatSettingsRow['auto_reply'] = {
      enabled: body.auto_reply.enabled,
      message,
      hours: { tz: 'Asia/Manila', days: checkDays(body.auto_reply.hours.days) },
    };
    const repo = tx.repo(C.chatSettings);
    const row = await repo.findOne({ office: body.office });
    if (!row) {
      assertVersion('chat_settings', { id: body.office, version: 0 }, body.expected_version);
      const saved = await repo.insert({ office: body.office, auto_reply, updated_by_user_id: ctx.user.id });
      await appendAudit(tx, req, {
        action: 'chat.settings',
        entity: 'chat_settings',
        entity_id: saved.id,
        before: { sample: true },
        after: { office: saved.office, auto_reply },
      });
      return settingsFor(tx, body.office);
    }
    await saveChange(
      tx,
      req,
      repo,
      row,
      { auto_reply },
      {
        expectedVersion: body.expected_version,
        meta: { updated_by_user_id: ctx.user.id },
        audit: (saved) => ({
          action: 'chat.settings',
          entity: 'chat_settings',
          entity_id: saved.id,
          before: { auto_reply: row.auto_reply },
          after: { office: saved.office, auto_reply: saved.auto_reply },
        }),
      },
    );
    return settingsFor(tx, body.office);
  });
}

// ---------------------------------------------------------------- quick replies
const quickDto = (r: ChatQuickReplyRow) => ({ id: r.id, office: r.office, title: r.title, body: r.body, version: r.version });

function cleanQuick(title: string | undefined, body: string | undefined) {
  const t = title?.trim();
  const b = body?.trim();
  if (title !== undefined && !t) throw fieldError('title', 'Give the quick reply a title');
  if (body !== undefined && !b) throw fieldError('body', 'Write the quick reply');
  assertNoFullId('title', t);
  assertNoFullId('body', b);
  return { ...(t !== undefined ? { title: t } : {}), ...(b !== undefined ? { body: b } : {}) };
}

export async function listQuickReplies(req: FastifyRequest, office: string | undefined) {
  const { person } = await requireStaff(req);
  const { store } = req.server.deps;
  const offices = await officeItems(store);
  if (office) await assertOffice(store, person, office, 'view');
  const visible = [...offices.keys()].filter((o) => officeAccess(person, offices, o).view).sort();
  const wanted = office ? [office] : visible;
  const rows = wanted.length ? await store.repo(C.chatQuickReplies).find({ in: { office: wanted } }) : [];
  rows.sort((a, b) => a.office.localeCompare(b.office) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return { items: rows.map(quickDto), offices: wanted.map((o) => ({ office: o, can_edit: officeAccess(person, offices, o).edit })) };
}

export async function createQuickReply(req: FastifyRequest, body: { office: string; title: string; body: string }) {
  const ctx = await requireStaff(req);
  return req.server.deps.store.run(async (tx) => {
    await assertOffice(tx, ctx.person, body.office, 'edit');
    const clean = cleanQuick(body.title, body.body) as { title: string; body: string };
    const repo = tx.repo(C.chatQuickReplies);
    if ((await repo.count({ office: body.office })) >= QUICK_REPLY_CAP) {
      throw new AppError(409, 'QUICK_REPLY_LIMIT', `An office can keep at most ${QUICK_REPLY_CAP} quick replies. Delete one first.`, {
        office: body.office,
        max: QUICK_REPLY_CAP,
      });
    }
    const row = await repo.insert({ office: body.office, ...clean, created_by_user_id: ctx.user.id, updated_by_user_id: ctx.user.id });
    await appendAudit(tx, req, {
      action: 'chat.quick_reply.create',
      entity: 'chat_quick_reply',
      entity_id: row.id,
      before: null,
      after: quickDto(row),
    });
    return quickDto(row);
  });
}

async function quickFor(tx: RepositoryFactory, req: FastifyRequest, id: string) {
  const ctx = await requireStaff(req);
  const row = await tx.repo(C.chatQuickReplies).get(id);
  if (!row) throw new AppError(404, 'NOT_FOUND', 'That quick reply no longer exists');
  await assertOffice(tx, ctx.person, row.office, 'edit');
  return { ctx, row };
}

export async function updateQuickReply(
  req: FastifyRequest,
  id: string,
  body: { title?: string | undefined; body?: string | undefined; expected_version: number },
) {
  return req.server.deps.store.run(async (tx) => {
    const { ctx, row } = await quickFor(tx, req, id);
    const repo = tx.repo(C.chatQuickReplies);
    const { saved } = await saveChange(tx, req, repo, row, cleanQuick(body.title, body.body), {
      expectedVersion: body.expected_version,
      meta: { updated_by_user_id: ctx.user.id },
      audit: (s) => ({
        action: 'chat.quick_reply.update',
        entity: 'chat_quick_reply',
        entity_id: s.id,
        before: quickDto(row),
        after: quickDto(s),
      }),
    });
    return quickDto(saved);
  });
}

export async function deleteQuickReply(req: FastifyRequest, id: string, expectedVersion: number) {
  return req.server.deps.store.run(async (tx) => {
    const { row } = await quickFor(tx, req, id);
    await tx.repo(C.chatQuickReplies).delete(row.id, expectedVersion);
    await appendAudit(tx, req, {
      action: 'chat.quick_reply.delete',
      entity: 'chat_quick_reply',
      entity_id: row.id,
      before: quickDto(row),
      after: null,
    });
  });
}
