import { z } from 'zod';

/**
 * Shared request fragments for staff writes and lists (v1.1.3). Optimistic concurrency: send the `version` you last read
 * as `expected_version` (body field on PATCH and on POSTs that have a body; query parameter on bodiless POST/DELETE).
 * 0 is a real version and is checked like any other. A mismatch is 409 VERSION_CONFLICT.
 */
export const ExpectedVersion = z
  .number()
  .int()
  .min(0)
  .optional()
  .meta({ description: 'v1.1.3: the `version` you last read; 409 VERSION_CONFLICT if the record moved on (0 is checked too)' });

export const ExpectedVersionQuery = z.object({
  expected_version: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .meta({ description: 'v1.1.3: the `version` you last read; 409 VERSION_CONFLICT if the record moved on (0 is checked too)' }),
});

/** Opt-in paging for staff lists that always returned everything (see optionalPageAfterId). */
export const PageQuery = {
  cursor: z.string().optional().meta({ description: 'v1.1.3: `next_cursor` from the previous page' }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .meta({ description: 'v1.1.3: opt-in paging; without `limit` or `cursor` the whole list comes back as before' }),
};

export const NextCursor = z.string().nullable().meta({ description: 'v1.1.3: null on the last page (always null without paging)' });

/**
 * v1.1.3 severity casing: the canonical wire form of enum values such as incident `severity` (low/medium/high) and
 * advisory `level` (info/warning/danger) is lowercase, which is what every response already sends. On input any casing
 * (and surrounding spaces) is accepted: this preValidation hook lowercases the named body fields before the schema
 * checks them, so "High", "HIGH" and " high " all mean "high". Responses are unchanged.
 */
export function lowercaseBodyFields(...fields: string[]) {
  return async (req: { body?: unknown }) => {
    const b = req.body;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return;
    for (const f of fields) {
      const v = (b as Record<string, unknown>)[f];
      if (typeof v === 'string') (b as Record<string, unknown>)[f] = v.trim().toLowerCase();
    }
  };
}
