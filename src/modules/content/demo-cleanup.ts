import { C, type PostCommentRow, type PostRow } from '../../data/collections.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';

/**
 * Demo round: removes QA and test leftovers from a live dataset before a demo. Only Balita posts and comments whose
 * title or text look like test records are touched; the seeded sample posts (is_sample) never are. Each removal leaves
 * one system audit row with what was removed. Used by scripts/demo-cleanup.ts (with --dry-run to list only).
 */
export const TEST_PATTERNS: Array<{ why: string; re: RegExp }> = [
  { why: 'starts with "TEST"', re: /^\s*\[?test\b/i },
  { why: 'mentions "side-by-side"', re: /side[\s-]by[\s-]side/i },
  { why: 'mentions "QA"', re: /\bQA\d*\b/ },
  { why: 'mentions a synthetic or dummy record', re: /\b(synthetic|dummy|lorem ipsum)\b/i },
  { why: 'mentions an end-to-end or test run', re: /\b(e2e|test run|smoke test|load test)\b/i },
];
const why = (...texts: Array<string | null | undefined>) => {
  for (const t of texts) if (t) for (const p of TEST_PATTERNS) if (p.re.test(t)) return p.why;
  return null;
};

export interface CleanupItem {
  kind: 'post' | 'comment';
  id: string;
  text: string;
  reason: string;
  post_id: string | null;
  comments?: number;
}

/** What would be removed: test-looking posts (not samples) and test-looking comments on the posts that stay. */
export async function findTestRecords(tx: RepositoryFactory): Promise<CleanupItem[]> {
  const posts = (await tx.repo(C.posts).all()).filter((p) => !p.is_sample);
  const comments = await tx.repo(C.postComments).all();
  const out: CleanupItem[] = [];
  const gone = new Set<string>();
  for (const p of posts.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const reason = why(p.title, p.body);
    if (!reason) continue;
    gone.add(p.id);
    out.push({ kind: 'post', id: p.id, text: p.title, reason, post_id: p.id, comments: comments.filter((c) => c.post_id === p.id).length });
  }
  for (const c of comments.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (gone.has(c.post_id)) continue;
    const reason = why(c.body);
    if (reason) out.push({ kind: 'comment', id: c.id, text: c.body.slice(0, 80), reason, post_id: c.post_id });
  }
  return out;
}

async function audit(tx: RepositoryFactory, action: string, entity: string, id: string, before: unknown, actor: string) {
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: actor,
    viewing_as_person_id: null,
    viewing_as_name: null,
    action,
    entity,
    entity_id: id,
    before,
    after: null,
    request_id: null,
    ip: null,
  });
}
const postCopy = (p: PostRow) => ({
  title: p.title,
  kind: p.kind,
  status: p.status,
  barangay: p.barangay,
  created_by: p.created_by,
  created_at: p.created_at,
  published_at: p.published_at,
});
const commentCopy = (c: PostCommentRow) => ({ post_id: c.post_id, status: c.status, created_at: c.created_at, body_chars: c.body.length });

/** Removes each item in its own unit of work: a post with its comments, likes, saves and views; or one comment. */
export async function removeTestRecords(
  store: DataStore,
  items: CleanupItem[],
  actor = 'system (scripts/demo-cleanup.ts)',
): Promise<number> {
  let n = 0;
  for (const item of items) {
    const done = await store.run(async (tx) => {
      if (item.kind === 'comment') {
        const c = await tx.repo(C.postComments).get(item.id);
        if (!c) return false;
        await tx.repo(C.postComments).delete(c.id);
        await audit(tx, 'demo_cleanup.comment_removed', 'post_comment', c.id, { ...commentCopy(c), reason: item.reason }, actor);
        return true;
      }
      const p = await tx.repo(C.posts).get(item.id);
      if (!p || p.is_sample) return false;
      const children = {
        comments: await tx.repo(C.postComments).all({ post_id: p.id }),
        likes: await tx.repo(C.postLikes).all({ post_id: p.id }),
        saves: await tx.repo(C.postSaves).all({ post_id: p.id }),
        views: await tx.repo(C.postViews).all({ post_id: p.id }),
        viewers: await tx.repo(C.postViewers).all({ post_id: p.id }),
      };
      for (const c of children.comments) await tx.repo(C.postComments).delete(c.id);
      for (const l of children.likes) await tx.repo(C.postLikes).delete(l.id);
      for (const s of children.saves) await tx.repo(C.postSaves).delete(s.id);
      for (const v of children.views) await tx.repo(C.postViews).delete(v.id);
      for (const v of children.viewers) await tx.repo(C.postViewers).delete(v.id);
      for (const m of p.media) if (await tx.repo(C.files).get(m.file_id)) await tx.repo(C.files).update(m.file_id, { attached_to: null });
      await tx.repo(C.posts).delete(p.id);
      await audit(
        tx,
        'demo_cleanup.post_removed',
        'post',
        p.id,
        {
          ...postCopy(p),
          reason: item.reason,
          removed_with_it: { comments: children.comments.length, likes: children.likes.length, saves: children.saves.length },
        },
        actor,
      );
      return true;
    });
    if (done) n++;
  }
  return n;
}
