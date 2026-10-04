import { z } from 'zod';

/** Response schemas other modules reuse (verification decisions answer with the resident record too). */
export const ResidentRecord = z.object({
  id: z.string(), residentNo: z.string(), name: z.string(), barangay: z.string(), barangayId: z.string(), purok: z.string(), address: z.string(),
  birthdate: z.string(), age: z.number().int().nullable(), sex: z.string(), civilStatus: z.string(), mobile: z.string(), email: z.string(),
  occupation: z.string(), education: z.string(), classes: z.array(z.string()), joined: z.string(), completeness: z.number().int(),
  status: z.enum(['Verified', 'Unverified', 'Rejected']), queue: z.string().meta({ description: 'Stored canonical status label' }),
  blocked: z.boolean(), source: z.string(), version: z.number().int(),
}).meta({ id: 'ResidentRecord', description: "The portal's ResidentRecord (core/resident-store.ts), from live data" });
