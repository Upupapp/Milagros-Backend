import { isDeepStrictEqual } from 'node:util';
import { definedOnly } from '../../lib/objects.ts';
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { C, type AppContentKind, type AppContentRow, type FilePurpose } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { DataStore, NewRow, RepositoryFactory } from '../../ports/repository.ts';
import { assertCan, assertSub, requireStaff } from '../access/service.ts';
import { appendAudit } from '../audit/audit.ts';
import { assertVersion, markNoChange } from '../audit/no-change.ts';
import { attachFile, signedFileUrl } from '../files/service.ts';
import { checkAspect, PURPOSES } from '../files/purposes.ts';
import { optionalPageAfterId } from '../../lib/pagination.ts';

const TAB = 'app-content';
interface KindSpec {
  sub: string;
  label: string;
  purpose: FilePurpose;
  fixed: boolean;
  keyOf: (data: Record<string, unknown>, existing: number) => string;
}
const KINDS: Record<AppContentKind, KindSpec> = {
  banner: { sub: 'Home banners', label: 'Home banner', purpose: 'banner', fixed: false, keyOf: (_d, n) => String(n + 1) },
  poster: { sub: 'Tab pop-up posters', label: 'Tab poster', purpose: 'poster', fixed: false, keyOf: (d) => String(d['tab']) },
  welcome: { sub: 'Welcome screens', label: 'Welcome screen', purpose: 'welcome_screen', fixed: true, keyOf: (d) => String(d['n']) },
  text: {
    sub: 'App text & labels',
    label: 'App text',
    purpose: 'banner',
    fixed: false,
    keyOf: (d) => `${String(d['where'])}:${String(d['lang'])}`,
  },
};
/**
 * Tabs that may carry a pop-up poster: the app's own keys (milagros_promotion.dart labels, lower-cased by
 * AppContentService.posterFor). Emergency/Sakuna never has one, so nothing covers the 911 line. BE-13 (QA-03 M2): the
 * app has no `services` or `profile` tab, so those are refused (400) and a stored poster for one is never served.
 */
export const POSTER_TABS = ['home', 'balita', 'events', 'dokyu', 'tulong'] as const;
const TAB_KEYS: ReadonlySet<string> = new Set(POSTER_TABS);
/**
 * A poster stored for a tab the app does not have (created before BE-13) is left in storage but never served to the app
 * nor listed for staff; it can still be opened or removed by its id.
 */
const shown = (r: AppContentRow) => r.kind !== 'poster' || TAB_KEYS.has(r.key);
export const LANGS = ['English', 'Filipino', 'Masbateño'] as const;

/** Stable, token-free URL for a published picture (served by GET /public-files/:id). */
export const publicFilePath = (id: string) => `/api/v1/public-files/${id}`;

function publicItem(r: AppContentRow) {
  const live = r.live!;
  const photo = typeof live['photo_file_id'] === 'string' ? (live['photo_file_id'] as string) : null;
  // The order is the row's position (the bundle's order); a `sort` kept in older published data is not sent.
  const { photo_file_id: _p, sort: _s, ...rest } = live;
  return { id: r.id, key: r.key, ...rest, photo_url: photo ? publicFilePath(photo) : null };
}

/** Builds the published bundle the app caches. The ETag is a hash of the bundle, so it only changes on Publish. */
export async function bundle(store: DataStore) {
  const rows = (await store.repo(C.appContent).all())
    .filter((r) => r.status === 'Live' && r.live && shown(r))
    .sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key));
  const of = (k: AppContentKind) => rows.filter((r) => r.kind === k).map(publicItem);
  const texts: Record<string, Record<string, string>> = {};
  for (const r of rows.filter((x) => x.kind === 'text')) {
    const where = String(r.live!['where']);
    (texts[where] ??= {})[String(r.live!['lang'])] = String(r.live!['text']);
  }
  const published_at = rows.reduce<string | null>((m, r) => (r.published_at && (!m || r.published_at > m) ? r.published_at : m), null);
  const brand = ((await store.repo(C.systemSettings).findOne({ key: 'branding' }))?.value ?? null) as Record<string, unknown> | null;
  const branding = brand
    ? {
        app_name: brand['app_name'],
        brand_line: brand['brand_line'],
        primary_color: brand['primary_color'],
        seal_url: brand['seal_approved'] && typeof brand['seal_file_id'] === 'string' ? publicFilePath(brand['seal_file_id']) : null,
      }
    : null;
  const body = { banners: of('banner'), posters: of('poster'), welcome_screens: of('welcome'), texts, branding, published_at };
  const etag = `"${createHash('sha1').update(JSON.stringify(body)).digest('base64url').slice(0, 27)}"`;
  return { body: { version: etag.slice(1, 13), ...body }, etag };
}

