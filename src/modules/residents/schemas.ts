import { z } from 'zod';

/** BE-23: how a resident's mobile number reached the server. */
const MobileSource = z.enum(['verified', 'staff']).meta({ id: 'MobileSource' });

/** BE-23: the citizen profile's mobile number and whether the resident proved it. */
export const ProfileMobile = z
  .object({
    number: z.string().nullable().meta({ example: '09190009002' }),
    verified: z.boolean(),
    source: MobileSource.nullable().meta({ description: 'null: typed at registration (not verified) or no number' }),
    verified_at: z.string().nullable(),
  })
  .meta({ id: 'ProfileMobile' });

/** Response schemas other modules reuse (verification decisions answer with the resident record too). */
export const ResidentRecord = z
  .object({
    id: z.string(),
    residentNo: z.string(),
    name: z.string(),
    barangay: z.string(),
    barangayId: z.string(),
    purok: z.string(),
    address: z.string(),
    birthdate: z.string(),
    age: z.number().int().nullable(),
    sex: z.string(),
    civilStatus: z.string(),
    mobile: z.string(),
    mobileSource: MobileSource.nullable().meta({
      description:
        'BE-23: `verified` (the resident proved it with a code), `staff` (entered by staff), or null (typed by the resident at registration, or no number)',
    }),
    email: z.string(),
    occupation: z.string(),
    education: z.string(),
    classes: z.array(z.string()),
    // Sakuna step 7: set by an approved barangay update (died / moved out).
    deceasedOn: z.string().nullable().meta({ description: 'Sakuna step 7: date of death from an approved barangay update' }),
    movedOutOn: z.string().nullable(),
    movedTo: z.string().nullable(),
    rsbsaNo: z.string().nullable().meta({ description: 'Sakuna step 5: RSBSA number (DA), for a farmer' }),
    fishrNo: z.string().nullable().meta({ description: 'Sakuna step 5: FishR number (BFAR), for fisherfolk' }),
    fourPsSince: z
      .string()
      .nullable()
      .meta({ description: '4Ps member since, for a 4Ps beneficiary: "YYYY" or "YYYY-MM"; null when not recorded', example: '2019-03' }),
    joined: z.string(),
    completeness: z.number().int(),
    status: z.enum(['Verified', 'Unverified', 'Rejected']),
    queue: z.string().meta({ description: 'Stored canonical status label' }),
    blocked: z.boolean(),
    source: z.string(),
    version: z.number().int(),
  })
  .meta({ id: 'ResidentRecord', description: "The portal's ResidentRecord (core/resident-store.ts), from live data" });

/** What staff asked the resident to send (v1.1.1 request for more information; GET /citizen/verification and v1.1.2 staff resident views). */
export const InfoRequest = z
  .object({ reason: z.string(), message: z.string(), requested_at: z.string(), requested_by: z.string() })
  .meta({ id: 'VerificationInfoRequest' });
