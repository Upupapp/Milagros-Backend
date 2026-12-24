import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { DATASETS, sakunaExport, type Dataset } from './exports.ts';
import { BarangayIds, Day, RegisterFilters } from './routes.ts';

const base = { tags: ['sakuna'], security: [{ bearerAuth: [] }] };
const TYPES: Record<'xlsx' | 'pdf', string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

export const sakunaExportRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/staff/sakuna-exports/:dataset',
    {
      schema: {
        ...base,
        operationId: 'exportSakunaDataset',
        summary: "A Sakuna page's records or figures as .xlsx or .pdf, with the page's filters and scope (Sakuna v2 §4; audited)",
        description:
          'Datasets: incident-register, incident-analytics, evacuation-centres, centre-analytics, advisories, advisory-analytics, relief-distribution (the Relief distribution report: Relief & logistics View for its figures plus Export reports on Reports & executive). Filters are those of the matching list or analytics endpoint. Record datasets need the page\'s View plus Export reports on the same Sakuna sub (no role holds it by default; Q-17 / Q-01); a source that cannot be exported is named under "Not included" in the file header, never silently dropped. Analytics datasets need View only. Actual actor only (no view-as). Above 5,000 rows: 409 EXPORT_TOO_LARGE. Every status, kind and filter is written in words, and a disaster by its name and dates (25 Dec 2026): no id and no code is printed. Reporter names only with SAKUNA_EXPORT_PERSONAL=on; descriptions are never exported. Audited as sakuna.export (the search text by its length only). Headers: X-Export-Rows.',
        params: z.object({ dataset: z.enum(DATASETS) }),
        querystring: z.object({
          format: z.enum(['xlsx', 'pdf']),
          ...RegisterFilters,
          office_id: z.uuid().optional(),
          level: z.enum(['info', 'warning', 'danger']).optional(),
          barangay_ids: BarangayIds,
          from: Day.optional(),
          to: Day.optional(),
        }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errorResponses(400, 401, 403, 409, 503) },
      },
    },
    async (req, reply) => {
      const { format, ...filters } = req.query;
      const r = await sakunaExport(req, req.params.dataset as Dataset, format, filters as Record<string, string | undefined>);
      return reply
        .header('content-type', TYPES[format])
        .header('content-disposition', `attachment; filename="${r.filename}"`)
        .header('x-export-rows', String(r.rows))
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .send(Buffer.from(r.bytes));
    },
  );
};
