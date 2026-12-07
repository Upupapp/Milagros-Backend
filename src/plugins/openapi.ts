import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';
import pkg from '../../package.json' with { type: 'json' };

export const API_PREFIX = '/api/v1';

type OpenApiDoc = { components?: { schemas?: Record<string, unknown>; securitySchemes?: Record<string, unknown> }; [k: string]: unknown };

/**
 * The zod transform emits an input and an output variant of every registered schema; keep only the ones a path
 * actually references (transitively), and only security schemes some operation uses, so the spec lints clean.
 */
function pruneUnusedComponents<T extends OpenApiDoc>(doc: T): T {
  const schemas = doc.components?.schemas;
  if (schemas) {
    for (;;) {
      const { components, ...rest } = doc;
      const text = JSON.stringify(rest) + JSON.stringify({ ...components, schemas: undefined }) + JSON.stringify(schemas);
      const unused = Object.keys(schemas).filter((name) => {
        const ref = `"#/components/schemas/${name}"`;
        const own = JSON.stringify(schemas[name]).split(ref).length - 1;
        return text.split(ref).length - 1 - own === 0;
      });
      if (unused.length === 0) break;
      for (const name of unused) delete schemas[name];
    }
  }
  const schemes = doc.components?.securitySchemes;
  if (schemes) {
    const used = JSON.stringify(doc.paths ?? {}) + JSON.stringify(doc.security ?? []);
    for (const name of Object.keys(schemes)) if (!used.includes(`"${name}"`)) delete schemes[name];
  }
  return doc;
}

/** multipart/form-data request bodies by operationId (zod cannot describe a multipart stream). */
const MULTIPART_BODIES = new Map<string, Record<string, unknown>>();
export function registerMultipartBody(operationId: string, schema: Record<string, unknown>) {
  MULTIPART_BODIES.set(operationId, schema);
}

/** v1.1.1: operations whose JSON body may be left out entirely (`requestBody.required: false`). */
const OPTIONAL_BODIES = new Set<string>();
export function registerOptionalBody(operationId: string) {
  OPTIONAL_BODIES.add(operationId);
}

function markOptionalBodies<T extends OpenApiDoc>(doc: T): T {
  const paths = (doc.paths ?? {}) as Record<
    string,
    Record<
      string,
      { operationId?: string; requestBody?: { required?: boolean; content?: Record<string, { schema?: { anyOf?: unknown[] } }> } }
    >
  >;
  for (const ops of Object.values(paths)) {
    for (const op of Object.values(ops)) {
      if (!op.operationId || !OPTIONAL_BODIES.has(op.operationId) || !op.requestBody) continue;
      op.requestBody.required = false;
      const json = op.requestBody.content?.['application/json'];
      // `nullish()` renders as anyOf [object, null]; with an optional body the plain object reads better.
      const anyOf = json?.schema?.anyOf;
      if (json && anyOf?.length === 2 && anyOf.some((s) => (s as { type?: string }).type === 'null'))
        json.schema = anyOf.find((s) => (s as { type?: string }).type !== 'null') as typeof json.schema;
    }
  }
  return doc;
}

function addMultipartBodies<T extends OpenApiDoc>(doc: T): T {
  const paths = (doc.paths ?? {}) as Record<string, Record<string, { operationId?: string; requestBody?: unknown }>>;
  for (const ops of Object.values(paths)) {
    for (const op of Object.values(ops)) {
      const schema = op.operationId ? MULTIPART_BODIES.get(op.operationId) : undefined;
      if (schema) op.requestBody = { required: true, content: { 'multipart/form-data': { schema } } };
    }
  }
  return doc;
}

/** Zod's empty tuple emits prefixItems: [], which 2020-12 forbids; items:false already enforces []. */
function normalizeEmptyTuples<T extends OpenApiDoc>(doc: T): T {
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    if (
      node.type === 'array' &&
      node.items === false &&
      node.maxItems === 0 &&
      Array.isArray(node.prefixItems) &&
      node.prefixItems.length === 0
    )
      delete node.prefixItems;
    for (const [key, child] of Object.entries(node)) {
      if (!['example', 'examples', 'default', 'const', 'enum'].includes(key)) visit(child);
    }
  };
  visit(doc);
  return doc;
}