// ---------------------------------------------------------------- staff
const photoOf = (data: Record<string, unknown> | null) =>
  data && typeof data['photo_file_id'] === 'string' ? (data['photo_file_id'] as string) : null;
/**
 * v1.1.3 picture links for the portal: the live picture of a live item is its token-free public path (what the app
 * shows); a hidden item's live picture and any draft picture get a short-lived signed URL (FILES_URL_TTL_S), because
 * they are not public until published.
 */
function photos(req: FastifyRequest, r: AppContentRow) {
  const live = photoOf(r.live);
  const draft = photoOf(r.draft);
  const signed = (id: string) => {
    const u = signedFileUrl(req, id);
    return { url: u.url, expires_at: u.expires_at };
  };
  return {
    live: live ? { file_id: live, ...(r.status === 'Live' ? { url: publicFilePath(live), expires_at: null } : signed(live)) } : null,
    draft: draft ? { file_id: draft, ...signed(draft) } : null,
  };
}
/** What staff call the item, for its audit lines: a banner's description, a poster's title, "Welcome screen 2", the text's place. */
function contentName(kind: AppContentKind, key: string, data: Record<string, unknown> | null): string {
  if (kind === 'banner') return String(data?.['alt'] ?? '');
  if (kind === 'poster') return String(data?.['title'] ?? key);
  if (kind === 'welcome') return `${KINDS.welcome.label} ${key}`;
  const [where = '', lang = ''] = key.split(':');
  return `${where.replace(/_/g, ' ')} (${lang})`;
}
export const nameOf = (r: AppContentRow) => contentName(r.kind, r.key, r.draft ?? r.live);
const rowDto = (r: AppContentRow) => ({
  id: r.id,
  kind: r.kind,
  key: r.key,
  live: r.live,
  draft: r.draft,
  status: r.status,
  sort: r.sort,
  has_unpublished: r.draft !== null,
  edited_by: r.edited_by,
  edited_at: r.edited_at,
  published_by: r.published_by,
  published_at: r.published_at,
  version: r.version,
});
const staffDto = (req: FastifyRequest, r: AppContentRow) => ({ ...rowDto(r), photo: r.kind === 'text' ? null : photos(req, r) });
async function staffFor(req: FastifyRequest, kind: AppContentKind, action: 'View' | 'Edit' | 'Publish') {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, TAB, KINDS[kind].sub);
  if (action !== 'View') assertCan(ctx.person, TAB, KINDS[kind].sub, action);
  return ctx;
}
async function rowOf(tx: RepositoryFactory, kind: AppContentKind, id: string) {
  const repo = tx.repo(C.appContent);
  const r = (await repo.get(id)) ?? (await repo.findOne({ kind, key: id }));
  if (!r || r.kind !== kind) throw new AppError(404, 'NOT_FOUND', `No ${KINDS[kind].label.toLowerCase()} "${id}"`);
  return r;
}

export async function listContent(
  req: FastifyRequest,
  kind: AppContentKind,
  q: { limit?: number | undefined; cursor?: string | undefined } = {},
) {
  await staffFor(req, kind, 'View');
  const rows = (await req.server.deps.store.repo(C.appContent).all({ kind })).filter(shown);
  const page = optionalPageAfterId(
    rows.sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key)),
    q.cursor,
    q.limit,
  );
  return { items: page.items.map((r) => staffDto(req, r)), next_cursor: page.next_cursor };
}

