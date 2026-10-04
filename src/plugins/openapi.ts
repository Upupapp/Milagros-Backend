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
export function pruneUnusedComponents<T extends OpenApiDoc>(doc: T): T {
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

/** OpenAPI 3.1 generated from the zod route schemas. UI at /docs, raw document at /openapi.json. */
export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Milagros Backend API',
        version: pkg.version,
        description:
          'Local-first API for the Milagros, Masbate citizen app and admin portal. Core sprints run on local adapters only ' +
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
        { name: 'dev', description: 'Local-only helpers (mock auth). Absent outside AUTH_PROVIDER=mock / production.' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Mock-provider token now, Firebase ID token later' },
        },
      },
    },
    transform: jsonSchemaTransform,
    transformObject: (doc) =>
      pruneUnusedComponents(jsonSchemaTransformObject(doc) as unknown as OpenApiDoc) as unknown as ReturnType<typeof jsonSchemaTransformObject>,
  });

  await app.register(fastifySwaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}
