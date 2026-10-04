import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponses } from '../../lib/errors.ts';
import { ExpectedVersion, ExpectedVersionQuery, NextCursor, PageQuery } from '../../lib/http-schemas.ts';
import {
  addComment, createCategory, createEvent, createPost, deleteEvent, deleteMyComment, deletePost, feed, getEvent, getPost, listComments, listEvents, moderateComment,
  POST_KINDS, publicCategories, recordView, setEventStatus, setInterest, setLike, setPostStatus, setSave, staffCategories, staffComments, staffEvents, staffPosts,
  staffGetEvent, staffGetPost, updateCategory, updateEvent, updatePost,
} from './service.ts';

const bearer = [{ bearerAuth: [] }];
const optional: Array<Record<string, string[]>> = [{}, { bearerAuth: [] }];
const tags = ['balita'];
const Params = z.object({ id: z.string().min(1) });
const Status = z.enum(['Draft', 'Published', 'Archived']);
const Kind = z.enum(POST_KINDS);
const Day = z.iso.date();
const Comment = z.object({ id: z.string(), author: z.string(), body: z.string(), time: z.string() });
const Post = z.object({
  id: z.string(), official: z.string(), author: z.string(), barangay: z.string().nullable(), title: z.string(), kind: Kind, body: z.string(), time: z.string(),
  media: z.object({ path: z.string(), type: z.enum(['image', 'video']), isAsset: z.boolean(), fileName: z.string().nullable() }).nullable(),
  gallery: z.array(z.object({ path: z.string(), type: z.enum(['image', 'video']) })),
  likes: z.number().int(), liked: z.boolean(), shares: z.number().int(), viewCount: z.number().int(), sample: z.boolean(), commentTotal: z.number().int(), comments: z.array(Comment),
  category: z.string().nullable(), saved: z.boolean(), publishedAt: z.string().nullable(),
}).meta({ id: 'Post' });
const Event = z.object({
  id: z.string(), title: z.string(), date: z.string(), time: z.string(), venue: z.string(), imagePath: z.string().nullable(), category: z.string().nullable(), summary: z.string().nullable(),
  agenda: z.array(z.string()), whereNote: z.string().nullable(), endedDetail: z.string().nullable(), upcoming: z.boolean(), isFree: z.boolean(), barangay: z.string().nullable(),
  startsOn: z.string(), endsOn: z.string().nullable(), sample: z.boolean(), interestedCount: z.number().int(), interested: z.boolean(),
}).meta({ id: 'Event' });
const StaffPost = z.object({
  id: z.string(), kind: Kind, title: z.string(), body: z.string(), official: z.string(), author: z.string(), barangay: z.string().nullable(), category: z.string().nullable(),
  media: z.array(z.object({ file_id: z.string(), type: z.enum(['image', 'video']) })), status: Status, published_at: z.string().nullable(), published_by: z.string().nullable(),
  created_by: z.string(), is_sample: z.boolean(), created_at: z.string(), updated_at: z.string(), version: z.number().int(),
}).meta({ id: 'StaffPost' });
const StaffEvent = z.object({
  id: z.string(), title: z.string(), starts_on: z.string(), ends_on: z.string().nullable(), date_label: z.string(), time_label: z.string(), venue: z.string(), where_note: z.string().nullable(),
  category: z.string().nullable(), summary: z.string().nullable(), agenda: z.array(z.string()), image_file_id: z.string().nullable(), barangay: z.string().nullable(), is_free: z.boolean(),
  ended_detail: z.string().nullable(), status: Status, published_at: z.string().nullable(), published_by: z.string().nullable(), created_by: z.string(), is_sample: z.boolean(),
  created_at: z.string(), updated_at: z.string(), version: z.number().int(),
}).meta({ id: 'StaffEvent' });
const Category = z.object({ id: z.string(), key: z.string(), name: z.string(), used_for: z.string(), status: z.enum(['Active', 'Hidden']), sort: z.number() }).meta({ id: 'PostCategory' });
const StaffComment = z.object({
  id: z.string(), post_id: z.string(), post_title: z.string(), author: z.string(), body: z.string(), status: z.enum(['Visible', 'Hidden']), created_at: z.string(),
  moderated_by: z.string().nullable(), moderated_at: z.string().nullable(), moderation_reason: z.string().nullable(),
}).meta({ id: 'StaffComment' });
const PostBody = z.object({
  kind: Kind.optional(), title: z.string().trim().min(3).max(200), body: z.string().trim().min(1).max(10000), official: z.string().max(120).optional(), author: z.string().max(120).optional(),
  barangay: z.string().nullable().optional(), category: z.string().nullable().optional(), media: z.array(z.object({ file_id: z.string().min(1), type: z.enum(['image', 'video']).optional() })).max(10).optional(),
});
const EventBody = z.object({
  title: z.string().trim().min(3).max(200), starts_on: Day, ends_on: Day.nullable().optional(), date_label: z.string().max(60).optional(), time_label: z.string().max(60).optional(),
  venue: z.string().trim().min(2).max(200), where_note: z.string().max(300).nullable().optional(), category: z.string().nullable().optional(), summary: z.string().max(500).nullable().optional(),
  agenda: z.array(z.string().trim().min(1).max(200)).max(30).optional(), image_file_id: z.string().nullable().optional(), barangay: z.string().nullable().optional(), is_free: z.boolean().optional(),
  ended_detail: z.string().max(300).nullable().optional(),
});
const Deleted = z.object({ deleted: z.literal(true) });
const PageQ = { cursor: z.string().max(400).optional(), limit: z.coerce.number().int().min(1).max(50).optional() };
const Bool = z.enum(['true', 'false']).transform((v) => v === 'true');

