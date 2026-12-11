import type { FastifyRequest } from 'fastify';
import { C, type SignatureRow, type WalletIdRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { requireCitizen } from '../../plugins/auth.ts';
import { can } from '../access/engine.ts';
import { assertSub, requireStaff, scopeList } from '../access/service.ts';
import { manilaDate } from '../../lib/time.ts';
import { attachFile, removeStoredObjects } from '../files/service.ts';
import { fullName } from '../../lib/format-name.ts';

/** The app's 14 wallet types (models/government_id_type.dart) and the portal item each is granted on. */
const WALLET_TYPES: Record<string, { label: string; item: string }> = {
  philsys: { label: 'PhilSys National ID', item: 'PhilSys' },
  drivers_license: { label: "Driver's License", item: "Driver's License" },
  philhealth: { label: 'PhilHealth ID', item: 'PhilHealth' },
  tin: { label: 'TIN ID', item: 'TIN' },
  prc: { label: 'PRC ID', item: 'PRC' },
  senior: { label: 'Senior Citizen ID', item: 'Senior Citizen' },
  pwd: { label: 'PWD ID', item: 'PWD' },
  nbi: { label: 'NBI Clearance', item: 'NBI Clearance' },
  umid: { label: 'UMID', item: 'UMID' },
  sss: { label: 'SSS ID', item: 'SSS' },
  pagibig: { label: 'Pag-IBIG ID', item: 'Pag-IBIG' },
  passport: { label: 'Passport', item: 'Passport' },
  postal: { label: 'Postal ID', item: 'Postal' },
  voters: { label: "Voter's ID", item: "Voter's" },
};

const normNumber = (s: string) => s.toUpperCase().replace(/[\s-]/g, '');
const masked = (last4: string) => `•••• ${last4}`;

interface WalletInput {
  type_key?: string | undefined;
  id_number?: string | undefined;
  name_on_id?: string | undefined;
  expires_on?: string | null | undefined;
  front_file_id?: string | null | undefined;
  back_file_id?: string | null | undefined;
  primary?: boolean | undefined;
  holder?: Record<string, string | null> | undefined;
  extra?: Record<string, string> | undefined;
}

/** The mobile WalletId JSON (camelCase) plus server fields. The owner sees the full number; photos come through /files/{id}. */
function walletDto(w: WalletIdRow, number: string) {
  return {
    id: w.id,
    typeKey: w.type_key,
    idNumber: number,
    nameOnId: w.name_on_id,
    expiresOn: w.expires_on,
    frontPhoto: null,
    backPhoto: null,
    addedAt: w.created_at,
    primary: w.primary,
    holder: w.holder,
    extra: w.extra,
    label: WALLET_TYPES[w.type_key]!.label,
    last4: w.last4,
    front_file_id: w.front_file_id,
    back_file_id: w.back_file_id,
    verified: false as const,
  };
}

async function myWalletRow(tx: RepositoryFactory, accountId: string, id: string) {
  const w = await tx.repo(C.walletIds).get(id);
  if (!w || w.account_id !== accountId) throw new AppError(404, 'NOT_FOUND', `No wallet ID "${id}"`);
  return w;
}

/** Marks replaced/removed photo files deleted; the caller removes the objects after commit. */
async function dropFiles(tx: RepositoryFactory, ids: (string | null)[], at: string): Promise<string[]> {
  const keys: string[] = [];
  for (const id of ids) {
    if (!id) continue;
    const f = await tx.repo(C.files).get(id);
    if (f && !f.deleted_at) {
      await tx.repo(C.files).update(f.id, { deleted_at: at });
      keys.push(f.key);
    }
  }
  return keys;
}

export async function myWallet(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store, cipher } = req.server.deps;
  const rows = await store.repo(C.walletIds).all({ account_id: account.id });
  rows.sort((a, b) => Number(b.primary) - Number(a.primary) || a.created_at.localeCompare(b.created_at));
  return { items: rows.map((w) => walletDto(w, cipher.decrypt(w.id_number_enc))) };
}

async function attachPhotos(tx: RepositoryFactory, w: { id: string }, userId: string, body: WalletInput) {
  if (body.front_file_id)
    await attachFile(
      tx,
      body.front_file_id,
      { entity: 'wallet_id', entity_id: w.id },
      { purposes: ['wallet_front'], ownerUserId: userId, field: 'front_file_id' },
    );
  if (body.back_file_id)
    await attachFile(
      tx,
      body.back_file_id,
      { entity: 'wallet_id', entity_id: w.id },
      { purposes: ['wallet_back'], ownerUserId: userId, field: 'back_file_id' },
    );
}

