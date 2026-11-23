import { C } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';

/** True when a public-purpose file is part of something residents can already see. */
export async function isPubliclyVisible(
  tx: RepositoryFactory,
  file: { id: string; attached_to: { entity: string; entity_id: string } | null },
): Promise<boolean> {
  const a = file.attached_to;
  if (!a) return false;
  if (a.entity === 'app_content') {
    const r = await tx.repo(C.appContent).get(a.entity_id);
    return !!r && r.status === 'Live' && r.live?.['photo_file_id'] === file.id;
  }
  if (a.entity === 'post') return (await tx.repo(C.posts).get(a.entity_id))?.status === 'Published';
  if (a.entity === 'event') return (await tx.repo(C.calendarEvents).get(a.entity_id))?.status === 'Published';
  if (a.entity === 'directory_office') return (await tx.repo(C.directoryOffices).get(a.entity_id))?.head_photo_file_id === file.id;
  if (a.entity === 'official') return (await tx.repo(C.officials).get(a.entity_id))?.photo_file_id === file.id;
  if (a.entity === 'branding') {
    const v = (await tx.repo(C.systemSettings).findOne({ key: 'branding' }))?.value as Record<string, unknown> | undefined;
    return !!v && v['seal_approved'] === true && v['seal_file_id'] === file.id;
  }
  return false;
}
