import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery, NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import {
  addComment,
  addLguComment,
  addReply,
  createCategory,
  createEvent,
  createPost,
  deleteEvent,
  deleteMyComment,
  deletePost,
  editLguComment,
  editReply,
  feed,
  getEvent,
  getPost,
  listComments,
  listEvents,
  moderateComment,
  POST_KINDS,
  publicCategories,
  recordShare,
  recordView,
  removeCommentReply,
  removeLguComment,
  removeReply,
  replyToComment,
  setEventStatus,
  setInterest,
  setLike,
  setPostStatus,
  setSave,
  staffCategories,
  staffComments,
  staffEvents,
  staffPosts,
  staffGetEvent,
  staffGetPost,
  updateCategory,
  updateEvent,
  updatePost,
  schedulePost,
  unschedulePost,
} from './service.ts';
import { balitaSummary, postAudience } from './balita-overview.ts';
import { BALITA_INCLUDE, balitaExport, recentBalitaExports } from './balita-export.ts';

const bearer = [{ bearerAuth: [] }];
const optional: Array<Record<string, string[]>> = [{}, { bearerAuth: [] }];
const tags = ['balita'];
const Params = z.object({ id: z.string().min(1) });
const Status = z.enum(['Draft', 'Published', 'Archived']);
const Kind = z.enum(POST_KINDS);
const Day = z.iso.date();
const Comment = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  time: z.string(),
  hidden: z
    .boolean()
    .meta({ description: 'Q-76 (BL-33): hidden by the LGU; author and body are empty and the app shows "Hidden by the LGU"' }),
  reply: z
    .object({ author: z.string(), body: z.string(), time: z.string() })
    .nullable()
    .meta({ description: "B14: the LGU's first reply, from the post's source (no staff name); null without one and on a hidden comment" }),
  replies: z
    .array(z.object({ author: z.string(), body: z.string(), time: z.string() }))
    .meta({ description: 'Every reply by the LGU, oldest first; empty on a hidden comment' }),
  official: z.boolean().meta({ description: "The LGU's own comment; the author is the post's source" }),
});
const Poster = z
  .string()
  .optional()
  .meta({ description: 'Videos only: a picture of the video. It answers 404 when none can be made; show a plain tile then' });
const Post = z
  .object({
    id: z.string(),
    official: z.string(),
    author: z.string(),
    barangay: z.string().nullable(),
    title: z.string(),
    kind: Kind,
    body: z.string(),
    time: z.string(),
    media: z
      .object({
        path: z.string(),
        type: z.enum(['image', 'video']),
        isAsset: z.boolean(),
        fileName: z.string().nullable(),
        poster: Poster,
      })
      .nullable(),
    gallery: z.array(
      z.object({
        path: z.string(),
        type: z.enum(['image', 'video']),
        name: z.string().optional().meta({ description: 'Videos only' }),
        poster: Poster,
      }),
    ),
    documents: z
      .array(z.object({ path: z.string(), name: z.string(), size: z.number().int() }))
      .meta({ description: 'PDF and Word files on the post; never in `media` or `gallery`' }),
    likes: z.number().int(),
    liked: z.boolean(),
    shares: z.number().int().meta({ description: 'Shares by residents, as POST /posts/{id}/share counts them' }),
    viewCount: z.number().int(),
    sample: z.boolean(),
    commentTotal: z.number().int().meta({ description: "Visible comments and the LGU's replies to them" }),
    comments: z.array(Comment),
    category: z.string().nullable(),
    saved: z.boolean(),
    publishedAt: z.string().nullable(),
    commentsAllowed: z
      .boolean()
      .meta({ description: 'BL-23: false: no comment box, "Comments are turned off for this post."; earlier comments stay readable' }),
  })
  .meta({ id: 'Post' });
const Event = z
  .object({
    id: z.string(),
    title: z.string(),
    date: z.string(),
    time: z.string(),
    venue: z.string(),
    imagePath: z.string().nullable(),
    category: z.string().nullable(),
    summary: z.string().nullable(),
    agenda: z.array(z.string()),
    whereNote: z.string().nullable(),
    endedDetail: z.string().nullable(),
    upcoming: z.boolean(),
    isFree: z.boolean(),
    barangay: z.string().nullable(),
    startsOn: z.string(),
    endsOn: z.string().nullable(),
    sample: z.boolean(),
    interestedCount: z.number().int(),
    interested: z.boolean(),
  })
  .meta({ id: 'Event' });
