import { z } from 'zod';

/** The one error envelope every route returns: `{ "error": { "code", "message", "details" } }`. */
export const ErrorEnvelope = z
  .object({
    error: z.object({
      code: z.string().meta({ example: 'NOT_FOUND' }),
      message: z.string().meta({ example: 'Route GET /api/v1/nope not found' }),
      details: z.unknown().optional(),
    }),
  })
  .meta({ id: 'ErrorEnvelope', description: 'Error envelope used by every non-2xx response' });

export type ErrorBody = z.infer<typeof ErrorEnvelope>;

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const errors = {
  badRequest: (message: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', message, details),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHORIZED') => new AppError(401, code, message),
  forbidden: (message = 'Not allowed', code = 'FORBIDDEN') => new AppError(403, code, message),
  notFound: (message = 'Not found') => new AppError(404, 'NOT_FOUND', message),
  conflict: (message: string, code = 'CONFLICT', details?: unknown) => new AppError(409, code, message, details),
  unprocessable: (message: string, details?: unknown) => new AppError(422, 'UNPROCESSABLE', message, details),
};

/** Standard error responses to spread into a route's `response` schema so OpenAPI documents them. */
export function errorResponses<const C extends readonly number[]>(...codes: C) {
  return Object.fromEntries(codes.map((c) => [c, ErrorEnvelope])) as { [K in C[number]]: typeof ErrorEnvelope };
}
