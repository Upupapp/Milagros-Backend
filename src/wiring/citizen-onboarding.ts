import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getApps } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { MemoryEngine, type CommitChanges } from '../adapters/data/memory/engine.ts';
import { FirebaseAuthProvider } from '../adapters/auth/firebase/provider.ts';
import {
  C,
  type UserRow,
  type ResidentAccountRow,
  type IndividualRow,
  type ProfileChangeRow,
  type OutboxEventRow,
} from '../data/collections.ts';
import { AppError } from '../lib/errors.ts';
import { manilaDate } from '../lib/time.ts';
import { AuthError, normalizeEmail, normalizeMobile } from '../ports/auth.ts';
import { manilaYear } from '../ports/clock.ts';
import type { Row } from '../ports/repository.ts';
import type { Deps } from '../container.ts';
import type { RegisterBody } from '../modules/identity/schemas.ts';
import type { z } from 'zod';
import { IdentityService } from '../modules/identity/service.ts';
import { formatReference } from '../modules/reference/sequences.ts';
import { resolveBarangayRef } from '../modules/reference/barangay-ref.ts';

const OPS = 'milagros_onboarding_operations',
  CLAIMS = 'milagros_onboarding_claims',
  CITIZENS = 'milagros_citizens';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
interface Operation {
  digest: string;
  email: string;
  mobile: string;
  userId: string;
  accountId: string;
  individualId: string;
  attempt?: string;
  eventId: string;
  residentNo: string;
  stage: 'reserved' | 'signup_attempted' | 'bound' | 'complete';
  uid: string | null;
}
interface Bundle {
  schema: 2;
  revision: number;
  operation: string;
  user: UserRow;
  account: ResidentAccountRow;
  individual: IndividualRow;
  history: ProfileChangeRow[];
  registrationEvent: OutboxEventRow;
}
const eventDefinition = (event: OutboxEventRow) => ({
  id: event.id,
  type: event.type,
  entity: event.entity,
  entity_id: event.entity_id,
  payload: event.payload,
  actor_user_id: event.actor_user_id,
  request_id: event.request_id,
  created_at: event.created_at,
});
const pending = () => new AppError(503, 'REGISTRATION_PENDING', 'Registration is not finished. Retry with the same details.');
const conflict = () => new AppError(409, 'REGISTRATION_CONFLICT', 'Registration details changed; resolve the original attempt first');
const duplicate = () => new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists');