const StaffPost = z
  .object({
    id: z.string(),
    kind: Kind,
    title: z.string(),
    body: z.string(),
    official: z.string(),
    author: z.string(),
    barangay: z.string().nullable(),
    category: z.string().nullable(),
    media: z.array(
      z.object({
        file_id: z.string(),
        type: z.enum(['image', 'video', 'document']),
        name: z.string().optional().meta({ description: 'Videos and documents only' }),
        size: z.number().int().optional().meta({ description: 'Videos and documents only, in bytes' }),
      }),
    ),
    status: Status,
    published_at: z.string().nullable(),
    published_by: z.string().nullable(),
    created_by: z.string(),
    is_sample: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    version: z.number().int(),
    comment_count: z
      .number()
      .int()
      .meta({ description: "BL-01: visible comments and the LGU's replies to them (hidden ones are not counted)" }),
    share_count: z.number().int().meta({ description: 'Shares by residents' }),
    like_count: z.number().int(),
    view_count: z.number().int().meta({ description: 'Daily-deduplicated views, as the app counts them' }),
    allow_comments: z.boolean().meta({ description: 'BL-23: residents may comment (true unless turned off)' }),
    scheduled_at: z.string().nullable().meta({ description: 'BL-25: a draft set to publish at this time; null when not scheduled' }),
    scheduled_by: z.string().nullable(),
  })
  .meta({ id: 'StaffPost' });
const StaffEvent = z
  .object({
    id: z.string(),
    title: z.string(),
    starts_on: z.string(),
    ends_on: z.string().nullable(),
    date_label: z.string(),
    time_label: z.string(),
    venue: z.string(),
    where_note: z.string().nullable(),
    category: z.string().nullable(),
    summary: z.string().nullable(),
    agenda: z.array(z.string()),
    image_file_id: z.string().nullable(),
    barangay: z.string().nullable(),
    is_free: z.boolean(),
    ended_detail: z.string().nullable(),
    status: Status,
    published_at: z.string().nullable(),
    published_by: z.string().nullable(),
    created_by: z.string(),
    is_sample: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    version: z.number().int(),
  })
  .meta({ id: 'StaffEvent' });
const Category = z
  .object({
    id: z.string(),
    key: z.string(),
    name: z.string(),
    used_for: z.string(),
    status: z.enum(['Active', 'Hidden']),
    sort: z.number(),
  })
  .meta({ id: 'PostCategory' });
const ReplyVersion = z
  .number()
  .int()
  .min(0)
  .meta({ description: "The comment's `version` you last read; 409 VERSION_CONFLICT if the comment moved on" });
const StaffReply = z.object({
  id: z.string(),
  body: z.string(),
  by: z.string(),
  at: z.string(),
  edited_by: z.string().nullable(),
  edited_at: z.string().nullable(),
});
const StaffComment = z
  .object({
    id: z.string(),
    post_id: z.string(),
    post_title: z.string(),
    author: z.string(),
    body: z.string(),
    status: z.enum(['Visible', 'Hidden']),
    created_at: z.string(),
    moderated_by: z.string().nullable(),
    moderated_at: z.string().nullable(),
    moderation_reason: z.string().nullable(),
    version: z.number().int().meta({ description: 'B14: send it back as `expected_version` when replying; hiding moves it too' }),
    by_lgu: z.boolean().meta({ description: "The LGU's own comment; `author` is the staff member, for staff only" }),
    edited_by: z.string().nullable(),
    edited_at: z.string().nullable(),
    reply: StaffReply.nullable().meta({ description: 'B14: the first of `replies`' }),
    replies: z
      .array(StaffReply)
      .meta({ description: "Every reply by the LGU, oldest first. The names are for staff only; residents see the post's source" }),
  })
  .meta({ id: 'StaffComment' });
const Filters = {
  barangay: z.string().min(1).max(64).optional().meta({ description: 'BL-01: a barangay name, or whole_lgu for posts to the whole LGU' }),
  kind: Kind.optional(),
  category: z.string().min(1).max(64).optional().meta({ description: 'BL-01: a category key (or name), or none for posts without one' }),
};
const Daily = z.array(z.object({ date: z.string(), value: z.number().int() }));
const Figure = z.object({ now: z.number().int().nullable(), then_30d: z.number().int(), daily: Daily, basis: z.string() });
const sourceOf = <T extends z.ZodType>(data: T) =>
  z.object({
    status: z.enum(['available', 'partial', 'denied', 'unavailable']),
    reasons: z.array(z.string()),
    complete: z.boolean(),
    checked_at: z.string(),
    data: data.nullable(),
  });
