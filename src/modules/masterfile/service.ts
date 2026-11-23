import type { FastifyRequest } from 'fastify';
import { C, type FileRow, type MasterFileRow, type RequestRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { attachmentCategory } from '../requests/dto.ts';
import { documentTypeFor, isNotResidentUploaded } from './doc-types.ts';

const REUSABLE = ['requirement', 'id_scan'];

/** The mobile MasterFileDocument JSON (attachment in the mobile Attachment shape). */
function toMobileMasterFile(d: MasterFileRow, f: FileRow | null) {
  return {
    id: d.id,
    documentType: d.document_type,
    label: d.label,
    uploadedAt: d.uploaded_at,
    origin: d.origin,
    serviceName: d.service_name,
    attachment: {
      id: d.file_id,
      fileName: f?.original_name ?? `${d.document_type}.${f?.key.split('.').pop() ?? 'bin'}`,
      category: attachmentCategory(f?.mime ?? ''),
      sizeBytes: f?.size ?? 0,
      localPath: null,
      remoteUrl: null,
      addedAt: d.uploaded_at,
      documentTypeLabel: d.label,
    },
  };
}

/** saveOrUpdate: one entry per (account, document type); a newer copy replaces the entry in place (mobile MasterFileService). */
async function saveOrUpdate(
  tx: RepositoryFactory,
  o: {
    account_id: string;
    user_id: string;
    label: string;
    document_type?: string;
    file: FileRow;
    origin: string;
    service_name: string | null;
    at: string;
  },
): Promise<MasterFileRow> {
  const type = o.document_type ?? documentTypeFor(o.label);
  const repo = tx.repo(C.masterFile);
  const existing = await repo.findOne({ account_id: o.account_id, document_type: type });
  const row = { label: o.label, file_id: o.file.id, origin: o.origin, service_name: o.service_name, uploaded_at: o.at };
  if (existing) return existing.file_id === o.file.id ? existing : repo.update(existing.id, row);
  return repo.insert({ account_id: o.account_id, user_id: o.user_id, document_type: type, ...row });
}

/** After a request is filed: the resident's own uploads become their current copy of each document type. */
export async function rememberRequestFiles(tx: RepositoryFactory, r: RequestRow): Promise<number> {
  if (!r.applicant_user_id || !r.applicant_account_id) return 0;
  let n = 0;
  for (const a of r.attachments) {
    if (a.reused || isNotResidentUploaded(a.requirement_label)) continue;
    const file = await tx.repo(C.files).get(a.file_id);
    if (!file || file.deleted_at || file.owner_user_id !== r.applicant_user_id || !REUSABLE.includes(file.purpose)) continue;
    await saveOrUpdate(tx, {
      account_id: r.applicant_account_id,
      user_id: r.applicant_user_id,
      label: a.requirement_label,
      file,
      origin: r.kind === 'dokyu' ? 'Dokyu' : 'Tulong',
      service_name: r.type_name,
      at: a.added_at,
    });
    n++;
  }
  return n;
}

async function loadFile(tx: RepositoryFactory, id: string) {
  return tx.repo(C.files).get(id);
}

export async function myMasterFile(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store } = req.server.deps;
  const rows = (await store.repo(C.masterFile).all({ account_id: account.id })).sort(
    (a, b) => b.uploaded_at.localeCompare(a.uploaded_at) || a.document_type.localeCompare(b.document_type),
  );
  const items = [];
  for (const d of rows) {
    const f = await loadFile(store, d.file_id);
    if (f && !f.deleted_at) items.push(toMobileMasterFile(d, f));
  }
  return { items };
}

export async function addToMasterFile(
  req: FastifyRequest,
  body: {
    file_id: string;
    label: string;
    document_type?: string | undefined;
    origin?: string | undefined;
    service_name?: string | null | undefined;
  },
) {
  const { account, user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  return store.run(async (tx) => {
    const file = await tx.repo(C.files).get(body.file_id);
    if (!file || file.deleted_at || file.owner_user_id !== user.id)
      throw new AppError(400, 'FILE_INVALID', 'Unknown file, or not yours', { field: 'file_id' });
    if (!REUSABLE.includes(file.purpose))
      throw new AppError(400, 'FILE_INVALID', `A ${file.purpose} file cannot go in the master file (upload it with purpose requirement)`, {
        field: 'file_id',
      });
    const at = clock.now().toISOString();
    const doc = await saveOrUpdate(tx, {
      account_id: account.id,
      user_id: user.id,
      label: body.label,
      ...(body.document_type ? { document_type: body.document_type } : {}),
      file,
      origin: body.origin ?? 'Manual',
      service_name: body.service_name ?? null,
      at,
    });
    // A fresh upload belongs to the master file; a file already on a request is only referenced (reuse).
    if (!file.attached_to) await tx.repo(C.files).update(file.id, { attached_to: { entity: 'master_file', entity_id: doc.id } });
    return toMobileMasterFile(doc, file);
  });
}

export async function removeFromMasterFile(req: FastifyRequest, id: string) {
  const { account } = await requireCitizen(req);
  const { store } = req.server.deps;
  return store.run(async (tx) => {
    const d = await tx.repo(C.masterFile).get(id);
    if (!d || d.account_id !== account.id) throw new AppError(404, 'NOT_FOUND', 'No such master file document');
    await tx.repo(C.masterFile).delete(d.id);
    // Requests keep their own copy (mobile: attachments are copies). A file only the master file held becomes an orphan and is cleaned up.
    const f = await tx.repo(C.files).get(d.file_id);
    if (f && f.attached_to?.entity === 'master_file' && f.attached_to.entity_id === d.id) {
      // A request that reused it keeps it alive: the file moves to that request instead of becoming an orphan.
      const user = d.user_id;
      const holder = (await tx.repo(C.requests).all({ applicant_user_id: user })).find((r) =>
        r.attachments.some((a) => a.file_id === f.id),
      );
      await tx.repo(C.files).update(f.id, { attached_to: holder ? { entity: 'request', entity_id: holder.id } : null });
    }
    return { id: d.id, deleted: true as const };
  });
}