/** New citizens only. Existing support identities, domain data and sessions never migrate. */
export class CitizenOnboarding {
  private readonly tracked = new Map<string, Bundle>();
  /** Barangays whose residents have all been read since this server started. */
  private readonly loaded = new Set<string>();
  constructor(
    private readonly engine: MemoryEngine,
    private readonly project: string,
    private readonly mapping: string,
    /** Exact emails allowed to sign up, or `any` (FIREBASE_ONBOARDING_OPEN: open sign-up on staging). */
    private readonly allowedEmails: ReadonlySet<string> | 'any',
    private readonly dbOverride?: Firestore,
  ) {
    engine.beforeProjectionCommit = (changes) => this.commit(changes);
  }
  private db() {
    if (this.dbOverride) return this.dbOverride;
    const app = getApps().find((a) => a.name === `milagros-${this.project}`);
    if (!app) throw pending();
    return getFirestore(app);
  }
  private validate(uid: string, data: Bundle) {
    const event = data.registrationEvent;
    if (
      data.schema !== 2 ||
      data.user.auth_uid !== uid ||
      data.user.kind !== 'citizen' ||
      data.user.demo ||
      data.user.record_authority !== 'firestore_onboarding_v1' ||
      data.account.user_id !== data.user.id ||
      data.individual.account_id !== data.account.id ||
      data.individual.user_id !== data.user.id ||
      !Number.isSafeInteger(data.revision) ||
      data.revision < 1 ||
      !event ||
      event.type !== 'account.registered' ||
      event.entity !== 'resident_account' ||
      event.entity_id !== data.account.id ||
      event.payload['user_id'] !== data.user.id ||
      event.payload['resident_no'] !== data.account.resident_no ||
      event.actor_user_id !== data.user.id ||
      event.dispatched_at !== null
    )
      throw pending();
  }
  private async projectBundle(uid: string, bundle: Bundle) {
    this.validate(uid, bundle);
    const existing = await this.engine.repo(C.users).get(bundle.user.id);
    if (existing && existing.auth_uid !== uid) throw duplicate();
    for (const field of ['auth_uid', 'email', 'mobile'] as const) {
      const value = bundle.user[field];
      if (value) {
        const found = await this.engine.repo(C.users).findOne({ [field]: value });
        if (found && found.id !== bundle.user.id) throw duplicate();
      }
    }
    await this.engine.projectAuthority(
      new Map<string, Row[]>([
        [C.users.name, [bundle.user]],
        [C.residentAccounts.name, [bundle.account]],
        [C.individuals.name, [bundle.individual]],
        [C.profileChanges.name, bundle.history],
        [C.outboxEvents.name, [bundle.registrationEvent]],
      ]),
      () => {
        if ((this.tracked.get(uid)?.revision ?? 0) > bundle.revision)
          throw new AppError(409, 'VERSION_CONFLICT', 'Profile changed during loading. Reload.');
        const currentEvent = this.engine.coll(C.outboxEvents.name).rows.get(bundle.registrationEvent.id) as OutboxEventRow | undefined;
        if (currentEvent && !isDeepStrictEqual(eventDefinition(currentEvent), eventDefinition(bundle.registrationEvent))) throw pending();
        this.tracked.set(uid, bundle);
      },
      new Set([C.outboxEvents.name]),
    );
  }
  async refresh(uid: string) {
    const snap = await this.db().collection(CITIZENS).doc(uid).get();
    if (snap.exists) await this.projectBundle(uid, snap.data() as Bundle);
    else if (
      this.tracked.has(uid) ||
      (await this.engine.repo(C.users).findOne({ auth_uid: uid }))?.record_authority === 'firestore_onboarding_v1'
    )
      throw pending();
  }
  async refreshRegistry(barangays: string[]) {
    const seen = new Set<string>();
    for (const barangay of [...new Set(barangays)]) {
      const rows = await this.db().collection(CITIZENS).where('account.barangay', '==', barangay).limit(501).get();
      if (rows.size > 500) throw new AppError(503, 'REGISTRY_SCOPE_LIMIT', 'Narrow the registry scope before loading more records');
      for (const snap of rows.docs) {
        seen.add(snap.id);
        await this.projectBundle(snap.id, snap.data() as Bundle);
      }
    }
    for (const [uid, bundle] of this.tracked)
      if (barangays.includes(bundle.account.barangay) && !seen.has(uid)) {
        await this.refresh(uid);
        if (barangays.includes(this.tracked.get(uid)!.account.barangay)) throw pending();
      }
    const projected = await this.engine.repo(C.users).find({ where: { record_authority: 'firestore_onboarding_v1' }, limit: 501 });
    if (projected.length > 500)
      throw new AppError(503, 'REGISTRY_SCOPE_LIMIT', 'There are too many records to sync at once. Try again later.');
    for (const user of projected) {
      const account = await this.engine.repo(C.residentAccounts).findOne({ user_id: user.id });
      if (account && barangays.includes(account.barangay) && !seen.has(user.auth_uid)) {
        await this.refresh(user.auth_uid);
        if (barangays.includes(this.tracked.get(user.auth_uid)!.account.barangay)) throw pending();
      }
    }
    for (const barangay of barangays) this.loaded.add(barangay);
  }
  /**
   * One resident's own cloud record, for their record page (server item 10, 25 Dec 2026): refreshRegistry read every
   * resident of the municipality each time a town-wide desk opened one. `id` is an account id or a resident number, and
   * `barangays` the ones the staff member may see. The first call after a start still reads those barangays whole, because
   * `commit` saves a change to the cloud only for a resident it has already read.
   */
  async refreshResident(id: string, barangays: string[]) {
    if (barangays.some((b) => !this.loaded.has(b))) return this.refreshRegistry(barangays);
    const accounts = this.engine.repo(C.residentAccounts);
    const known = (await accounts.get(id)) ?? (await accounts.findOne({ resident_no: id }));
    if (known) {
      const user = known.user_id ? await this.engine.repo(C.users).get(known.user_id) : null;
      if (user?.record_authority === 'firestore_onboarding_v1') await this.refresh(user.auth_uid);
      return;
    }
    // Signed up through another server since then. Someone outside `barangays` stays unknown here, as before.
    for (const field of ['account.id', 'account.resident_no']) {
      const found = await this.db().collection(CITIZENS).where(field, '==', id).limit(1).get();
      const snap = found.docs[0];
      if (!snap) continue;
      const bundle = snap.data() as Bundle;
      if (barangays.includes(bundle.account.barangay)) await this.projectBundle(snap.id, bundle);
      return;
    }
  }
  private async commit(changes: CommitChanges) {
    if (![C.users.name, C.residentAccounts.name, C.individuals.name, C.profileChanges.name].some((name) => changes.has(name))) return;
    const stale = () => new AppError(409, 'VERSION_CONFLICT', 'Your profile changed. Reload before saving.');
    const proposals: Array<{ uid: string; before: Bundle; after: Bundle }> = [];
    for (const [uid, before] of this.tracked) {
      const find = <T extends Row>(name: string, old: T): T => {
        const change = changes.get(name)?.get(old.id);
        if (!change) return old;
        if (!isDeepStrictEqual(change.before, old)) throw stale();
        if (!change.after) throw new AppError(409, 'CLOUD_USER_PROTECTED', 'Sign-in accounts cannot be removed from here.');
        return change.after as T;
      };
      const history = [...before.history];
      for (const [id, change] of changes.get(C.profileChanges.name) ?? []) {
        const prior = change.before as ProfileChangeRow | null,
          next = change.after as ProfileChangeRow | null;
        if (prior?.account_id !== before.account.id && next?.account_id !== before.account.id) continue;
        const index = history.findIndex((row) => row.id === id),
          known = history[index] ?? null;
        if (!isDeepStrictEqual(prior, known)) throw stale();
        if (next && next.account_id !== before.account.id) throw stale();
        if (index >= 0) history.splice(index, 1);
        if (next) history.push(next);
      }
      const after: Bundle = {
        ...before,
        user: find(C.users.name, before.user),
        account: find(C.residentAccounts.name, before.account),
        individual: find(C.individuals.name, before.individual),
        history,
      };
      if (!isDeepStrictEqual(before, after)) {
        this.validate(uid, after);
        after.revision = before.revision + 1;
        proposals.push({ uid, before, after });
      }
    }
    if (!proposals.length) return;
    await this.db()
      .runTransaction(async (tx) => {
        const docs = await Promise.all(proposals.map((p) => tx.get(this.db().collection(CITIZENS).doc(p.uid))));
        proposals.forEach((p, i) => {
          if (docs[i]?.data()?.['revision'] !== p.before.revision)
            throw new AppError(409, 'VERSION_CONFLICT', 'Your profile changed. Reload before saving.');
          tx.set(this.db().collection(CITIZENS).doc(p.uid), p.after);
        });
      })
      .catch((error) => {
        if (error instanceof AppError) throw error;
        throw new AppError(503, 'PROFILE_UNAVAILABLE', 'Profile save could not be confirmed. Reload before retrying.');
      });
    for (const p of proposals) this.tracked.set(p.uid, p.after);
  }
  async register(deps: Deps, body: z.output<typeof RegisterBody>) {
    const allowedEmail = body.email ? normalizeEmail(body.email) : null;
    if (!allowedEmail || (this.allowedEmails !== 'any' && !this.allowedEmails.has(allowedEmail)))
      throw new AppError(503, 'ONBOARDING_UNAVAILABLE', 'Registration is not available for this staging test account');
    if (!(deps.auth instanceof FirebaseAuthProvider) || !body.client_uuid || !body.email || !body.password) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Enter the email and password.');
    }
    const email = normalizeEmail(body.email),
      mobile = normalizeMobile(body.mobile);
    if (!email || !mobile) throw new AppError(400, 'VALIDATION_FAILED', 'Valid email and mobile required');
    if (body.birthdate > manilaDate(deps.clock.now()))
      throw new AppError(400, 'INVALID_BIRTHDATE', 'Date of birth cannot be in the future');
    // Normalize semantic fields, excluding password and request key. Ordering is explicit for stable digests.
    const barangay = await resolveBarangayRef(deps.store, { barangay: body.barangay, barangay_id: body.barangay_id });
    const normalized = {
      first_name: body.first_name,
      middle_name: body.middle_name ?? '',
      last_name: body.last_name,
      suffix: body.suffix ?? '',
      birthdate: body.birthdate,
      sex: body.sex,
      email,
      mobile,
      barangay: barangay.name,
      barangay_id: barangay.id,
      purok: body.purok ?? '',
      address: body.address ?? '',
      terms_accepted: body.terms_accepted,
    };
    const hash = digest(JSON.stringify(normalized)),
      opId = body.client_uuid;
    const opRef = this.db().collection(OPS).doc(opId);
    // Existing local users are protected even though they are not migrated into cloud claims.
    const local = (await deps.store.repo(C.users).findOne({ email })) ?? (await deps.store.repo(C.users).findOne({ mobile }));
    const prior = (await opRef.get()).data() as Operation | undefined;
    if (prior && prior.digest !== hash) throw conflict();
    if (local && (!prior || local.id !== prior.userId)) throw duplicate();
    // Allocate only this operation and stable IDs before proof; global contact claims wait for verified UID.
    const year = manilaYear(deps.clock.now());
    const floor = ((await deps.store.repo(C.referenceSequences).findOne({ prefix: 'MM-RES', year }))?.next_val ?? 1) - 1;
    const claimRefs = [email, mobile].map((v, i) =>
      this.db()
        .collection(CLAIMS)
        .doc(digest(`${i}:${v}`)),
    );
    const counterRef = this.db().collection(CLAIMS).doc(`resident-sequence-${year}`);
    let op = await this.db().runTransaction(async (tx) => {
      const [current, counter] = await Promise.all([tx.get(opRef), tx.get(counterRef)]);
      if (current.exists) {
        const found = current.data() as Operation;
        if (found.digest !== hash) throw conflict();
        return found;
      }
      const sequence = Math.max(floor, Number(counter.data()?.['value'] ?? 0)) + 1;
      const created: Operation = {
        digest: hash,
        email,
        mobile,
        userId: randomUUID(),
        accountId: randomUUID(),
        individualId: randomUUID(),
        eventId: randomUUID(),
        residentNo: formatReference(deps.refs.formats['MM-RES'], year, sequence),
        stage: 'reserved',
        uid: null,
      };
      tx.create(opRef, created);
      tx.set(counterRef, { value: sequence });
      return created;
    });
    try {
      let identity;
      if (op.stage === 'reserved') {
        // Mark before dispatch: response loss can never cause another signup dispatch.
        const attempt = randomUUID();
        const dispatch = await this.db().runTransaction(async (tx) => {
          const current = (await tx.get(opRef)).data() as Operation;
          if (current.stage !== 'reserved') return false;
          tx.update(opRef, { stage: 'signup_attempted', attempt });
          return true;
        });
        if (dispatch) {
          try {
            identity = await deps.auth.enrollmentIdentity(email, body.password, true);
          } catch (error) {
            // Email may already exist; only password proof may reconcile it. Never auto-link from email.
            identity = await deps.auth.enrollmentIdentity(email, body.password, false).catch(async (proofError: unknown) => {
              if (
                error instanceof Error &&
                error.message === 'ENROLLMENT_SIGNUP_REJECTED' &&
                proofError instanceof Error &&
                proofError.message === 'ENROLLMENT_IDENTITY_ABSENT'
              ) {
                await this.db().runTransaction(async (tx) => {
                  const current = (await tx.get(opRef)).data() as Operation;
                  if (!current.uid && current.stage === 'signup_attempted' && current.attempt === attempt)
                    tx.update(opRef, { stage: 'reserved' });
                });
              }
              if (error instanceof AuthError && error.code === 'IDENTITY_EXISTS' && proofError instanceof AuthError) throw error;
              throw proofError;
            });
          }
        }
      }
      identity ??= await deps.auth.enrollmentIdentity(email, body.password, false);
      if (identity.email?.toLowerCase() !== email) throw duplicate();
      const uid = identity.uid;
      const localUid = await deps.store.repo(C.users).findOne({ auth_uid: uid });
      if (localUid && localUid.id !== op.userId) throw duplicate();
      op = await this.db().runTransaction(async (tx) => {
        const current = (await tx.get(opRef)).data() as Operation;
        const mappingRef = this.db().collection(this.mapping).doc(uid),
          uidClaim = this.db()
            .collection(CLAIMS)
            .doc(digest(`uid:${uid}`));
        const [mapping, claim, emailClaim, mobileClaim] = await Promise.all([
          tx.get(mappingRef),
          tx.get(uidClaim),
          tx.get(claimRefs[0]!),
          tx.get(claimRefs[1]!),
        ]);
        for (const contact of [emailClaim, mobileClaim]) if (contact.exists && contact.data()?.['operation'] !== opId) throw duplicate();
        if (current.uid && current.uid !== uid) throw duplicate();
        if (
          mapping.exists &&
          (mapping.data()?.['canonical_user_id'] !== current.userId ||
            mapping.data()?.['enabled'] !== true ||
            mapping.data()?.['firebase_uid'] !== uid)
        )
          throw duplicate();
        if (claim.exists && claim.data()?.['operation'] !== opId) throw duplicate();
        if (!claim.exists) tx.create(uidClaim, { operation: opId });
        if (!emailClaim.exists) tx.create(claimRefs[0]!, { operation: opId });
        if (!mobileClaim.exists) tx.create(claimRefs[1]!, { operation: opId });
        if (!current.uid) tx.update(opRef, { uid, stage: 'bound' });
        return { ...current, uid, stage: current.stage === 'complete' ? 'complete' : 'bound' } as Operation;
      });
      if (op.stage === 'complete') {
        await this.refresh(uid);
        return {
          created: false,
          me: await new IdentityService(deps).me({ identity, user: await deps.store.repo(C.users).require(op.userId) }),
          issued: await deps.auth.signIn(
            email,
            body.password,
            async () => (await deps.store.repo(C.users).require(op.userId)).token_version,
          ),
        };
      }
      // Canonical rows are staged in an isolated in-memory service transaction; no live file mutation before cloud commit.
      const staged = new MemoryEngine(deps.clock, deps.ids);
      await staged.projectAuthority(new Map([[C.barangays.name, await deps.store.repo(C.barangays).all()]]));
      const service = new IdentityService({ ...deps, store: staged });
      await service.register(
        body,
        { identity, user: null },
        { userId: op.userId, accountId: op.accountId, individualId: op.individualId, residentNo: op.residentNo },
      );
      await staged.repo(C.users).update(op.userId, { record_authority: 'firestore_onboarding_v1' });
      const registrationEvents = await staged.repo(C.outboxEvents).find({ where: { dispatched_at: null }, limit: 2 });
      if (registrationEvents.length !== 1) throw pending();
      const bundle: Bundle = {
        schema: 2,
        revision: 1,
        operation: opId,
        user: await staged.repo(C.users).require(op.userId),
        account: await staged.repo(C.residentAccounts).require(op.accountId),
        individual: await staged.repo(C.individuals).require(op.individualId),
        history: [],
        registrationEvent: { ...registrationEvents[0]!, id: op.eventId },
      };
      this.validate(uid, bundle);
      const created = await this.db().runTransaction(async (tx) => {
        const current = (await tx.get(opRef)).data() as Operation;
        const target = this.db().collection(CITIZENS).doc(uid),
          existing = await tx.get(target);
        const currentMapping = await tx.get(this.db().collection(this.mapping).doc(uid));
        if (
          currentMapping.exists &&
          (currentMapping.data()?.['canonical_user_id'] !== op.userId ||
            currentMapping.data()?.['enabled'] !== true ||
            currentMapping.data()?.['firebase_uid'] !== uid)
        )
          throw duplicate();
        if (current.uid !== uid || current.digest !== hash) throw conflict();
        if (!existing.exists) tx.create(target, bundle);
        else if ((existing.data() as Bundle).operation !== opId) throw duplicate();
        tx.set(this.db().collection(this.mapping).doc(uid), { firebase_uid: uid, canonical_user_id: op.userId, enabled: true });
        tx.update(opRef, { stage: 'complete' });
        return !existing.exists;
      });
      await this.refresh(uid);
      return {
        created,
        me: await new IdentityService(deps).me({ identity, user: await deps.store.repo(C.users).require(op.userId) }),
        issued: await deps.auth.signIn(email, body.password, async () => (await deps.store.repo(C.users).require(op.userId)).token_version),
      };
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 409) throw error;
      if (error instanceof AuthError && error.code === 'IDENTITY_EXISTS') throw duplicate();
      throw pending();
    }
  }
}