export async function addWalletId(req: FastifyRequest, body: WalletInput & { type_key: string; id_number: string; name_on_id: string }) {
  const { account, user } = await requireCitizen(req);
  const { store, cipher } = req.server.deps;
  if (!WALLET_TYPES[body.type_key])
    throw new AppError(400, 'UNKNOWN_ID_TYPE', `Unknown ID type "${body.type_key}"`, { types: Object.keys(WALLET_TYPES) });
  const number = normNumber(body.id_number);
  if (!/^[A-Z0-9]{4,30}$/.test(number))
    throw new AppError(400, 'ID_NUMBER_INVALID', 'Enter the ID number as printed (4–30 letters or digits)', { field: 'id_number' });
  return store.run(async (tx) => {
    const repo = tx.repo(C.walletIds);
    if (await repo.findOne({ account_id: account.id, type_key: body.type_key }))
      throw new AppError(
        409,
        'WALLET_TYPE_EXISTS',
        `You already added a ${WALLET_TYPES[body.type_key]!.label}. Edit or remove it instead.`,
      );
    const others = await repo.all({ account_id: account.id });
    const primary = others.length === 0 || body.primary === true;
    if (primary) for (const o of others.filter((x) => x.primary)) await repo.update(o.id, { primary: false });
    const w = await repo.insert({
      account_id: account.id,
      user_id: user.id,
      barangay: account.barangay,
      type_key: body.type_key,
      id_number_enc: cipher.encrypt(number),
      last4: number.slice(-4),
      name_on_id: body.name_on_id.trim(),
      expires_on: body.expires_on ?? null,
      front_file_id: body.front_file_id ?? null,
      back_file_id: body.back_file_id ?? null,
      primary,
      holder: body.holder ?? {},
      extra: body.extra ?? {},
    });
    await attachPhotos(tx, w, user.id, body);
    return walletDto(w, number);
  });
}

export async function updateWalletId(req: FastifyRequest, id: string, body: WalletInput) {
  const { account, user } = await requireCitizen(req);
  const { store, cipher, clock } = req.server.deps;
  const { dto, keys } = await store.run(async (tx) => {
    const w = await myWalletRow(tx, account.id, id);
    const repo = tx.repo(C.walletIds);
    const patch: Partial<WalletIdRow> = {};
    let number = cipher.decrypt(w.id_number_enc);
    if (body.id_number !== undefined) {
      number = normNumber(body.id_number);
      if (!/^[A-Z0-9]{4,30}$/.test(number))
        throw new AppError(400, 'ID_NUMBER_INVALID', 'Enter the ID number as printed (4–30 letters or digits)', { field: 'id_number' });
      Object.assign(patch, { id_number_enc: cipher.encrypt(number), last4: number.slice(-4) });
    }
    if (body.name_on_id !== undefined) patch.name_on_id = body.name_on_id.trim();
    if (body.expires_on !== undefined) patch.expires_on = body.expires_on;
    if (body.holder) patch.holder = body.holder;
    if (body.extra) patch.extra = body.extra;
    const replaced: (string | null)[] = [];
    if (body.front_file_id !== undefined && body.front_file_id !== w.front_file_id) {
      replaced.push(w.front_file_id);
      patch.front_file_id = body.front_file_id;
    }
    if (body.back_file_id !== undefined && body.back_file_id !== w.back_file_id) {
      replaced.push(w.back_file_id);
      patch.back_file_id = body.back_file_id;
    }
    if (body.primary === true && !w.primary) {
      for (const o of (await repo.all({ account_id: account.id })).filter((x) => x.primary)) await repo.update(o.id, { primary: false });
      patch.primary = true;
    }
    await attachPhotos(tx, w, user.id, { front_file_id: patch.front_file_id ?? null, back_file_id: patch.back_file_id ?? null });
    const keys = await dropFiles(tx, replaced, clock.now().toISOString());
    return { dto: walletDto(await repo.update(w.id, patch, w.version), number), keys };
  });
  await removeStoredObjects(req, keys);
  return dto;
}

/** Removing an ID deletes its photos; the next oldest ID becomes primary. */
export async function removeWalletId(req: FastifyRequest, id: string) {
  const { account } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const keys = await store.run(async (tx) => {
    const w = await myWalletRow(tx, account.id, id);
    const repo = tx.repo(C.walletIds);
    await repo.delete(w.id);
    if (w.primary) {
      const next = (await repo.all({ account_id: account.id })).sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
      if (next) await repo.update(next.id, { primary: true });
    }
    return dropFiles(tx, [w.front_file_id, w.back_file_id], clock.now().toISOString());
  });
  await removeStoredObjects(req, keys);
  return { id, deleted: true as const, files_deleted: keys.length };
}

// ---- Signature

const signatureDto = (s: SignatureRow | null) => ({
  strokes: s?.strokes ?? null,
  file_id: s?.file_id ?? null,
  updated_at: s?.updated_at ?? null,
});

