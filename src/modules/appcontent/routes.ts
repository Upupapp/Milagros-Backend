import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContentKind } from '../../data/collections.ts';
import { C } from '../../data/collections.ts';
import { AppError, errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery, NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import { MIME, PURPOSES } from '../files/purposes.ts';
import { VideoPosters } from './video-posters.ts';
import {
  bundle,
  createContent,
  deleteContent,
  discardDraft,
  editContent,
  getContent,
  hideContent,
  isPubliclyVisible,
  LANGS,
  listContent,
  POSTER_TABS,
  publishContent,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const tags = ['app-content'];
const Params = z.object({ id: z.string().min(1) });
const Photo = z.string().min(1).nullable();
const Short = (n: number) => z.string().trim().max(n);
const PhotoLink = z.object({ file_id: z.string(), url: z.string(), expires_at: z.string().nullable() }).meta({ id: 'AppContentPhotoLink' });
const Item = z
  .object({
    id: z.string(),
    kind: z.enum(['banner', 'poster', 'welcome', 'text']),
    key: z.string(),
    live: z.record(z.string(), z.unknown()).nullable(),
    draft: z.record(z.string(), z.unknown()).nullable(),
    status: z.enum(['Draft', 'Live', 'Hidden']),
    sort: z.number(),
    has_unpublished: z.boolean(),
    edited_by: z.string().nullable(),
    edited_at: z.string().nullable(),
    published_by: z.string().nullable(),
    published_at: z.string().nullable(),
    version: z.number().int(),
    photo: z.object({ live: PhotoLink.nullable(), draft: PhotoLink.nullable() }).nullable().optional().meta({
      description:
        'v1.1.3: picture links (null for app texts). Live picture of a live item: token-free public path (expires_at null). Hidden item or draft picture: short-lived signed URL.',
    }),
  })
  .meta({ id: 'AppContentItem' });
const Deleted = z.object({ deleted: z.literal(true) });

/** App screens a banner may open (`milagros://balita`, `milagros://events/<id>`), besides an https web address. */
const APP_LINK = /^milagros:\/\/(?:(?:home|tulong|dokyu|advisories|support)|(?:balita|events)(?:\/[\w-]+)?)$/;
const isWebLink = (v: string) => {
  if (!/^https:\/\/[^\s]+$/.test(v) || !URL.canParse(v)) return false;
  return new URL(v).hostname.includes('.');
};
const BannerLink = z
  .string()
  .trim()
  .max(300)
  .refine(
    (v) => v === '' || APP_LINK.test(v) || isWebLink(v),
    'Type a web address that starts with https://, or choose a screen of the app.',
  )
  .meta({
    description:
      'What tapping the banner opens: an https address, or an app screen (milagros://home, tulong, dokyu, balita, events, advisories or support; balita and events also with an id). Empty or null: nothing',
  });

const BODIES = {
  banner: z.object({
    alt: Short(200).min(3),
    caption: Short(200).optional(),
    photo_file_id: Photo.optional(),
    link: BannerLink.nullable().optional(),
    sort: z.number().int().min(0).max(100).optional(),
  }),
  poster: z.object({
    tab: z.enum(POSTER_TABS),
    caption: Short(120).optional(),
    title: Short(120).min(3),
    subtitle: Short(300).optional(),
    chips: z.array(Short(30).min(1)).max(6).optional(),
    tagline: Short(120).optional(),
    audience: z.enum(['everyone', 'verified']).optional(),
    photo_file_id: Photo.optional(),
  }),
  welcome: z.object({
    n: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    line_a: Short(80).min(1),
    line_b: Short(80).min(1),
    photo_file_id: Photo.optional(),
  }),
  text: z.object({
    where: z
      .string()
      .trim()
      .regex(/^[a-z0-9_]{2,60}$/, 'snake_case key'),
    lang: z.enum(LANGS),
    text: Short(500).min(1),
  }),
} as const;
const PATHS: Record<AppContentKind, string> = { banner: 'banners', poster: 'posters', welcome: 'welcome-screens', text: 'app-texts' };
const NAMES: Record<AppContentKind, string> = { banner: 'Banner', poster: 'Poster', welcome: 'WelcomeScreen', text: 'AppText' };

export const appContentRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/app-content',
    {
      schema: {
        tags,
        operationId: 'getAppContent',
        summary: 'Published app chrome: banners, tab posters, welcome screens, texts (one cached bundle)',
        description:
          'Send `If-None-Match` with the last `ETag` to get 304 when nothing was published since. `photo_url` paths need no token. `texts` is `{where: {language: text}}`.',
        headers: z.object({ 'if-none-match': z.string().optional() }).passthrough(),
        response: {
          200: z
            .object({
              version: z.string(),
              banners: z.array(z.record(z.string(), z.unknown())),
              posters: z.array(z.record(z.string(), z.unknown())),
              welcome_screens: z.array(z.record(z.string(), z.unknown())),
              texts: z.record(z.string(), z.record(z.string(), z.string())),
              branding: z.record(z.string(), z.unknown()).nullable(),
              published_at: z.string().nullable(),
            })
            .meta({ id: 'AppContent' }),
          304: z.null().meta({ description: 'Not modified' }),
          ...errorResponses(400),
        },
      },
    },
    async (req, reply) => {
      const { body, etag } = await bundle(req.server.deps.store);
      reply.header('etag', etag).header('cache-control', 'no-cache');
      if (req.headers['if-none-match'] === etag) return reply.code(304).send(null);
      return body;
    },
  );

  app.get(
    '/public-files/:id',
    {
      schema: {
        tags,
        operationId: 'getPublicFile',
        summary: 'Bytes of a published picture, video or document (banners, posters, Balita media); no token',
        params: Params,
        response: {
          200: z.any().meta({ description: 'The file bytes' }),
          206: z.any().meta({ description: 'The bytes asked for with a Range header (videos)' }),
          416: z.null().meta({ description: 'The range starts after the end of the file' }),
          ...errorResponses(404),
        },
      },
    },
    async (req, reply) => {
      const { store, storage } = req.server.deps;
      const file = await store.repo(C.files).get(req.params.id);
      if (!file || file.deleted_at || !PURPOSES[file.purpose].public || !(await isPubliclyVisible(store, file)))
        throw new AppError(404, 'NOT_FOUND', 'File not found');
      const data = await storage.get(file.key);
      if (!data) throw new AppError(404, 'NOT_FOUND', 'File content missing');
      reply
        .header('content-type', file.mime)
        .header('accept-ranges', 'bytes')
        .header('cache-control', 'public, max-age=3600')
        .header('x-content-type-options', 'nosniff');
      if (file.mime === MIME.pdf || file.mime === MIME.docx)
        reply.header(
          'content-disposition',
          `${file.mime === MIME.pdf ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.original_name ?? 'document')}`,
        );
      // Phones ask for a video piece by piece.
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
      if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
        if (start > end) return reply.code(416).header('content-range', `bytes */${data.length}`).send(null);
        const part = data.subarray(start, end + 1);
        return reply
          .code(206)
          .header('content-range', `bytes ${start}-${end}/${data.length}`)
          .header('content-length', part.length)
          .send(part);
      }
      return reply.header('content-length', data.length).send(data);
    },
  );

  const posters = new VideoPosters();
  app.get(
    '/public-files/:id/poster',
    {
      schema: {
        tags,
        operationId: 'getPublicFilePoster',
        summary: 'A picture (JPEG) of a published video, shown before it is played; no token',
        params: Params,
        response: { 200: z.any().meta({ description: 'The JPEG bytes' }), ...errorResponses(404, 503) },
      },
    },
    async (req, reply) => {
      const { store, storage, media } = req.server.deps;
      const file = await store.repo(C.files).get(req.params.id);
      if (!file || file.deleted_at || file.mime !== MIME.mp4 || !PURPOSES[file.purpose].public || !(await isPubliclyVisible(store, file)))
        throw new AppError(404, 'NOT_FOUND', 'File not found');
      const poster = await posters.get(file.id, async () => {
        const data = await storage.get(file.key);
        return data ? media.posterOfMp4(data) : null;
      });
      if (!poster) throw new AppError(404, 'NOT_FOUND', 'No picture can be made of this video');
      return reply
        .header('content-type', MIME.jpeg)
        .header('cache-control', 'public, max-age=86400')
        .header('x-content-type-options', 'nosniff')
        .header('content-length', poster.length)
        .send(poster);
    },
  );

  for (const kind of ['banner', 'poster', 'welcome', 'text'] as const) {
    const base = `/staff/${PATHS[kind]}`;
    const name = NAMES[kind];
    const Body = BODIES[kind] as z.ZodObject;
    app.get(
      base,
      {
        schema: {
          tags,
          operationId: `staffList${name}s`,
          summary: `${name}s with live and draft copies`,
          security: bearer,
          querystring: z.object(PageQuery),
          response: { 200: z.object({ items: z.array(Item), next_cursor: NextCursor }), ...errorResponses(400, 401, 403) },
        },
      },
      async (req) => listContent(req, kind, req.query),
    );
    app.get(
      `${base}/:id`,
      {
        schema: {
          tags,
          operationId: `staffGet${name}`,
          summary: `One ${name} with live and draft copies (id or key; v1.1.3)`,
          security: bearer,
          params: Params,
          response: { 200: Item, ...errorResponses(401, 403, 404) },
        },
      },
      async (req) => getContent(req, kind, req.params.id),
    );
    if (kind !== 'welcome') {
      app.post(
        base,
        {
          schema: {
            tags,
            operationId: `create${name}`,
            summary: `New ${name} as a draft (Edit)`,
            security: bearer,
            body: Body,
            response: { 201: Item, ...errorResponses(400, 401, 403, 409) },
          },
        },
        async (req, reply) => reply.code(201).send(await createContent(req, kind, req.body as Record<string, unknown>)),
      );
      app.delete(
        `${base}/:id`,
        {
          schema: {
            tags,
            operationId: `delete${name}`,
            summary: `Remove a ${name} (Publish)`,
            security: bearer,
            params: Params,
            querystring: ExpectedVersionQuery,
            response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
          },
        },
        async (req) => deleteContent(req, kind, req.params.id, req.query.expected_version),
      );
      app.post(
        `${base}/:id/hide`,
        {
          schema: {
            tags,
            operationId: `hide${name}`,
            summary: `Take a ${name} off the app (Publish)`,
            security: bearer,
            params: Params,
            querystring: ExpectedVersionQuery,
            response: { 200: Item, ...errorResponses(401, 403, 404, 409) },
          },
        },
        async (req) => hideContent(req, kind, req.params.id, req.query.expected_version),
      );
    }
    app.patch(
      `${base}/:id`,
      {
        schema: {
          tags,
          operationId: `edit${name}`,
          summary: `Edit the draft of a ${name} (Edit; id or key)`,
          security: bearer,
          params: Params,
          body: Body.partial().extend({ expected_version: ExpectedVersion }),
          response: { 200: Item, ...errorResponses(400, 401, 403, 404, 409) },
        },
      },
      async (req) => editContent(req, kind, req.params.id, req.body as Record<string, unknown>),
    );
    app.post(
      `${base}/:id/publish`,
      {
        schema: {
          tags,
          operationId: `publish${name}`,
          summary: `Publish the draft (or show a hidden ${name}) (Publish)`,
          security: bearer,
          params: Params,
          querystring: ExpectedVersionQuery,
          response: { 200: Item, ...errorResponses(401, 403, 404, 409) },
        },
      },
      async (req) => publishContent(req, kind, req.params.id, req.query.expected_version),
    );
    app.post(
      `${base}/:id/discard`,
      {
        schema: {
          tags,
          operationId: `discard${name}Draft`,
          summary: 'Drop unpublished changes (Edit)',
          security: bearer,
          params: Params,
          querystring: ExpectedVersionQuery,
          response: { 200: Item, ...errorResponses(401, 403, 404, 409) },
        },
      },
      async (req) => discardDraft(req, kind, req.params.id, req.query.expected_version),
    );
  }
};
