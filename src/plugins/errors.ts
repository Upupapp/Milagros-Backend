import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, type ErrorBody } from '../lib/errors.ts';
import { plainMessage } from '../lib/plain-copy.ts';
import { conflictDetails } from '../lib/version-conflict.ts';
import { InvalidCursorError, InvalidValueError, NotFoundError, UniqueViolationError, VersionConflictError } from '../ports/repository.ts';
import { FileScanUnavailableError } from '../ports/file-scan.ts';
import { StorageUnavailableError } from '../ports/storage.ts';

/** Data-layer errors → HTTP. Services may also catch and rethrow as AppError with a domain code. */
function fromDataError(err: Error, req: FastifyRequest): AppError | null {
  if (err instanceof NotFoundError) return new AppError(404, 'NOT_FOUND', err.message);
  if (err instanceof VersionConflictError)
    return new AppError(409, 'VERSION_CONFLICT', 'The record changed; reload and retry', conflictDetails(err, req));
  if (err instanceof UniqueViolationError) return new AppError(409, 'DUPLICATE', err.message, { fields: err.fields });
  if (err instanceof InvalidCursorError) return new AppError(400, 'INVALID_CURSOR', 'The list moved on. Reload it and try again.');
  if (err instanceof InvalidValueError)
    return new AppError(400, 'VALIDATION_FAILED', 'The text contains a character that cannot be saved. Remove it and try again.');
  if (err instanceof StorageUnavailableError)
    return new AppError(503, 'STORAGE_UNAVAILABLE', 'File storage is unavailable; try again shortly');
  if (err instanceof FileScanUnavailableError)
    return new AppError(
      503,
      'FILE_SCAN_UNAVAILABLE',
      'Files cannot be checked for viruses right now, so this one was not saved. Try again shortly.',
    );
  return null;
}

type Issue = { instancePath: string; message?: string; keyword: string; params: Record<string, unknown> };
const zodDefault = z.locales.en().localeError;
const WHERE: Record<string, string> = { body: 'The request', querystring: 'The query', params: 'The address', headers: 'The headers' };
const FORMATS: Record<string, string> = {
  uuid: 'UUID',
  datetime: 'date and time (ISO 8601)',
  date: 'date (YYYY-MM-DD)',
  email: 'email address',
  url: 'URL',
};

/** "/triage/requirements/0/unit" -> "triage requirements item 1 unit"; '' for the whole body. Field names are public API. */
function fieldLabel(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((s) => (/^\d+$/.test(s) ? `item ${Number(s) + 1}` : s.replaceAll('_', ' ')))
    .join(' ');
}

/** Whether a schema's own message already names the field (a word of 4+ letters from the last path segment). */
function namesField(message: string, path: string): boolean {
  const last = path
    .split('/')
    .filter((s) => s && !/^\d+$/.test(s))
    .pop();
  if (!last) return true;
  const text = message.toLowerCase();
  return [...last.toLowerCase().split('_'), ...(LABEL_WORDS[last] ?? [])].some((w) => w.length >= 4 && text.includes(w));
}
/**
 * Fields whose form label shares no word with their key (E2E 10 Dec 2026: an advisory's `body` reads "Message text";
 * owner 13 Dec 2026: its `protective_action` reads "What to do", as the app heads it; 2 Jan 2027: `four_ps_since` is
 * "4Ps member since").
 */
const LABEL_WORDS: Record<string, string[]> = {
  body: ['message'],
  protective_action: ['what to do'],
  four_ps_since: ['4ps started', 'joined 4ps'],
};

/** True when zod wrote the message itself, i.e. the schema did not give a custom, human one. */
function isZodDefault(v: Issue): boolean {
  if (v.keyword === 'invalid_type' && v.message?.startsWith('Invalid input: expected')) return true;
  const d = zodDefault({ code: v.keyword, ...v.params, path: [] } as never);
  return (typeof d === 'string' ? d : d?.message) === v.message;
}

/**
 * One sentence naming the first failing field: a schema's own message when it names the field ("Add private triage
 * notes"), else prefixed with the field ("From: YYYY-MM-DD"); zod's defaults are reworded ("Triage source is
 * required"). `details` keep each issue's message unchanged.
 */
