import type { FastifyRequest } from 'fastify';
import { C, type ChatSender } from '../../data/collections.ts';
import { DAY_MS } from '../../lib/time.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { signedFileUrl } from '../files/service.ts';
import { fieldError } from './settings.ts';

/**
 * What request chats (BE-10) and incident report chats (owner, 23 Nov 2026) share: limits, the closing window, message
 * text rules, the photo and list-preview shapes, and how staff are named. Each chat keeps its own thread code
 * (service.ts for Dokyu and Tulong requests, incident.ts for Sakuna incident reports).
 */

/** Days a chat stays open after its request or report is closed (owner decision 2, 12 Nov 2026). */
export const CHAT_OPEN_DAYS = 30;
/** Message text limit, after trimming (contract). */
export const CHAT_BODY_MAX = 2000;
/** Messages per read (contract cap). */
export const PAGE = 500;
export const AUTO_LABEL = 'Automatic reply';
/** Staff messages of one chat within this time of the last notified one share its inbox notice (contract: "may collapse"). */
export const CHAT_NOTICE_WINDOW_MS = 2 * 60_000;

export interface ChatState {
  open: boolean;
  closes_at: string | null;
  closed_reason: 'request_closed' | null;
}

/**
 * Open until `finalAt`, then CHAT_OPEN_DAYS more, then read-only for both sides. `closed_reason` is `request_closed` for
 * a report too: one value, so clients that know request chats read an incident chat's state unchanged.
 */
export function stateFrom(finalAt: string | null, now: Date): ChatState {
  if (!finalAt) return { open: true, closes_at: null, closed_reason: null };
  const closes = new Date(Date.parse(finalAt) + CHAT_OPEN_DAYS * DAY_MS).toISOString();
  const open = now.toISOString() < closes;
  return { open, closes_at: closes, closed_reason: open ? null : 'request_closed' };
}

export interface PostInput {
  client_uuid: string;
  body?: string | undefined;
  file_id?: string | undefined;
}
export interface Sender {
  from: Exclude<ChatSender, 'auto'>;
  label: string;
  userId: string;
}

/** Validates the text: 1 to 2000 characters after trimming; may be left out only when a photo is sent. */
export function cleanBody(input: PostInput): string | null {
  const text = input.body?.trim() ?? '';
  if (!text && !input.file_id) throw fieldError('body', 'Write a message or add a photo');
  if (text.length > CHAT_BODY_MAX) throw fieldError('body', `A message can be at most ${CHAT_BODY_MAX} characters`);
  return text || null;
}

/** The first 120 characters (list preview and notice text). */
export const preview = (m: { body: string | null }) => (m.body === null ? null : m.body.slice(0, 120));

type LastMessage = { from: ChatSender; body_preview: string | null; has_photo: boolean; at: string } | null;
export const lastDto = (c: { last_message: LastMessage } | null) =>
  c?.last_message
    ? { from: c.last_message.from, body_preview: c.last_message.body_preview, has_photo: c.last_message.has_photo, at: c.last_message.at }
    : null;

/** A message's photo as both sides read it: a short-lived signed URL (GET /files/{id}/url gives a fresh one). */
export async function photoOf(req: FastifyRequest, tx: RepositoryFactory, fileId: string | null) {
  const file = fileId ? await tx.repo(C.files).get(fileId) : null;
  return file && !file.deleted_at
    ? {
        file_id: file.id,
        url: signedFileUrl(req, file.id).url,
        ...(file.width ? { width: file.width } : {}),
        ...(file.height ? { height: file.height } : {}),
      }
    : null;
}

/** A staff member's label in a chat: their role title, never a personal name (owner decision 1). */
export const staffLabel = (req: FastifyRequest) => req.staffCtx!.profile.role_title || 'LGU staff';
