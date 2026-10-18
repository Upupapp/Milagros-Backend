import type { FastifyError, FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors, isResponseSerializationError } from 'fastify-type-provider-zod';
import { AppError, type ErrorBody } from '../lib/errors.ts';
import { InvalidCursorError, NotFoundError, UniqueViolationError, VersionConflictError } from '../ports/repository.ts';

/** Data-layer errors → HTTP. Services may also catch and rethrow as AppError with a domain code. */
function fromDataError(err: Error): AppError | null {
  if (err instanceof NotFoundError) return new AppError(404, 'NOT_FOUND', err.message);
  if (err instanceof VersionConflictError) return new AppError(409, 'VERSION_CONFLICT', 'The record changed; reload and retry', { expected: err.expected, actual: err.actual });
  if (err instanceof UniqueViolationError) return new AppError(409, 'DUPLICATE', err.message, { fields: err.fields });
  if (err instanceof InvalidCursorError) return new AppError(400, 'INVALID_CURSOR', 'Invalid cursor');
  return null;
}

/** Maps every thrown error to the envelope. Never leaks stack traces. */
export function registerErrorHandling(app: FastifyInstance, opts: { maxUploadBytes?: number } = {}): void {
  app.setErrorHandler((caught: FastifyError | AppError | Error, req, reply) => {
    const err = fromDataError(caught) ?? caught;
    let status = 500;
    let body: ErrorBody;

    if (err instanceof AppError) {
      status = err.statusCode;
      body = { error: { code: err.code, message: err.message, details: err.details } };
    } else if (hasZodFastifySchemaValidationErrors(err)) {
      status = 400;
      body = {
        error: {
          code: 'VALIDATION_FAILED',
          message: `Invalid ${err.validationContext ?? 'request'}`,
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
          FST_ERR_CTP_BODY_TOO_LARGE: ['PAYLOAD_TOO_LARGE', 'The request body is too large'],
          FST_ERR_CTP_INVALID_MEDIA_TYPE: ['UNSUPPORTED_MEDIA_TYPE', 'Send application/json (or multipart/form-data for uploads)'],
          FST_ERR_CTP_INVALID_JSON_BODY: ['INVALID_JSON', 'The request body is not valid JSON'],
          FST_ERR_CTP_EMPTY_JSON_BODY: ['INVALID_JSON', 'The JSON body is empty'],
        };
        const [code, message] = (fe.code && friendly[fe.code]) || [fe.code ?? 'BAD_REQUEST', fe.message];
        body = { error: { code, message } };
        // v1.1.1: a multipart file over the server-wide limit (outside a route's own handling) is still FILE_TOO_LARGE.
        if (fe.code === 'FST_REQ_FILE_TOO_LARGE') body = { error: { code: 'FILE_TOO_LARGE', message: 'The file is too large', details: { purpose: null, max_bytes: opts.maxUploadBytes ?? null } } };
      } else {
        body = { error: { code: 'INTERNAL', message: 'Internal server error' } };
      }
    }
    if (status >= 500 && !isResponseSerializationError(err)) req.log.error({ err }, 'request failed');
    const rejection=req.physicalRejection??req.coverageRejection??req.normalTransferRejection??req.normalCheckoutRejection??req.normalArrivalRejection;
    if(rejection&&[400,403,404,409,422].includes(status))body.error.details={rejection,reason:body.error.details??null};
    void reply.code(status).send(body);
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url.split('?')[0]} not found` } });
  });
}