/** v1.1.3: one item by id or key (same access as the list). */
export async function getContent(req: FastifyRequest, kind: AppContentKind, id: string) {
  await staffFor(req, kind, 'View');
  return staffDto(req, await rowOf(req.server.deps.store, kind, id));
}

/**
 * Attaches the picture. Any app content purpose is accepted on any kind, as before (a welcome screen may still use a
 * `banner` upload). v1.1.4: a file uploaded under another purpose is checked against the target kind's aspect ratio
 * here (422 IMAGE_ASPECT_RATIO, details.field photo_file_id), since its upload was only checked against its own purpose.
 */
async function attachPhoto(req: FastifyRequest, tx: RepositoryFactory, kind: AppContentKind, rowId: string, data: Record<string, unknown>) {
  const f = data['photo_file_id'];
  if (typeof f !== 'string') return;
  const target = KINDS[kind].purpose;
  const purposes = [...new Set<FilePurpose>([target, 'banner', 'poster'])];
  const file = await attachFile(tx, f, { entity: 'app_content', entity_id: rowId }, { purposes, field: 'photo_file_id' });
  const aspect = PURPOSES[target].aspect;
  if (aspect && kind !== 'text' && file.purpose !== target) {
    checkAspect(aspect, file.width, file.height, req.server.config.IMAGE_ASPECT_TOLERANCE, {
      purpose: target,
      field: 'photo_file_id',
      file_purpose: file.purpose,
    });
  }
}

/** New item: saved as a draft only (Edit); residents see nothing until Publish. */
export async function createContent(req: FastifyRequest, kind: AppContentKind, data: Record<string, unknown>) {
  const ctx = await staffFor(req, kind, 'Edit');
  if (KINDS[kind].fixed) throw new AppError(409, 'FIXED_SET', `${KINDS[kind].label}s are a fixed set; edit them instead`);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const existing = await tx.repo(C.appContent).all({ kind });
    const key = KINDS[kind].keyOf(
      data,
      existing.reduce((m, r) => Math.max(m, Number(r.key) || 0), 0),
    );
    if (existing.some((r) => r.key === key))
      throw new AppError(409, 'DUPLICATE', `A ${KINDS[kind].label.toLowerCase()} for "${key}" exists; edit it instead`);
    const row = await tx.repo(C.appContent).insert({
      kind,
      key,
      live: null,
      draft: data,
      status: 'Draft',
      sort: typeof data['sort'] === 'number' ? (data['sort'] as number) : existing.length,
      edited_by: ctx.actor.name,
      edited_at: clock.now().toISOString(),
      published_by: null,
      published_at: null,
    });
    await attachPhoto(req, tx, kind, row.id, data);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.create`,
      entity: 'app_content',
      entity_id: row.id,
      before: null,
      after: { name: nameOf(row), key, draft: data },
    });
    return staffDto(req, row);
  });
}

/** What an edit cannot change (it is the item's identity), and why, in staff words. */
const FIXED_KEY: Record<Exclude<AppContentKind, 'banner'>, { path: string; message: string }> = {
  poster: { path: '/tab', message: 'A poster stays on its tab. Edit the poster of the other tab instead.' },
  welcome: { path: '/n', message: 'The screen number cannot change. Edit the other screen instead.' },
  text: { path: '/where', message: 'The place and the language cannot change. Add a new text instead.' },
};
/** Edit: changes go to the draft (merged over the current draft or live copy). */
export async function editContent(req: FastifyRequest, kind: AppContentKind, id: string, body: Record<string, unknown>) {
  const ctx = await staffFor(req, kind, 'Edit');
  const { store, clock } = req.server.deps;
  const { expected_version: expected, ...patch } = body;
  return store.run(async (tx) => {
    const r = await rowOf(tx, kind, id);
    assertVersion('app_content', r, expected as number | undefined);
    const base = r.draft ?? r.live ?? {};
    const draft = { ...base, ...definedOnly(patch) };
    if (KINDS[kind].keyOf(draft, 0) !== r.key && kind !== 'banner') {
      const { path, message } = FIXED_KEY[kind];
      throw new AppError(400, 'VALIDATION_FAILED', message, [{ path, message }]);
    }
    // v1.1.2: nothing to change (the draft, or the live copy when there is no draft, already reads like this) → no-op.
    if (isDeepStrictEqual(draft, base)) {
      markNoChange(req);
      return staffDto(req, r);
    }
    await attachPhoto(req, tx, kind, r.id, patch);
    const saved = await tx
      .repo(C.appContent)
      .update(r.id, { draft, edited_by: ctx.actor.name, edited_at: clock.now().toISOString() }, r.version);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.edit`,
      entity: 'app_content',
      entity_id: r.id,
      // The words the edit started from (the live ones when there was no draft), so the history shows old and new.
      before: { name: nameOf(saved), draft: base },
      after: { name: nameOf(saved), draft },
    });
    return staffDto(req, saved);
  });
}

