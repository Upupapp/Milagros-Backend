import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { profilingCentres, profilingExport, profilingSummary } from './service.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const n = z.number().int();
const MF = z.object({ male: n, female: n });
const Params = z.object({ id: z.uuid() });

export const evacueeProfilingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.get(
    '/staff/evacuee-profiling/centres',
    {
      schema: {
        ...base,
        operationId: 'listProfilingCentres',
        summary: 'Managed centers with people recorded present, for the family-profiling picker (Sakuna v2 §5)',
        description:
          'Evacuee monitoring View with an evacuation office assignment. Counts are of the people recorded present that the caller may see (their evacuation offices and barangays); centers with none are not listed. `can_export` says whether the caller holds View evacuee needs and Export reports and is the actual actor.',
        response: {
          200: z.object({
            items: z.array(
              z.object({
                centre_id: z.string(),
                name: z.string(),
                barangay: z.string(),
                present_people: n,
                present_families: n,
                can_export: z.boolean(),
                reasons: z.array(z.string()),
              }),
            ),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => profilingCentres(req),
  );

  app.get(
    '/staff/evacuee-profiling/centres/:id/summary',
    {
      schema: {
        ...base,
        operationId: 'getFamilyProfilingSummary',
        summary: 'Before export: counts, age distribution, template formula defects and data gaps; no names (Sakuna v2 §5)',
        description:
          "Evacuee monitoring View + View evacuee needs, office and barangay scope, the center in scope. `template_differences` counts the people the template's own formulas count differently from its headers (defects D-1, D-2, Q-25): show them before download. A family member is stored under one full name, so the file splits it into last, first and middle name: `names_split` counts them, to be checked before sending. `data_gaps.member_name_unplaced` counts members whose stored name is one word or none (the last name cell stays blank). Column K reads NOT RECORDED for a person with no sex on record and PREFER NOT TO SAY for a person who chose that; the template counts both in no age column. `data_gaps.missing_sex` counts only the not recorded ones; `flags_without_sex` counts everyone whose disability or solo parent mark has no column, because those are by male and female.",
        params: Params,
        querystring: z.object({ room_id: z.uuid().optional() }),
        response: {
          200: z.object({
            centre: z.object({ id: z.string(), name: z.string(), barangay: z.string() }),
            as_of: z.string(),
            timezone: z.literal('Asia/Manila'),
            families: n,
            people: n,
            names_split: n.meta({ description: 'Family members whose last and first name were taken from one full name' }),
            withheld_families: n,
            withheld_people: n,
            rows: z.object({ template_rows: n, rows_needed: n, rows_added: n }),
            rooms: z.array(z.object({ room_id: z.string().nullable(), label: z.string().nullable(), people: n })),
            distribution: z.object({
              infant_0_6m: MF,
              toddler_7m_2y: MF,
              preschool_3_5: MF,
              school_6_12: MF,
              teen_13_17: MF,
              adult_18_59: MF,
              senior_60_plus: MF,
              not_classified: z.object({
                unknown_birthdate: n,
                unknown_sex: n.meta({ description: 'People without Male or Female: not recorded yet, or prefer not to say' }),
                prefer_not_to_say: n.meta({ description: 'How many of unknown_sex prefer not to say' }),
              }),
            }),
            template_differences: z.array(z.object({ code: z.string(), people: n })),
            data_gaps: z.object({
              member_name_unplaced: n,
              missing_birthdate: n,
              invalid_or_future_birthdate: n,
              missing_sex: n,
              flags_without_sex: n,
              missing_place_of_birth: n,
            }),
            export: z.object({ allowed: z.boolean(), needs_partial_confirmation: z.boolean(), reasons: z.array(z.string()) }),
          }),
          ...errorResponses(401, 403, 404, 409),
        },
      },
    },
    async (req) => profilingSummary(req, req.params.id, req.query.room_id),
  );

  app.get(
    '/staff/evacuee-profiling/centres/:id/export',
    {
      schema: {
        ...base,
        operationId: 'exportFamilyProfiling',
        summary: 'The LGU Pre-DisasterProfile template filled with the people present in one center (Sakuna v2 §5; audited)',
        description:
          'Actual actor; Evacuee monitoring View + View evacuee needs + Export reports (no role holds it by default, Q-17); office and barangay scope on every family; the center in scope. Families outside scope: 409 PROFILING_SCOPE_INCOMPLETE unless `accept_partial=true`, and then the file name says -partial (milagros-pre-disaster-profile-<center>-partial-<date>.xlsx) and the file properties say so (the sheet is never marked). More than 2,000 people: 409 PROFILING_TOO_LARGE; export one room at a time with `room_id`. Exports and refused attempts are audited (counts and codes, never personal values).',
        params: Params,
        querystring: z.object({
          accept_partial: z
            .enum(['true', 'false'])
            .default('false')
            .transform((v) => v === 'true'),
          room_id: z.uuid().optional(),
        }),
        response: { 200: z.any().meta({ description: 'The .xlsx bytes' }), ...errorResponses(401, 403, 404, 409, 503) },
      },
    },
    async (req, reply) => {
      const r = await profilingExport(req, req.params.id, req.query);
      return reply
        .header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .header('content-disposition', `attachment; filename="${r.filename}"`)
        .header('x-export-rows', String(r.people))
        .header('x-export-families', String(r.families))
        .header('x-export-partial', String(r.partial))
        .header('x-content-type-options', 'nosniff')
        .send(r.bytes);
    },
  );
};
