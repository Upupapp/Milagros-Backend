/**
 * BE-24 (owner, 19 Nov 2026): a published advisory keeps its approval and its recipients whatever happens to its
 * audiences afterwards (see `applicable` in ./audience.ts). Advisories published before BE-24 have no recipient
 * snapshot, so at boot, once per advisory, this records one from what the publication itself wrote: the resident inbox
 * notices (kind `alert.published`, dedupe key `alert:<id>:<revision>`), one per resident it reached. The fingerprint is
 * the one the advisory was approved with, so none of them reads "unverified" because an audience changed since.
 *
 * Idempotent: an advisory that already has `publication` is skipped, and recipient rows are unique per advisory and
 * resident. Each advisory recorded writes one system audit row (`alert.publication_recorded`).
 */
import { C, type AlertRow } from '../../data/collections.ts';
import type { Clock } from '../../ports/clock.ts';
import type { DataStore, RepositoryFactory } from '../../ports/repository.ts';

export async function recordEarlierPublications(store: DataStore, clock: Clock): Promise<number> {
  const rows = await store.repo(C.alertAdvisories).find({ in: { state: ['Published', 'Withdrawn', 'Superseded'] } });
  let recorded = 0;
  for (const row of rows) {
    if (row.publication || !row.published_at) continue;
    await store.run(async (tx) => {
      const a = await tx.repo(C.alertAdvisories).get(row.id);
      if (!a || a.publication || !a.published_at) return;
      await recordOne(tx, a, a.published_at, clock.now().toISOString());
      recorded++;
    });
  }
  return recorded;
}

async function recordOne(tx: RepositoryFactory, a: AlertRow, publishedAt: string, at: string) {
  const users = new Set<string>();
  for (let revision = 1; revision <= a.content_revision; revision++) {
    const notices = await tx.repo(C.notifications).find({ where: { dedupe_key: `alert:${a.id}:${revision}` } });
    for (const n of notices) if (n.kind === 'alert.published' && n.data['advisory_id'] === a.id) users.add(n.user_id);
  }
  const repo = tx.repo(C.alertRecipients);
  const known = new Set((await repo.find({ where: { advisory_id: a.id } })).map((r) => r.user_id));
  for (const userId of users) {
    if (known.has(userId)) continue;
    // The targeted audiences the resident is (or was) in, for the label they see; the snapshot did not exist then.
    const held = a.content.community_ids.length
      ? await tx.repo(C.alertMemberships).find({ where: { user_id: userId }, in: { community_id: a.content.community_ids } })
      : [];
    await repo.insert({
      advisory_id: a.id,
      content_revision: a.content_revision,
      user_id: userId,
      community_ids: held.map((m) => m.community_id).sort(),
      published_at: publishedAt,
    });
    known.add(userId);
  }
  const publication = {
    audience_fingerprint: a.approval?.audience_fingerprint ?? '',
    recipient_count: known.size,
    captured_at: publishedAt,
    source: 'migrated' as const,
  };
  await tx.repo(C.alertAdvisories).update(a.id, { publication });
  await tx.repo(C.auditLog).insert({
    actor_user_id: null,
    actor_person_id: null,
    actor_name: 'system (BE-24 publication snapshot)',
    viewing_as_person_id: null,
    viewing_as_name: null,
    action: 'alert.publication_recorded',
    entity: 'alert_advisory',
    entity_id: a.id,
    before: null,
    after: { recipient_count: known.size, at },
    request_id: null,
    ip: null,
  });
}