/** OpenAPI 3.1 generated from the zod route schemas. UI at /docs, raw document at /openapi.json. */
export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Milagros Backend API',
        version: pkg.version,
        description:
          'Local-first API for the Milagros, Masbate resident app and admin portal. Core sprints run on local adapters only ' +
          '(in-memory / JSON-file data, mock auth, local disk storage, mock notifications and payments). Synthetic data only.',
        license: { name: 'Proprietary', identifier: 'LicenseRef-Proprietary' },
        contact: { name: 'Milagros Engineering' },
      },
      servers: [{ url: 'http://localhost:3000', description: 'Local dev runner' }],
      tags: [
        { name: 'health', description: 'Liveness and readiness' },
        { name: 'reference', description: 'Barangays, status labels and other reference data' },
        { name: 'identity', description: 'Registration, /auth/me and devices' },
        { name: 'access', description: 'Staff access (Admin Portal model): /staff/me, users, roles, grants, audit log' },
        { name: 'residents', description: 'Resident master profile (the resident’s own) and registry (staff)' },
        { name: 'verification', description: 'Registration verification: submit, queue, review, decision, revoke' },
        { name: 'catalog', description: 'Dokyu and Tulong service catalog (public) and service management (staff)' },
        {
          name: 'requests',
          description: 'Dokyu requests and Tulong applications: resident filing (S13), staff workflow (S14), appeals and release (S15)',
        },
        {
          name: 'request-chat',
          description:
            'Request chat (BE-10): one chat per Dokyu request or Tulong application between the resident and the office staff who can open it, and one per Sakuna incident report (owner, 23 Nov 2026); quick replies and the after-hours automatic reply',
        },
        { name: 'digital-id', description: 'Resident ID (S19): auto-issue, reissue, suspend, signed QR (JWS), scan log, card template' },
        { name: 'tulong', description: 'Tulong windows, slots, eligibility (S18) and payouts' },
        {
          name: 'imports',
          description:
            'Historical imports: existing records brought in from a spreadsheet (resident registry, MSWDO Tulong history): template, read, check, save in batches, failed rows, undo',
        },
        {
          name: 'payments',
          description:
            'Payments (S17): online checkout via the mock gateway, signed webhooks, receipts, counter payments, refunds, reconciliation',
        },
        { name: 'sakuna', description: 'Sakuna (S21): incident reports (IR refs), hotlines, evacuation centers, advisories' },
        {
          name: 'balita',
          description: 'Balita and Events (S22): posts, categories, events, likes, comments (moderation), saves, views, interests',
        },
        {
          name: 'app-content',
          description:
            'App content CMS (S23): home banners, tab posters, welcome screens, app texts; Edit vs Publish; GET /app-content with ETag',
        },
        { name: 'directory', description: 'Directory (S24): offices and heads, elected officials, office hours, barangay halls' },
        { name: 'settings', description: 'System settings (S24): barangays and status labels (read-only), branding, data retention' },
        {
          name: 'reports',
          description: 'Reports (S27): scoped dashboard counts, My work queue, search over openable records, CSV exports via jobs',
        },
        {
          name: 'overview',
          description:
            'Dashboards: section overview figures (service, resident and payment analytics), the staff inputs behind them (processing days, program budgets) and overview exports',
        },
        {
          name: 'support',
          description:
            'Support and privacy (S26): problem reports, Help & FAQ, RA 10173 privacy requests (data copy zip, retention-aware deletion)',
        },
        {
          name: 'notifications',
          description:
            'Notifications (S25): inbox, preferences (Emergency always on), quiet hours, templates, scoped broadcasts, delivery log (mock channel)',
        },
        {
          name: 'staff-notices',
          description:
            "Staff notices (owner, 27 Nov 2026): each staff person's own system notices (imports, exports, advisories, access, Sakuna, system announcements), read markers and unread counts",
        },
        { name: 'files', description: 'Uploads (local disk now), signed short-lived URLs' },
        { name: 'dev', description: 'Local-only helpers (mock auth). Absent outside AUTH_PROVIDER=mock / production.' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Mock-provider token now, Firebase ID token later',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
    transformObject: (doc) =>
      normalizeEmptyTuples(
        markOptionalBodies(addMultipartBodies(pruneUnusedComponents(jsonSchemaTransformObject(doc) as unknown as OpenApiDoc))),
      ) as unknown as ReturnType<typeof jsonSchemaTransformObject>,
  });

  await app.register(fastifySwaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}