export const contentRoutes: FastifyPluginAsyncZod = async (app) => {
  // ---- public reads (guests read only; a token adds liked/saved/interested)
  app.get('/posts', {
    schema: {
      tags, operationId: 'listPosts', summary: 'Balita feed (published, newest first, cursor-paginated)', security: optional,
      description: 'Items use the app\'s `Announcement` keys. `media.path` is a stable token-free path (GET /public-files/:id). `barangay` keeps municipal posts plus that barangay\'s. `saved=true` needs a token.',
      querystring: z.object({ ...PageQ, kind: z.enum([...POST_KINDS, 'Lahat']).optional(), category: z.string().optional(), barangay: z.string().optional(), saved: Bool.optional() }),
      response: { 200: z.object({ items: z.array(Post), next_cursor: z.string().nullable() }), ...errorResponses(400, 401) },
    },
  }, async (req) => feed(req, req.query));
  app.get('/posts/:id', { schema: { tags, operationId: 'getPost', summary: 'One published post', security: optional, params: Params, response: { 200: Post, ...errorResponses(401, 404) } } }, async (req) => getPost(req, req.params.id));
  app.get('/posts/:id/comments', {
    schema: {
      tags, operationId: 'listPostComments', summary: 'Visible comments, newest first', security: optional, params: Params, querystring: z.object(PageQ),
      response: { 200: z.object({ items: z.array(Comment.extend({ mine: z.boolean() })), next_cursor: z.string().nullable() }), ...errorResponses(400, 401, 404) },
    },
  }, async (req) => listComments(req, req.params.id, req.query));
  app.get('/categories', { schema: { tags, operationId: 'listCategories', summary: 'Active post and event categories', response: { 200: z.object({ items: z.array(z.object({ key: z.string(), name: z.string() })) }) } } }, async (req) => publicCategories(req.server.deps.store));
  app.get('/events', {
    schema: {
      tags, operationId: 'listEvents', summary: 'Published events (upcoming soonest first, then past)', security: optional,
      description: 'Items use the app\'s `EventItem` keys. `upcoming` is computed from the dates (Manila day), not a stored flag. `when=week` is Monday–Sunday of the current week.',
      querystring: z.object({ when: z.enum(['upcoming', 'past', 'week']).optional(), category: z.string().optional(), barangay: z.string().optional(), interested: Bool.optional() }),
      response: { 200: z.object({ items: z.array(Event) }), ...errorResponses(400, 401) },
    },
  }, async (req) => listEvents(req, req.query));
  app.get('/events/:id', { schema: { tags, operationId: 'getEvent', summary: 'One published event', security: optional, params: Params, response: { 200: Event, ...errorResponses(401, 404) } } }, async (req) => getEvent(req, req.params.id));

  // ---- engagement (registered residents, any tier)
  const toggle = (path: string, op: string, what: string, res: z.ZodType, fn: (req: Parameters<typeof setLike>[0], id: string, on: boolean) => Promise<unknown>) => {
    app.post(path, { schema: { tags, operationId: `${op}On`, summary: `${what} (idempotent)`, security: bearer, params: Params, response: { 200: res, ...errorResponses(401, 403, 404, 409) } } }, async (req) => fn(req, req.params.id, true) as never);
    app.delete(path, { schema: { tags, operationId: `${op}Off`, summary: `Undo: ${what.toLowerCase()} (idempotent)`, security: bearer, params: Params, response: { 200: res, ...errorResponses(401, 403, 404) } } }, async (req) => fn(req, req.params.id, false) as never);
  };
  toggle('/posts/:id/like', 'likePost', 'Like a post', z.object({ liked: z.boolean(), likes: z.number().int() }), setLike);
  toggle('/posts/:id/save', 'savePost', 'Save a post', z.object({ saved: z.boolean() }), setSave);
  toggle('/events/:id/interest', 'eventInterest', 'Mark an event Interested', z.object({ interested: z.boolean(), interestedCount: z.number().int() }), setInterest);
  app.post('/posts/:id/view', {
    schema: { tags, operationId: 'recordPostView', summary: 'Count a view (guests count every time; residents once a day)', security: optional, params: Params, response: { 200: z.object({ counted: z.boolean(), viewCount: z.number().int() }), ...errorResponses(401, 404) } },
  }, async (req) => recordView(req, req.params.id));
  app.post('/posts/:id/comments', {
    schema: { tags, operationId: 'addPostComment', summary: 'Comment on a post (shown at once; staff can hide it)', security: bearer, params: Params, body: z.object({ body: z.string().max(1000) }), response: { 201: Comment.extend({ mine: z.boolean() }), ...errorResponses(400, 401, 403, 404) } },
  }, async (req, reply) => reply.code(201).send(await addComment(req, req.params.id, req.body.body)));
  app.delete('/posts/:id/comments/:commentId', {
    schema: { tags, operationId: 'deleteMyPostComment', summary: 'Delete my comment', security: bearer, params: z.object({ id: z.string().min(1), commentId: z.string().min(1) }), response: { 200: Deleted, ...errorResponses(401, 403, 404) } },
  }, async (req) => deleteMyComment(req, req.params.id, req.params.commentId));

  // ---- staff: posts
  app.get('/staff/posts', {
    schema: { tags, operationId: 'staffListPosts', summary: 'All posts (drafts and archive included)', security: bearer, querystring: z.object({ status: Status.optional(), q: z.string().max(100).optional(), ...PageQuery }),
      response: { 200: z.object({ items: z.array(StaffPost), counts: z.object({ Draft: z.number().int(), Published: z.number().int(), Archived: z.number().int() }), next_cursor: NextCursor }), ...errorResponses(400, 401, 403) } },
  }, async (req) => staffPosts(req, req.query));
  app.get('/staff/posts/:id', { schema: { tags, operationId: 'staffGetPost', summary: 'One post, drafts and archive included (v1.1.3)', security: bearer, params: Params, response: { 200: StaffPost, ...errorResponses(401, 403, 404) } } }, async (req) => staffGetPost(req, req.params.id));
  app.post('/staff/posts', { schema: { tags, operationId: 'createPost', summary: 'Write a draft post (Write)', security: bearer, body: PostBody, response: { 201: StaffPost, ...errorResponses(400, 401, 403, 409) } } }, async (req, reply) => reply.code(201).send(await createPost(req, req.body)));
  app.patch('/staff/posts/:id', { schema: { tags, operationId: 'updatePost', summary: 'Edit a post (Write; a live post also needs Publish)', security: bearer, params: Params, body: PostBody.partial().extend({ expected_version: ExpectedVersion }), response: { 200: StaffPost, ...errorResponses(400, 401, 403, 404, 409) } } }, async (req) => updatePost(req, req.params.id, req.body));
  app.post('/staff/posts/:id/publish', { schema: { tags, operationId: 'publishPost', summary: 'Publish a draft (Publish)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: StaffPost, ...errorResponses(401, 403, 404, 409) } } }, async (req) => setPostStatus(req, req.params.id, 'Published', req.query.expected_version));
  app.post('/staff/posts/:id/archive', { schema: { tags, operationId: 'archivePost', summary: 'Archive a post (Publish)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: StaffPost, ...errorResponses(401, 403, 404, 409) } } }, async (req) => setPostStatus(req, req.params.id, 'Archived', req.query.expected_version));
  app.delete('/staff/posts/:id', { schema: { tags, operationId: 'deletePost', summary: 'Delete a draft (Write)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) } } }, async (req) => deletePost(req, req.params.id, req.query.expected_version));

  // ---- staff: comments
  app.get('/staff/comments', {
    schema: { tags, operationId: 'staffListComments', summary: 'Comments for moderation', security: bearer, querystring: z.object({ status: z.enum(['Visible', 'Hidden']).optional(), post_id: z.string().optional() }), response: { 200: z.object({ items: z.array(StaffComment) }), ...errorResponses(401, 403) } },
  }, async (req) => staffComments(req, req.query));
  app.post('/staff/comments/:id/moderate', {
    schema: { tags, operationId: 'moderateComment', summary: 'Hide (with a reason) or restore a comment (Publish on Balita posts)', security: bearer, params: Params, body: z.object({ action: z.enum(['hide', 'restore']), reason: z.string().max(300).optional() }), response: { 200: StaffComment, ...errorResponses(400, 401, 403, 404, 409) } },
  }, async (req) => moderateComment(req, req.params.id, req.body));

  // ---- staff: events
  app.get('/staff/events', {
    schema: { tags, operationId: 'staffListEvents', summary: 'All events', security: bearer, querystring: z.object({ status: Status.optional(), ...PageQuery }), response: { 200: z.object({ items: z.array(StaffEvent.extend({ interested: z.number().int() })), next_cursor: NextCursor }), ...errorResponses(400, 401, 403) } },
  }, async (req) => staffEvents(req, req.query));
  app.get('/staff/events/:id', { schema: { tags, operationId: 'staffGetEvent', summary: 'One event, drafts and archive included (v1.1.3)', security: bearer, params: Params, response: { 200: StaffEvent.extend({ interested: z.number().int() }), ...errorResponses(401, 403, 404) } } }, async (req) => staffGetEvent(req, req.params.id));
  app.post('/staff/events', { schema: { tags, operationId: 'createEvent', summary: 'Write a draft event (Write)', security: bearer, body: EventBody, response: { 201: StaffEvent, ...errorResponses(400, 401, 403, 409) } } }, async (req, reply) => reply.code(201).send(await createEvent(req, req.body)));
  app.patch('/staff/events/:id', { schema: { tags, operationId: 'updateEvent', summary: 'Edit an event (Write; a live event also needs Publish)', security: bearer, params: Params, body: EventBody.partial().extend({ expected_version: ExpectedVersion }), response: { 200: StaffEvent, ...errorResponses(400, 401, 403, 404, 409) } } }, async (req) => updateEvent(req, req.params.id, req.body));
  app.post('/staff/events/:id/publish', { schema: { tags, operationId: 'publishEvent', summary: 'Publish a draft event (Publish)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: StaffEvent, ...errorResponses(401, 403, 404, 409) } } }, async (req) => setEventStatus(req, req.params.id, 'Published', req.query.expected_version));
  app.post('/staff/events/:id/archive', { schema: { tags, operationId: 'archiveEvent', summary: 'Archive an event (Publish)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: StaffEvent, ...errorResponses(401, 403, 404, 409) } } }, async (req) => setEventStatus(req, req.params.id, 'Archived', req.query.expected_version));
  app.delete('/staff/events/:id', { schema: { tags, operationId: 'deleteEvent', summary: 'Delete a draft event (Write)', security: bearer, params: Params, querystring: ExpectedVersionQuery, response: { 200: Deleted, ...errorResponses(401, 403, 404, 409) } } }, async (req) => deleteEvent(req, req.params.id, req.query.expected_version));

  // ---- staff: categories
  app.get('/staff/categories', { schema: { tags, operationId: 'staffListCategories', summary: 'Categories with usage counts', security: bearer, response: { 200: z.object({ items: z.array(Category.extend({ posts: z.number().int(), events: z.number().int() })) }), ...errorResponses(401, 403) } } }, async (req) => staffCategories(req));
  app.post('/staff/categories', { schema: { tags, operationId: 'createCategory', summary: 'Add a category (Write)', security: bearer, body: z.object({ name: z.string().trim().min(2).max(40), used_for: z.string().max(120).optional(), sort: z.number().int().min(0).max(1000).optional() }), response: { 201: Category, ...errorResponses(400, 401, 403, 409) } } }, async (req, reply) => reply.code(201).send(await createCategory(req, req.body)));
  app.patch('/staff/categories/:id', { schema: { tags, operationId: 'updateCategory', summary: 'Rename, hide or reorder a category (Write)', security: bearer, params: Params, body: z.object({ name: z.string().trim().min(2).max(40).optional(), used_for: z.string().max(120).optional(), status: z.enum(['Active', 'Hidden']).optional(), sort: z.number().int().min(0).max(1000).optional() }), response: { 200: Category, ...errorResponses(400, 401, 403, 404) } } }, async (req) => updateCategory(req, req.params.id, req.body));
};