const BalitaSummary = z
  .object({
    contract: z.literal('balita-summary-v1'),
    generated_at: z.string(),
    timezone: z.literal('Asia/Manila'),
    today: z.string(),
    filters: z.object({ barangay: z.string().nullable(), kind: z.string().nullable(), category: z.string().nullable() }),
    test_data: z.boolean(),
    test_data_reasons: z.array(z.string()),
    published: sourceOf(Figure).meta({
      description: 'Posts live now, at the end of the day 30 days ago, and at the end of each of the last 30 days',
    }),
    drafts: sourceOf(Figure.extend({ scheduled: z.number().int() })).meta({
      description: 'Drafts now (scheduled: those with a schedule), 30 days ago, and per day',
    }),
    comments: sourceOf(z.object({ last_24h: z.number().int(), previous_24h: z.number().int(), daily: Daily, basis: z.string() })).meta({
      description: 'Visible comments on the filtered posts: the last 24 hours, the 24 hours before, and per day',
    }),
    upcoming_events: sourceOf(Figure.extend({ kind_filter_applies: z.literal(false) })).meta({
      description: 'Published events dated that day or later; Barangay and Category apply, Kind does not; denied without Events View',
    }),
    by_category: sourceOf(
      z.array(z.object({ key: z.string().nullable(), name: z.string(), hidden: z.boolean(), count: z.number().int() })),
    ).meta({ description: 'Posts live now per category (key null: No category); Barangay and Kind apply, Category does not' }),
  })
  .meta({ id: 'BalitaSummary' });