function describeIssues(context: string | undefined, issues: Issue[]): string {
  const v = issues[0]!;
  const label = fieldLabel(v.instancePath);
  const subject = label || (WHERE[context ?? ''] ?? 'The request').toLowerCase();
  const p = v.params;
  const n = (k: string) => (typeof p[k] === 'number' || typeof p[k] === 'bigint' ? String(p[k]) : null);
  let sentence: string | null = null;
  if (v.message && !isZodDefault(v)) sentence = namesField(v.message, v.instancePath) ? v.message : `${subject}: ${v.message}`;
  else if (v.keyword === 'invalid_type') {
    const expected = typeof p.expected === 'string' ? p.expected : null;
    sentence = v.message?.endsWith('received undefined')
      ? `${subject} is required`
      : `${subject} must be ${expected ? `${/^[aeiou]/.test(expected) ? 'an' : 'a'} ${expected}` : 'a different type'}`;
  } else if (v.keyword === 'too_small' || v.keyword === 'too_big') {
    const small = v.keyword === 'too_small';
    const bound = n(small ? 'minimum' : 'maximum');
    const op = p.inclusive === false ? (small ? 'more than' : 'less than') : small ? 'at least' : 'at most';
    if (bound !== null && p.origin === 'string')
      sentence = small && bound === '1' ? `${subject} is required` : `${subject} must be ${op} ${bound} characters`;
    else if (bound !== null && p.origin === 'array') sentence = `${subject} needs ${op} ${bound} ${bound === '1' ? 'item' : 'items'}`;
    else if (bound !== null && p.origin === 'number') sentence = `${subject} must be ${op} ${bound}`;
  } else if (v.keyword === 'invalid_value' && Array.isArray(p.values)) {
    const values = p.values.map((x) => JSON.stringify(x));
    sentence = values.length === 1 ? `${subject} must be ${values[0]}` : `${subject} must be one of ${values.join(', ')}`;
  } else if (v.keyword === 'invalid_format' && typeof p.format === 'string')
    sentence = `${subject} must be a valid ${FORMATS[p.format] ?? p.format}`;
  else if (v.keyword === 'unrecognized_keys' && Array.isArray(p.keys)) {
    const keys = p.keys.map((k) => `"${String(k)}"`).join(', ');
    sentence = `Remove the unknown ${p.keys.length === 1 ? 'field' : 'fields'} ${keys}${label ? ` from ${label}` : ''}`;
  }
  sentence ??= `${subject}: ${v.message ?? 'invalid value'}`;
  sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  return issues.length > 1 ? `${sentence} (and ${issues.length - 1} more ${issues.length === 2 ? 'problem' : 'problems'})` : sentence;
}

/**
 * The VALIDATION_FAILED message. Wording is best effort over zod/ajv issue shapes we do not control, so any surprise
 * (an empty list, odd params, a throwing locale) falls back to the generic message instead of turning a 400 into a 500.
 */
export function validationMessage(context: string | undefined, issues: unknown): string {
  try {
    if (Array.isArray(issues) && issues.length > 0) {
      const message = describeIssues(context, issues as Issue[]);
      if (typeof message === 'string' && message.trim()) return message;
    }
  } catch {
    // fall through to the generic message (the issues still go out in details[])
  }
  return `Invalid ${context ?? 'request'}`;
}

/** Maps every thrown error to the envelope. Never leaks stack traces. */
export function registerErrorHandling(app: FastifyInstance, opts: { maxUploadBytes?: number } = {}): void {
  app.setErrorHandler((caught: FastifyError | AppError | Error, req, reply) => {
    const err = fromDataError(caught, req) ?? caught;
    let status = 500;
    let body: ErrorBody;

    if (err instanceof AppError) {
      status = err.statusCode;
      // Demo copy: the code stays for clients; the message a person reads is plain (lib/plain-copy.ts).
      body = { error: { code: err.code, message: plainMessage(status, err.message), details: err.details } };
    } else if (hasZodFastifySchemaValidationErrors(err)) {
      status = 400;
      body = {
        error: {
          code: 'VALIDATION_FAILED',
          // A readable sentence naming the first failing field (was "Invalid body"); clients branch on the code.
          message: validationMessage(err.validationContext, err.validation),
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message, params: v.params })),
        },
      };
    } else if (isResponseSerializationError(err)) {
      req.log.error({ err, issues: err.cause.issues }, 'response failed its schema');
      body = { error: { code: 'INTERNAL', message: 'Internal server error' } };
    } else {
      const fe = err as FastifyError;
      if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
        status = fe.statusCode;
        const friendly: Record<string, [string, string]> = {
          FST_ERR_CTP_BODY_TOO_LARGE: ['PAYLOAD_TOO_LARGE', 'That is too large to send.'],
          FST_ERR_CTP_INVALID_MEDIA_TYPE: ['UNSUPPORTED_MEDIA_TYPE', 'That kind of form is not accepted here.'],
          FST_ERR_CTP_INVALID_JSON_BODY: ['INVALID_JSON', 'The form could not be read. Try again.'],
          FST_ERR_CTP_EMPTY_JSON_BODY: ['INVALID_JSON', 'The form was empty. Try again.'],
        };
        const [code, message] = (fe.code && friendly[fe.code]) || [fe.code ?? 'BAD_REQUEST', plainMessage(fe.statusCode, fe.message)];
        body = { error: { code, message } };
        // v1.1.1: a multipart file over the server-wide limit (outside a route's own handling) is still FILE_TOO_LARGE.
        if (fe.code === 'FST_REQ_FILE_TOO_LARGE')
          body = {
            error: {
              code: 'FILE_TOO_LARGE',
              message: 'The file is too large',
              details: { purpose: null, max_bytes: opts.maxUploadBytes ?? null },
            },
          };
      } else {
        body = { error: { code: 'INTERNAL', message: 'Internal server error' } };
      }
    }
    // The original error (a StorageUnavailableError keeps the SDK's error as its cause); only the envelope goes out.
    if (status >= 500 && !isResponseSerializationError(err)) req.log.error({ err: caught }, 'request failed');
    const rejection =
      req.physicalRejection ??
      req.coverageRejection ??
      req.normalTransferRejection ??
      req.normalCheckoutRejection ??
      req.normalArrivalRejection;
    if (rejection && [400, 403, 404, 409, 422].includes(status)) body.error.details = { rejection, reason: body.error.details ?? null };
    void reply.code(status).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'This page or action does not exist.' } });
  });
}