export async function discardDraft(req: FastifyRequest, kind: AppContentKind, id: string, expectedVersion?: number) {
  await staffFor(req, kind, 'Edit');
  return req.server.deps.store.run(async (tx) => {
    const r = await rowOf(tx, kind, id);
    assertVersion('app_content', r, expectedVersion);
    if (!r.draft) throw new AppError(409, 'NO_DRAFT', 'There are no unpublished changes');
    if (!r.live) throw new AppError(409, 'NEVER_PUBLISHED', 'This item was never published; delete it instead');
    const saved = await tx.repo(C.appContent).update(r.id, { draft: null }, r.version);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.discard`,
      entity: 'app_content',
      entity_id: r.id,
      before: { name: nameOf(saved), draft: r.draft },
      after: { name: nameOf(saved), draft: null },
    });
    return staffDto(req, saved);
  });
}

/** Publish: the draft becomes live (or, with no draft, a hidden item is shown again). */
export async function publishContent(req: FastifyRequest, kind: AppContentKind, id: string, expectedVersion?: number) {
  const ctx = await staffFor(req, kind, 'Publish');
  const { store, clock, events } = req.server.deps;
  return store.run(async (tx) => {
    const r = await rowOf(tx, kind, id);
    assertVersion('app_content', r, expectedVersion);
    if (!r.draft && r.status === 'Live') throw new AppError(409, 'NOTHING_TO_PUBLISH', 'There are no unpublished changes');
    const published = r.draft ?? r.live;
    if (!published) throw new AppError(409, 'NOTHING_TO_PUBLISH', 'There is nothing to publish');
    // BE-14: an edited Order (`sort`) is the item's position, applied on Publish: it moves to that place among its kind and
    // the others close up (0-based, clamped). The position is kept on the row only, so no stale copy stays in the data.
    const { sort: wanted, ...live } = published;
    const at = clock.now().toISOString();
    let saved = await tx
      .repo(C.appContent)
      .update(r.id, { live, draft: null, status: 'Live', published_by: ctx.actor.name, published_at: at }, r.version);
    if (typeof wanted === 'number') saved = await placeAt(tx, saved, wanted);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.publish`,
      entity: 'app_content',
      entity_id: r.id,
      before: { name: nameOf(saved), live: r.live, status: r.status, sort: r.sort },
      after: { name: nameOf(saved), live, status: 'Live', sort: saved.sort },
    });
    await events.emit(
      tx,
      { type: 'app_content.published', entity: 'app_content', entity_id: r.id, payload: { kind, key: r.key } },
      { actor_user_id: ctx.user.id, request_id: req.id },
    );
    return staffDto(req, saved);
  });
}

/**
 * Puts the item at `position` (0-based, clamped) among the items of its kind in their current order (sort, then key) and
 * numbers them 0..n-1, so the staff lists and GET /app-content show the same order. Returns the item's saved row.
 */
async function placeAt(tx: RepositoryFactory, row: AppContentRow, position: number): Promise<AppContentRow> {
  const repo = tx.repo(C.appContent);
  const others = (await repo.all({ kind: row.kind }))
    .filter((x) => x.id !== row.id)
    .sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key));
  const order = [...others];
  order.splice(Math.max(0, Math.min(Math.trunc(position), order.length)), 0, row);
  let out = row;
  for (const [i, x] of order.entries()) {
    if (x.sort === i) continue;
    const saved = await repo.update(x.id, { sort: i }, x.version);
    if (x.id === row.id) out = saved;
  }
  return out;
}