const PostBody = z.object({
  allow_comments: z
    .boolean()
    .optional()
    .meta({ description: 'BL-23: residents may comment (default true); on a live post it needs Publish like any live edit' }),
  kind: Kind.optional(),
  title: z.string().trim().min(3).max(200),
  body: z.string().trim().min(1).max(10000),
  official: z.string().max(120).optional().meta({
    description:
      'BE-13: the source residents read (the app shows the official, else the author). Missing, or the signed-in staff member\'s own name: their role\'s office when the LGU lists it, else "Milagros, Masbate LGU". Empty stays empty',
  }),
  author: z.string().max(120).optional().meta({
    description: "BE-13: missing, empty or the signed-in staff member's own name: the official, else the office source as for `official`",
  }),
  barangay: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  media: z
    .array(z.object({ file_id: z.string().min(1), type: z.enum(['image', 'video', 'document']).optional() }))
    .max(10)
    .optional(),
});
const EventBody = z.object({
  title: z.string().trim().min(3).max(200),
  starts_on: Day,
  ends_on: Day.nullable().optional(),
  date_label: z.string().max(60).optional().meta({ description: 'Ignored: the date in words is always made from starts_on and ends_on' }),
  time_label: z.string().max(60).optional(),
  venue: z.string().trim().min(2).max(200),
  where_note: z.string().max(300).nullable().optional(),
  category: z.string().nullable().optional(),
  summary: z.string().max(500).nullable().optional(),
  agenda: z.array(z.string().trim().min(1).max(200)).max(30).optional(),
  image_file_id: z.string().nullable().optional(),
  barangay: z.string().nullable().optional(),
  is_free: z.boolean().optional(),
  ended_detail: z.string().max(300).nullable().optional(),
});
const Deleted = z.object({ deleted: z.literal(true) });
const ReplyParams = Params.extend({ replyId: z.string().min(1) });
const WordsBody = z.object({ body: z.string().trim().min(1, 'Write something').max(1000), expected_version: ReplyVersion });
const VersionQuery = z.object({ expected_version: z.coerce.number().pipe(ReplyVersion) });
const PageQ = { cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(50).optional() };
const Bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const contentRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- public reads (guests read only; a token adds liked/saved/interested)
  app.get(
    '/posts',
    {
      schema: {
        tags,
        operationId: 'listPosts',
        summary: 'Balita feed (published, newest first, cursor-paginated)',
        security: optional,
        description:
          "Items use the app's `Announcement` keys. `media.path` is a stable token-free path (GET /public-files/:id). `barangay` keeps municipal posts plus that barangay's. `saved=true` needs a token.",
        querystring: z.object({
          ...PageQ,
          kind: z.enum([...POST_KINDS, 'Lahat']).optional(),
          category: z.string().optional(),
          barangay: z.string().optional(),
          saved: Bool.optional(),
        }),
        response: { 200: z.object({ items: z.array(Post), next_cursor: z.string().nullable() }), ...errorResponses(400, 401) },
      },
    },
    async (req) => feed(req, req.query),
  );
  app.get(
    '/posts/:id',
    {
      schema: {
        tags,
        operationId: 'getPost',
        summary: 'One published post',
        security: optional,
        params: Params,
        response: { 200: Post, ...errorResponses(401, 404) },
      },
    },
    async (req) => getPost(req, req.params.id),
  );
  app.get(
    '/posts/:id/comments',
    {
      schema: {
        tags,
        operationId: 'listPostComments',
        summary: 'Visible comments, newest first',
        security: optional,
        params: Params,
        querystring: z.object(PageQ),
        response: {
          200: z.object({
            items: z.array(
              Comment.extend({
                mine: z.boolean().meta({
                  description:
                    'The signed-in resident wrote it. BE-13: also true on their own hidden comment (hidden: true, still no author or text), so the app can tell them it was theirs',
                }),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
          ...errorResponses(400, 401, 404),
        },
      },
    },
    async (req) => listComments(req, req.params.id, req.query),
  );
  app.get(
    '/categories',
    {
      schema: {
        tags,
        operationId: 'listCategories',
        summary: 'Active post and event categories',
        response: { 200: z.object({ items: z.array(z.object({ key: z.string(), name: z.string() })) }) },
      },
    },
    async (req) => publicCategories(req.server.deps.store),
  );
  app.get(
    '/events',
    {
      schema: {
        tags,
        operationId: 'listEvents',
        summary: 'Published events (upcoming soonest first, then past)',
        security: optional,
        description:
          "Items use the app's `EventItem` keys. `upcoming` is computed from the dates (Manila day), not a stored flag. `when=week` is Monday–Sunday of the current week.",
        querystring: z.object({
          when: z.enum(['upcoming', 'past', 'week']).optional(),
          category: z.string().optional(),
          barangay: z.string().optional(),
          interested: Bool.optional(),
        }),
        response: { 200: z.object({ items: z.array(Event) }), ...errorResponses(400, 401) },
      },
    },
    async (req) => listEvents(req, req.query),
  );
  app.get(
    '/events/:id',
    {
      schema: {
        tags,
        operationId: 'getEvent',
        summary: 'One published event',
        security: optional,
        params: Params,
        response: { 200: Event, ...errorResponses(401, 404) },
      },
    },
    async (req) => getEvent(req, req.params.id),
  );

  // ---- engagement (registered residents, any tier)
  const toggle = (
    path: string,
    op: string,
    what: string,
    res: z.ZodType,
    fn: (req: Parameters<typeof setLike>[0], id: string, on: boolean) => Promise<unknown>,
  ) => {
    app.post(
      path,
      {
        schema: {
          tags,
          operationId: `${op}On`,
          summary: `${what} (idempotent)`,
          security: bearer,
          params: Params,
          response: { 200: res, ...errorResponses(401, 403, 404, 409) },
        },
      },
      async (req) => fn(req, req.params.id, true) as never,
    );
    app.delete(
      path,
      {
        schema: {
          tags,
          operationId: `${op}Off`,
          summary: `Undo: ${what.toLowerCase()} (idempotent)`,
          security: bearer,
          params: Params,
          response: { 200: res, ...errorResponses(401, 403, 404) },
        },
      },
      async (req) => fn(req, req.params.id, false) as never,
    );
  };
  toggle('/posts/:id/like', 'likePost', 'Like a post', z.object({ liked: z.boolean(), likes: z.number().int() }), setLike);
  toggle('/posts/:id/save', 'savePost', 'Save a post', z.object({ saved: z.boolean() }), setSave);
  toggle(
    '/events/:id/interest',
    'eventInterest',
    'Mark an event Interested',
    z.object({ interested: z.boolean(), interestedCount: z.number().int() }),
    setInterest,
  );
  app.post(
    '/posts/:id/view',
    {
      schema: {
        tags,
        operationId: 'recordPostView',
        summary: 'Count a view (guests count every time; residents once a day)',
        security: optional,
        params: Params,
        response: { 200: z.object({ counted: z.boolean(), viewCount: z.number().int() }), ...errorResponses(401, 404) },
      },
    },
    async (req) => recordView(req, req.params.id),
  );
  app.post(
    '/posts/:id/share',
    {
      schema: {
        tags,
        operationId: 'recordPostShare',
        summary: 'Count a share by the signed-in resident',
        security: bearer,
        params: Params,
        response: { 200: z.object({ shares: z.number().int() }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => recordShare(req, req.params.id),
  );
  app.post(
    '/posts/:id/comments',
    {
      schema: {
        tags,
        operationId: 'addPostComment',
        summary: 'Comment on a post (shown at once; staff can hide it)',
        security: bearer,
        params: Params,
        body: z.object({ body: z.string().max(1000) }),
        response: { 201: Comment.extend({ mine: z.boolean() }), ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (req, reply) => reply.code(201).send(await addComment(req, req.params.id, req.body.body)),
  );
  app.delete(
    '/posts/:id/comments/:commentId',
    {
      schema: {
        tags,
        operationId: 'deleteMyPostComment',
        summary: 'Delete my comment',
        security: bearer,
        params: z.object({ id: z.string().min(1), commentId: z.string().min(1) }),
        response: { 200: Deleted, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => deleteMyComment(req, req.params.id, req.params.commentId),
  );

  // ---- staff: posts
  app.get(
    '/staff/posts',
    {
      schema: {
        tags,
        operationId: 'staffListPosts',
        summary: 'All posts (drafts and archive included)',
        security: bearer,
        querystring: z.object({
          status: Status.optional(),
          q: z.string().max(100).optional(),
          ...Filters,
          sort: z
            .enum(['updated', 'created'])
            .optional()
            .meta({ description: 'Newest first by the last change (default) or by creation (the redesign)' }),
          ...PageQuery,
        }),
        description:
          'BL-01: barangay, kind, category and q filter the list and the status counts alike; counts are per status under the other filters.',
        response: {
          200: z.object({
            items: z.array(StaffPost),
            counts: z.object({ Draft: z.number().int(), Published: z.number().int(), Archived: z.number().int() }),
            total: z.number().int().meta({ description: 'Posts matching every filter, status included' }),
            next_cursor: NextCursor,
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffPosts(req, req.query),
  );
  app.get(
    '/staff/posts/audience',
    {
      schema: {
        tags,
        operationId: 'staffPostAudience',
        summary: 'Who a post for this scope reaches (BL-04; Write)',
        security: bearer,
        querystring: z.object({ barangay: Filters.barangay }),
        description:
          'registered: resident accounts in the barangay (or the whole LGU with no barangay or whole_lgu), blocked ones left out, the same audience the notification fan-out uses. notify_on: those of them with Balita notifications turned on (opt-in).',
        response: {
          200: z.object({
            barangay: z.string().nullable(),
            scope: z.enum(['barangay', 'whole_lgu']),
            registered: z.number().int(),
            notify_on: z.number().int(),
            basis: z.string(),
            notify_basis: z.string(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => postAudience(req, req.query.barangay),
  );
  app.post(
    '/staff/balita/export',
    {
      schema: {
        tags,
        operationId: 'exportBalitaSummary',
        summary: 'The Balita summary report as .pdf, .xlsx or .docx (BL-30, Q-73; Publish; audited)',
        security: bearer,
        description:
          'period: the last 7, 30 (default) or 90 days ending today. include: summary, published, comments, drafts (default all; at least one). prepared_for: free text, at most 120 characters after trimming. No resident names (authors read "Resident"); hidden comments are listed without their text. One audit row per file (balita.export); every refusal is audited too (balita.export_refused).',
        body: z.object({
          format: z.enum(['pdf', 'xlsx', 'docx']),
          period: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
          include: z.array(z.enum(BALITA_INCLUDE)).max(4).optional(),
          prepared_for: z.string().max(200).optional(),
        }),
        response: { 200: z.any().meta({ description: 'The file bytes' }), ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => {
      const r = await balitaExport(req, req.body);
      const type = {
        pdf: 'application/pdf',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }[req.body.format];
      return reply
        .header('content-type', type)
        .header('content-disposition', `attachment; filename="${r.filename}"`)
        .header('x-export-rows', String(r.rows))
        .header('cache-control', 'private, no-store')
        .send(r.bytes);
    },
  );
  app.get(
    '/staff/balita/exports',
    {
      schema: {
        tags,
        operationId: 'listMyBalitaExports',
        summary: 'My last three Balita exports, from the export audit (BL-31 "Recent reports")',
        security: bearer,
        response: {
          200: z.object({
            items: z.array(
              z.object({
                at: z.string(),
                by: z.string(),
                format: z.string().nullable(),
                period_days: z.number().int().nullable(),
                from: z.string().nullable(),
                to: z.string().nullable(),
                prepared_for: z.string().nullable(),
              }),
            ),
          }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => recentBalitaExports(req),
  );
  app.get(
    '/staff/balita/summary',
    {
      schema: {
        tags,
        operationId: 'staffBalitaSummary',
        summary: 'The Balita posts page figure cards (BL-02)',
        security: bearer,
        querystring: z.object(Filters),
        description:
          'Each figure is counted from stored records under the filters; past days are rebuilt from publish times and the archive and delete audit rows. Balita posts View; Upcoming events also needs Events View (denied otherwise).',
        response: { 200: BalitaSummary, ...errorResponses(400, 401, 403) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      return balitaSummary(req, req.query);
    },
  );
  app.get(
    '/staff/posts/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetPost',
        summary: 'One post, drafts and archive included (v1.1.3)',
        security: bearer,
        params: Params,
        response: { 200: StaffPost, ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffGetPost(req, req.params.id),
  );
  app.post(
    '/staff/posts',
    {
      schema: {
        tags,
        operationId: 'createPost',
        summary: 'Write a draft post (Write)',
        security: bearer,
        body: PostBody,
        response: { 201: StaffPost, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createPost(req, req.body)),
  );
  app.patch(
    '/staff/posts/:id',
    {
      schema: {
        tags,
        operationId: 'updatePost',
        summary: 'Edit a post (Write; a live post also needs Publish)',
        security: bearer,
        params: Params,
        body: PostBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: StaffPost, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updatePost(req, req.params.id, req.body),
  );
  app.post(
    '/staff/posts/:id/publish',
    {
      schema: {
        tags,
        operationId: 'publishPost',
        summary: 'Publish a draft (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffPost, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => setPostStatus(req, req.params.id, 'Published', req.query.expected_version),
  );
  app.post(
    '/staff/posts/:id/archive',
    {
      schema: {
        tags,
        operationId: 'archivePost',
        summary: 'Archive a post (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffPost, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => setPostStatus(req, req.params.id, 'Archived', req.query.expected_version),
  );
  app.post(
    '/staff/posts/:id/schedule',
    {
      schema: {
        tags,
        operationId: 'schedulePost',
        summary: 'Schedule a draft to publish at a time (BL-25; Publish)',
        security: bearer,
        params: Params,
        description:
          '10 minutes to 90 days ahead (400 SCHEDULE_TOO_SOON / SCHEDULE_TOO_FAR). A job publishes it then, with published_at = the time and published_by = who scheduled it, and the notifications go out then. Saving the same time again is a no-op.',
        body: z.object({ at: z.iso.datetime({ offset: true }), expected_version: ExpectedVersion }),
        response: { 200: StaffPost, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => schedulePost(req, req.params.id, req.body.at, req.body.expected_version),
  );
  app.delete(
    '/staff/posts/:id/schedule',
    {
      schema: {
        tags,
        operationId: 'unschedulePost',
        summary: 'Cancel a schedule (BL-25; Publish); the post stays a draft',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffPost, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => unschedulePost(req, req.params.id, req.query.expected_version),
  );
  app.delete(
    '/staff/posts/:id',
    {
      schema: {
        tags,
        operationId: 'deletePost',
        summary: 'Delete a draft (Write)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deletePost(req, req.params.id, req.query.expected_version),
  );

  // ---- staff: comments
  app.get(
    '/staff/comments',
    {
      schema: {
        tags,
        operationId: 'staffListComments',
        summary: 'Comments for moderation',
        security: bearer,
        querystring: z.object({
          status: z.enum(['Visible', 'Hidden']).optional(),
          post_id: z.string().optional(),
          since: z.iso.datetime({ offset: true }).optional().meta({ description: 'BL-03: comments created at or after this time' }),
          ...PageQ,
        }),
        description:
          'BL-03: newest first. With limit (at most 50) it pages with a keyset cursor, stable while new comments arrive; without limit every comment is returned, as before.',
        response: {
          200: z.object({
            items: z.array(
              StaffComment.extend({ post_status: Status.nullable().meta({ description: 'The post status (null if the post is gone)' }) }),
            ),
            next_cursor: z.string().nullable(),
            total: z.number().int(),
          }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffComments(req, req.query),
  );
  app.post(
    '/staff/comments/:id/moderate',
    {
      schema: {
        tags,
        operationId: 'moderateComment',
        summary: 'Hide (with a reason) or restore a comment (Publish on Balita posts)',
        security: bearer,
        params: Params,
        body: z.object({ action: z.enum(['hide', 'restore']), reason: z.string().max(300).optional() }),
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => moderateComment(req, req.params.id, req.body),
  );
  app.put(
    '/staff/comments/:id/reply',
    {
      schema: {
        tags,
        operationId: 'replyToComment',
        summary: 'Reply to a comment as the LGU, or edit the reply (Publish on Balita posts)',
        description:
          "B14: from when a comment had one reply; it writes or edits the first (POST /staff/comments/{id}/replies adds more). The app shows it under the comment, from the post's source. The author of the comment is told of the first reply only. The same text again changes nothing. 409: VERSION_CONFLICT, COMMENT_HIDDEN, POST_NOT_PUBLISHED.",
        security: bearer,
        params: Params,
        body: z.object({ body: z.string().trim().min(1, 'Write the reply').max(1000), expected_version: ReplyVersion }),
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => replyToComment(req, req.params.id, req.body),
  );
  app.delete(
    '/staff/comments/:id/reply',
    {
      schema: {
        tags,
        operationId: 'removeCommentReply',
        summary: "Remove the LGU's reply; the comment stays (Publish on Balita posts)",
        description: 'B14: also on a hidden comment and on a post that is no longer in the app. 409 NO_REPLY when there is none.',
        security: bearer,
        params: Params,
        querystring: z.object({ expected_version: z.coerce.number().pipe(ReplyVersion) }),
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => removeCommentReply(req, req.params.id, req.query.expected_version),
  );

  app.post(
    '/staff/comments/:id/replies',
    {
      schema: {
        tags,
        operationId: 'addCommentReply',
        summary: 'Add a reply to a comment as the LGU (Publish on Balita posts)',
        description:
          "A comment takes any number of replies, shown oldest first, from the post's source. The author of the comment is told of each. 409: VERSION_CONFLICT, COMMENT_HIDDEN, POST_NOT_PUBLISHED.",
        security: bearer,
        params: Params,
        body: WordsBody,
        response: { 201: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await addReply(req, req.params.id, req.body)),
  );
  app.put(
    '/staff/comments/:id/replies/:replyId',
    {
      schema: {
        tags,
        operationId: 'editCommentReply',
        summary: "Edit one of the LGU's replies (Publish on Balita posts)",
        security: bearer,
        params: ReplyParams,
        body: WordsBody,
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => editReply(req, req.params.id, req.params.replyId, req.body),
  );
  app.delete(
    '/staff/comments/:id/replies/:replyId',
    {
      schema: {
        tags,
        operationId: 'removeOneCommentReply',
        summary: "Remove one of the LGU's replies; the comment stays (Publish on Balita posts)",
        security: bearer,
        params: ReplyParams,
        querystring: VersionQuery,
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => removeReply(req, req.params.id, req.params.replyId, req.query.expected_version),
  );
  app.post(
    '/staff/posts/:id/comments',
    {
      schema: {
        tags,
        operationId: 'addLguComment',
        summary: 'Comment on a published post as the LGU (Publish on Balita posts)',
        description: "Residents see it from the post's source. 409: POST_NOT_PUBLISHED, COMMENTS_OFF.",
        security: bearer,
        params: Params,
        body: WordsBody.pick({ body: true }),
        response: { 201: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await addLguComment(req, req.params.id, req.body.body)),
  );
  app.put(
    '/staff/comments/:id',
    {
      schema: {
        tags,
        operationId: 'editLguComment',
        summary: "Edit the LGU's own comment (Publish on Balita posts)",
        description: "409 NOT_LGU_COMMENT on a resident's comment.",
        security: bearer,
        params: Params,
        body: WordsBody,
        response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => editLguComment(req, req.params.id, req.body),
  );
  app.delete(
    '/staff/comments/:id',
    {
      schema: {
        tags,
        operationId: 'removeLguComment',
        summary: "Remove the LGU's own comment with its replies (Publish on Balita posts)",
        description: "409 NOT_LGU_COMMENT on a resident's comment: hide it instead.",
        security: bearer,
        params: Params,
        querystring: VersionQuery,
        response: { 200: Deleted, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => removeLguComment(req, req.params.id, req.query.expected_version),
  );

  // ---- staff: events
  app.get(
    '/staff/events',
    {
      schema: {
        tags,
        operationId: 'staffListEvents',
        summary: 'All events',
        security: bearer,
        querystring: z.object({
          status: Status.optional(),
          q: z.string().max(100).optional().meta({ description: 'Words in the title or the venue' }),
          ...PageQuery,
        }),
        response: {
          200: z.object({ items: z.array(StaffEvent.extend({ interested: z.number().int() })), next_cursor: NextCursor }),
          ...errorResponses(400, 401, 403),
        },
      },
    },
    async (req) => staffEvents(req, req.query),
  );
  app.get(
    '/staff/events/:id',
    {
      schema: {
        tags,
        operationId: 'staffGetEvent',
        summary: 'One event, drafts and archive included (v1.1.3)',
        security: bearer,
        params: Params,
        response: { 200: StaffEvent.extend({ interested: z.number().int() }), ...errorResponses(401, 403, 404) },
      },
    },
    async (req) => staffGetEvent(req, req.params.id),
  );
  app.post(
    '/staff/events',
    {
      schema: {
        tags,
        operationId: 'createEvent',
        summary: 'Write a draft event (Write)',
        security: bearer,
        body: EventBody,
        response: { 201: StaffEvent, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createEvent(req, req.body)),
  );
  app.patch(
    '/staff/events/:id',
    {
      schema: {
        tags,
        operationId: 'updateEvent',
        summary: 'Edit an event (Write; a live event also needs Publish)',
        security: bearer,
        params: Params,
        body: EventBody.partial().extend({ expected_version: ExpectedVersion }),
        response: { 200: StaffEvent, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateEvent(req, req.params.id, req.body),
  );
  app.post(
    '/staff/events/:id/publish',
    {
      schema: {
        tags,
        operationId: 'publishEvent',
        summary: 'Publish a draft event (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffEvent, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => setEventStatus(req, req.params.id, 'Published', req.query.expected_version),
  );
  app.post(
    '/staff/events/:id/archive',
    {
      schema: {
        tags,
        operationId: 'archiveEvent',
        summary: 'Archive an event (Publish)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: StaffEvent, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => setEventStatus(req, req.params.id, 'Archived', req.query.expected_version),
  );
  app.delete(
    '/staff/events/:id',
    {
      schema: {
        tags,
        operationId: 'deleteEvent',
        summary: 'Delete a draft event (Write)',
        security: bearer,
        params: Params,
        querystring: ExpectedVersionQuery,
        response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (req) => deleteEvent(req, req.params.id, req.query.expected_version),
  );

  // ---- staff: categories
  app.get(
    '/staff/categories',
    {
      schema: {
        tags,
        operationId: 'staffListCategories',
        summary: 'Categories with usage counts',
        security: bearer,
        response: {
          200: z.object({ items: z.array(Category.extend({ posts: z.number().int(), events: z.number().int() })) }),
          ...errorResponses(401, 403),
        },
      },
    },
    async (req) => staffCategories(req),
  );
  app.post(
    '/staff/categories',
    {
      schema: {
        tags,
        operationId: 'createCategory',
        summary: 'Add a category (Write)',
        security: bearer,
        body: z.object({
          name: z.string().trim().min(2).max(40),
          used_for: z.string().max(120).optional(),
          sort: z.number().int().min(0).max(1000).optional(),
        }),
        response: { 201: Category, ...errorResponses(400, 401, 403, 409) },
      },
    },
    async (req, reply) => reply.code(201).send(await createCategory(req, req.body)),
  );
  app.patch(
    '/staff/categories/:id',
    {
      schema: {
        tags,
        operationId: 'updateCategory',
        summary: 'Rename, hide or reorder a category (Write)',
        security: bearer,
        params: Params,
        body: z.object({
          name: z.string().trim().min(2).max(40).optional(),
          used_for: z.string().max(120).optional(),
          status: z.enum(['Active', 'Hidden']).optional(),
          sort: z.number().int().min(0).max(1000).optional(),
        }),
        response: { 200: Category, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (req) => updateCategory(req, req.params.id, req.body),
  );
};