export async function mySignature(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  return signatureDto(await req.server.deps.store.repo(C.signatures).findOne({ account_id: account.id }));
}

/** Strokes are normalised 0..1 points (the app's signature pad), or an uploaded PNG (`signature` purpose). Replaces the old one. */
export async function putSignature(req: FastifyRequest, body: { strokes?: number[][][] | undefined; file_id?: string | undefined }) {
  const { account, user } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  if (!body.strokes === !body.file_id) throw new AppError(400, 'SIGNATURE_INVALID', 'Draw the signature or upload it as a file.');
  if (body.strokes && body.strokes.some((st) => st.some((pt) => pt.length !== 2 || pt.some((v) => v < 0 || v > 1))))
    throw new AppError(400, 'SIGNATURE_INVALID', 'Stroke points are [x, y] between 0 and 1', { field: 'strokes' });
  const { dto, keys } = await store.run(async (tx) => {
    const repo = tx.repo(C.signatures);
    const old = await repo.findOne({ account_id: account.id });
    const data = { strokes: body.strokes ?? null, file_id: body.file_id ?? null };
    const row = old ? await repo.update(old.id, data) : await repo.insert({ account_id: account.id, user_id: user.id, ...data });
    if (body.file_id)
      await attachFile(tx, body.file_id, { entity: 'signature', entity_id: row.id }, { purposes: ['signature'], ownerUserId: user.id });
    const keys = old && old.file_id && old.file_id !== body.file_id ? await dropFiles(tx, [old.file_id], clock.now().toISOString()) : [];
    return { dto: signatureDto(row), keys };
  });
  await removeStoredObjects(req, keys);
  return dto;
}

export async function removeSignature(req: FastifyRequest) {
  const { account } = await requireCitizen(req);
  const { store, clock } = req.server.deps;
  const keys = await store.run(async (tx) => {
    const old = await tx.repo(C.signatures).findOne({ account_id: account.id });
    if (!old) return [];
    await tx.repo(C.signatures).delete(old.id);
    return dropFiles(tx, [old.file_id], clock.now().toISOString());
  });
  await removeStoredObjects(req, keys);
  return { deleted: true as const };
}

// ---- Staff: wallet-type stats (masked, scoped, per-type View)

export async function walletTypeStats(req: FastifyRequest, key: string) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Government ID wallet');
  const t = WALLET_TYPES[key];
  if (!t) throw new AppError(404, 'NOT_FOUND', `No wallet ID type "${key}"`);
  if (!can(ctx.person, 'digital-id', t.item, 'View'))
    throw new AppError(403, 'MISSING_ACTION', `Needs View on ${t.item}`, { tab: 'digital-id', item: t.item, action: 'View' });
  const { store, clock } = req.server.deps;
  const today = manilaDate(clock.now());
  const soon = manilaDate(new Date(clock.now().getTime() + 60 * 24 * 3600_000));
  const rows = scopeList(ctx.person, 'digital-id', await store.repo(C.walletIds).all({ type_key: key }), (w) => w.barangay);
  const byBrgy = new Map<string, number>();
  for (const w of rows) byBrgy.set(w.barangay, (byBrgy.get(w.barangay) ?? 0) + 1);
  const holders = [];
  for (const w of rows) {
    const a = await store.repo(C.residentAccounts).get(w.account_id);
    holders.push({
      resident_no: a?.resident_no ?? null,
      name: a ? fullName(a) : null,
      barangay: w.barangay,
      number: masked(w.last4),
      expires_on: w.expires_on,
      primary: w.primary,
      has_photos: !!(w.front_file_id || w.back_file_id),
    });
  }
  return {
    type_key: key,
    label: t.label,
    item: t.item,
    count: rows.length,
    expired: rows.filter((w) => w.expires_on !== null && w.expires_on <= today).length,
    expiring_soon: rows.filter((w) => w.expires_on !== null && w.expires_on > today && w.expires_on <= soon).length,
    by_barangay: [...byBrgy].map(([barangay, count]) => ({ barangay, count })).sort((a, b) => a.barangay.localeCompare(b.barangay)),
    holders: holders.sort((a, b) => String(a.name).localeCompare(String(b.name))),
  };
}

export async function walletTypeList(req: FastifyRequest) {
  const ctx = await requireStaff(req);
  assertSub(ctx.person, 'digital-id', 'Government ID wallet');
  const rows = scopeList(ctx.person, 'digital-id', await req.server.deps.store.repo(C.walletIds).all(), (w) => w.barangay);
  return {
    items: Object.entries(WALLET_TYPES)
      .filter(([, t]) => can(ctx.person, 'digital-id', t.item, 'View'))
      .map(([key, t]) => ({ type_key: key, label: t.label, item: t.item, count: rows.filter((w) => w.type_key === key).length })),
  };
}
