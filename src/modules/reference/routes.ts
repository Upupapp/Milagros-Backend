import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { C } from '../../data/collections.ts';
import { CITIZEN_CAPABILITY_REQUIREMENTS, MUNICIPALITY } from './data.ts';

const Barangay = z
  .object({
    id: z.string().meta({ description: 'Stable barangay_id (same in every seed); accepted wherever a barangay name is', example: '5d4c…' }),
    code: z.string().meta({ example: 'poblacion-east' }),
    name: z.string().meta({ example: 'Poblacion East' }),
    alt_name: z.string().nullable().meta({ description: 'Alternate name given by PhilAtlas, e.g. Taisan for Calumpang' }),
    population_2020: z.number().int().meta({ example: 2642 }),
    hall_address: z.string().nullable(),
  })
  .meta({ id: 'Barangay' });

const BarangayList = z
  .object({
    municipality: z.object({ name: z.string(), province: z.string(), population_2020: z.number().int(), area_km2: z.number() }),
    items: z.array(Barangay),
  })
  .meta({ id: 'BarangayList' });

const AccessLevel = z.enum(['Unverified', 'Verified']).meta({ id: 'AccessLevel' });

const StatusLabel = z
  .object({
    key: z.string().meta({ example: 'readyForRelease', description: 'Mobile AppStatus enum name' }),
    label: z.string().meta({ example: 'Mark to Release', description: 'Exact label shown to users; never invent one' }),
    kind: z.enum(['request', 'account']),
    is_done: z.boolean().meta({ description: 'Terminal: moves a request from Active to Done' }),
    allows_citizen_cancel: z.boolean(),
  })
  .meta({ id: 'StatusLabel' });

const Statuses = z
  .object({
    statuses: z.array(StatusLabel),
    citizen_capability_requirements: z.object({
      dokyu: AccessLevel,
      tulong: AccessLevel,
      sakuna_incident: AccessLevel,
      community_post: AccessLevel,
      satisfaction_survey: AccessLevel,
    }),
  })
  .meta({
    id: 'Statuses',
    description: 'The 17 canonical status labels (mobile app_status.dart) and the tier each resident capability needs (Alignment §4a)',
  });

export const referenceRoutes: FastifyPluginAsyncZod = async (app) => {
  const { store } = app.deps;

  app.get(
    '/barangays',
    {
      schema: {
        tags: ['reference'],
        operationId: 'listBarangays',
        summary: 'The 27 barangays of Milagros, Masbate',
        description: 'PSA 2020 populations. Public; the scope dimension for staff access and resident records.',
        response: { 200: BarangayList },
      },
    },
    async () => {
      const rows = await store.repo(C.barangays).all();
      rows.sort((a, b) => a.name.localeCompare(b.name));
      return {
        municipality: { ...MUNICIPALITY },
        items: rows.map(({ id, code, name, alt_name, population_2020, hall_address }) => ({
          id,
          code,
          name,
          alt_name,
          population_2020,
          hall_address,
        })),
      };
    },
  );

  app.get(
    '/statuses',
    {
      schema: {
        tags: ['reference'],
        operationId: 'listStatuses',
        summary: 'Status labels and resident capability requirements',
        description: 'Clients use `citizen_capability_requirements` to explain a restriction and `/auth/me` capabilities to enforce it.',
        response: { 200: Statuses },
      },
    },
    async () => {
      const rows = await store.repo(C.statusLabels).all();
      rows.sort((a, b) => a.sort - b.sort);
      return {
        statuses: rows.map(({ key, label, kind, is_done, allows_citizen_cancel }) => ({
          key,
          label,
          kind,
          is_done,
          allows_citizen_cancel,
        })),
        citizen_capability_requirements: { ...CITIZEN_CAPABILITY_REQUIREMENTS },
      };
    },
  );
};