/** Hide takes a live item off the app at once (Publish). Show it again with publish. */
export async function hideContent(req: FastifyRequest, kind: AppContentKind, id: string, expectedVersion?: number) {
  await staffFor(req, kind, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const r = await rowOf(tx, kind, id);
    assertVersion('app_content', r, expectedVersion);
    if (KINDS[kind].fixed) throw new AppError(409, 'FIXED_SET', 'Welcome screens are always shown; edit them instead');
    if (r.status !== 'Live') throw new AppError(409, 'NOT_LIVE', 'Only a live item can be hidden');
    const saved = await tx.repo(C.appContent).update(r.id, { status: 'Hidden' }, r.version);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.hide`,
      entity: 'app_content',
      entity_id: r.id,
      before: { name: nameOf(r), status: r.status },
      after: { name: nameOf(r), status: 'Hidden' },
    });
    return staffDto(req, saved);
  });
}

export async function deleteContent(req: FastifyRequest, kind: AppContentKind, id: string, expectedVersion?: number) {
  await staffFor(req, kind, 'Publish');
  return req.server.deps.store.run(async (tx) => {
    const r = await rowOf(tx, kind, id);
    assertVersion('app_content', r, expectedVersion);
    if (KINDS[kind].fixed) throw new AppError(409, 'FIXED_SET', 'Welcome screens cannot be deleted');
    await tx.repo(C.appContent).delete(r.id);
    await appendAudit(tx, req, {
      action: `app_content.${kind}.delete`,
      entity: 'app_content',
      entity_id: r.id,
      before: { name: nameOf(r), ...rowDto(r) },
      after: null,
    });
    return { deleted: true as const };
  });
}

export { isPubliclyVisible } from '../files/visibility.ts';

// ---------------------------------------------------------------- seed (portal App content pages + app milagros_promotion.dart)
const seedRow = (kind: AppContentKind, key: string, sort: number, live: Record<string, unknown>): NewRow<AppContentRow> => ({
  kind,
  key,
  live,
  draft: null,
  status: 'Live',
  sort,
  edited_by: 'Seed',
  edited_at: null,
  published_by: 'Seed',
  published_at: '2026-10-03T00:00:00.000Z',
});
/** The app's bottom bar (mobile CLAUDE.md, "The bottom bar"). BE-13: the seed said "Home, Services, Balita, Events, Profile". */
const BOTTOM_BAR = 'Home, Tulong, Balita, Events, Menu';
const OLD_BOTTOM_BAR = 'Home, Services, Balita, Events, Profile';
const APP_CONTENT_SEED: NewRow<AppContentRow>[] = [
  seedRow('banner', '1', 0, {
    alt: 'The MILAGROS letters landmark',
    caption: 'The MILAGROS letters landmark',
    photo_file_id: null,
    link: null,
  }),
  seedRow('banner', '2', 1, {
    alt: 'Hamos sa Milagros, with the Mayor and the Government Center',
    caption: 'Hamos sa Milagros! with the Mayor',
    photo_file_id: null,
    link: null,
  }),
  seedRow('banner', '3', 2, {
    alt: 'Aerial view of Park Naton and the Municipal Government Center',
    caption: 'Park Naton and the Municipal Government Center',
    photo_file_id: null,
    link: null,
  }),
  seedRow('poster', 'home', 0, {
    tab: 'home',
    caption: 'PARK NATON · MUNICIPAL GOVERNMENT CENTER',
    title: 'Tuloy po kayo, ka-Milagros!',
    subtitle: '',
    chips: [],
    tagline: '',
    audience: 'everyone',
    photo_file_id: null,
  }),
  seedRow('poster', 'balita', 1, {
    tab: 'balita',
    caption: 'MUNICIPAL GOVERNMENT CENTER · BACOLOD',
    title: 'Balita: Kuwento ng bayan',
    subtitle: 'Mga anunsiyo, paalala at kuwento ng ating komunidad, maagang alam.',
    chips: ['Anunsiyo', 'Paalala', 'Kaganapan', 'Programa'],
    tagline: 'Tamang balita, maagang alam.',
    audience: 'everyone',
    photo_file_id: null,
  }),
  seedRow('poster', 'events', 2, {
    tab: 'events',
    caption: 'PAGDANGAN FESTIVAL · MILAGROS BOULEVARD',
    title: 'Events: Kulay. Saya. Sama-sama!',
    subtitle: 'Mula Pagdangan Festival hanggang sa mga pagtitipon ng komunidad. Hamos sa Milagros!',
    chips: ['Pista', 'Kultura', 'Komunidad', 'Kalendaryo'],
    tagline: 'May okasyon? Nandito ang updates.',
    audience: 'everyone',
    photo_file_id: null,
  }),
  seedRow('poster', 'dokyu', 3, {
    tab: 'dokyu',
    caption: 'MUNICIPAL GOVERNMENT CENTER',
    title: 'Dokyu: Dokumento, mas madali',
    subtitle: 'Mag-request ng dokumento nang hindi na pumipila nang paulit-ulit.',
    chips: ['Clearance', 'Certificates', 'Permits', 'Iba pa'],
    tagline: 'Request online. Sundan ang status.',
    audience: 'verified',
    photo_file_id: null,
  }),
  seedRow('poster', 'tulong', 4, {
    tab: 'tulong',
    caption: 'BRGY. MAGSALANGI COAST',
    title: 'Tulong: May kasama ka',
    subtitle: 'Ayuda, kalusugan at serbisyong panlipunan ng Munisipalidad. Alamin ang kailangan.',
    chips: ['Ayuda', 'Kalusugan', 'Social', 'Gabay'],
    tagline: 'Kapag kailangan ng tulong, nandito kami.',
    audience: 'verified',
    photo_file_id: null,
  }),
  seedRow('welcome', '1', 0, { n: 1, line_a: 'One Town. One Heart.', line_b: 'One Milagros.', photo_file_id: null }),
  seedRow('welcome', '2', 1, { n: 2, line_a: 'Serbisyo sa isang tap.', line_b: 'Pwede na sa Milagros.', photo_file_id: null }),
  seedRow('welcome', '3', 2, { n: 3, line_a: 'Urupod kita mabangon.', line_b: 'Together, we rise.', photo_file_id: null }),
  seedRow('text', 'app_name:English', 0, { where: 'app_name', lang: 'English', text: 'Milagros' }),
  seedRow('text', 'welcome_2_line_b:Filipino', 1, { where: 'welcome_2_line_b', lang: 'Filipino', text: 'Pwede na sa Milagros.' }),
  seedRow('text', 'home_banner_2:Masbateño', 2, { where: 'home_banner_2', lang: 'Masbateño', text: 'Hamos sa Milagros!' }),
  seedRow('text', 'bottom_bar:English', 3, { where: 'bottom_bar', lang: 'English', text: BOTTOM_BAR }),
  seedRow('text', 'emergency_strip:English', 4, {
    where: 'emergency_strip',
    lang: 'English',
    text: 'In a life-threatening emergency, call 911 or MDRRMO directly',
  }),
  seedRow('text', 'brand_line:Filipino', 5, { where: 'brand_line', lang: 'Filipino', text: 'Munisipalidad ng Milagros, Masbate' }),
];
/** Seeds only an empty collection, so staff edits survive restarts. */
export async function seedAppContent(store: DataStore) {
  return store.run(async (tx) => {
    if ((await tx.repo(C.appContent).count()) > 0) {
      // BE-13: an untouched seeded bottom-bar text (never edited, no draft) gets the app's real tab names.
      const bar = await tx.repo(C.appContent).findOne({ kind: 'text', key: 'bottom_bar:English' });
      if (bar && bar.edited_by === 'Seed' && !bar.draft && bar.live?.['text'] === OLD_BOTTOM_BAR)
        await tx.repo(C.appContent).update(bar.id, { live: { ...bar.live, text: BOTTOM_BAR } }, bar.version);
      return { inserted: 0 };
    }
    for (const r of APP_CONTENT_SEED) await tx.repo(C.appContent).insert(structuredClone(r));
    return { inserted: APP_CONTENT_SEED.length };
  });
}
