import { z } from 'zod';

/**
 * The most people, families or households one figure may be saved with, the same as in the portal and in damage reports
 * (portal desk check, 25 Dec 2026). Milagros has about 57,000 people: it is there to catch a slipped key.
 */
const MAX_PEOPLE = 10_000_000;
/** A count someone types. For what is sent only: a larger one saved before the maximum still reads as it is. */
export const PeopleCount = z.number().int().min(0).max(MAX_PEOPLE, { error: 'Enter a whole number up to 10,000,000' });
