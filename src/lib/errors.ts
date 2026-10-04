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


/** Standard error responses to spread into a route's `response` schema so OpenAPI documents them. */
export function errorResponses<const C extends readonly number[]>(...codes: C) {
  return Object.fromEntries(codes.map((c) => [c, ErrorEnvelope])) as { [K in C[number]]: typeof ErrorEnvelope };
}
