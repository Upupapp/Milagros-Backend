import { C, type ResidentAccountRow, type UserRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { AuthError, normalizeEmail, normalizeMobile, type Identity, type IssuedToken } from '../../ports/auth.ts';
import { UniqueViolationError } from '../../ports/repository.ts';
import type { Deps } from '../../container.ts';
import type { AuthContext } from '../../plugins/auth.ts';
import { STATUS } from '../reference/data.ts';
import { completeness, individualFromAccount } from '../residents/profile.ts';
import { resolveBarangayRef } from '../reference/barangay-ref.ts';
import { accessLevelOf, capabilitiesFor, type Capabilities } from './access-level.ts';
import { isPlaceholderPushToken } from './devices.ts';
import type { z } from 'zod';
import type { Me, RegisterBody, ResidentAccount } from './schemas.ts';

const NO_CAPABILITIES: Capabilities = {
  dokyu: false,
  tulong: false,
  sakuna_incident: false,
  satisfaction_survey: false,
  community_post: false,
};

export function fullName(a: Pick<ResidentAccountRow, 'first_name' | 'middle_name' | 'last_name' | 'suffix'>): string {
  return [a.first_name, a.middle_name, a.last_name, a.suffix].filter(Boolean).join(' ');
}

function toAccountDto(a: ResidentAccountRow): z.output<typeof ResidentAccount> {
  return {
    id: a.id,
    resident_no: a.resident_no,
    first_name: a.first_name,
    middle_name: a.middle_name,
    last_name: a.last_name,
    suffix: a.suffix,
    full_name: fullName(a),
    birthdate: a.birthdate,
    sex: a.sex,
    email: a.email,
    mobile: a.mobile,
    mobile_verified: !!a.mobile && a.mobile_source === 'verified',
    barangay: a.barangay,
    barangay_id: a.barangay_id,
    purok: a.purok,
    address: a.address,
    civil_status: a.civil_status,
    occupation: a.occupation,
    status: a.status,
    profile_completeness: a.profile_completeness,
    created_at: a.created_at,
  };
}

/** The token fields of every sign-in / refresh / register response (v1.1 adds the refresh token and session). */
export function sessionDto(issued: IssuedToken) {
  return {
    token: issued.token,
    token_type: 'Bearer' as const,
    expires_at: issued.expiresAt.toISOString(),
    refresh_token: issued.refreshToken,
    refresh_expires_at: issued.refreshExpiresAt?.toISOString() ?? null,
    session_id: issued.sessionId,
  };
}

export class IdentityService {
  constructor(private readonly deps: Deps) {}

  async me(auth: AuthContext): Promise<z.output<typeof Me>> {
    const user = auth.user;
    if (!user) {
      return {
        registered: false,
        kind: null,
        user: null,
        status: null,
        access_level: null,
        capabilities: NO_CAPABILITIES,
        account: null,
        staff: null,
      };
    }
    const userDto = { id: user.id, email: user.email, mobile: user.mobile, display_name: user.display_name };
    if (user.kind === 'staff') {
      return {
        registered: true,
        kind: 'staff',
        user: userDto,
        status: null,
        access_level: null,
        capabilities: NO_CAPABILITIES,
        account: null,
        staff: { person_id: user.person_id ?? user.id, display_name: user.display_name },
      };
    }
    const account = await this.deps.store.repo(C.residentAccounts).findOne({ user_id: user.id });
    if (!account) throw new AppError(403, 'NOT_REGISTERED', 'No resident account for this user');
    const level = accessLevelOf(account.status);
    return {
      registered: true,
      kind: 'citizen',
      user: userDto,
      status: account.status,
      access_level: level,
      capabilities: account.blocked ? NO_CAPABILITIES : capabilitiesFor(level),
      account: toAccountDto(account),
      staff: null,
    };
  }

  /**
   * Creates a citizen user + resident account (status Unverified, MM-RES-YYYY-#### number) in one unit of work.
   * With a Bearer token the provider identity already exists (Firebase-style); with mock auth and no token, the body's
   * password creates the identity too and a token is returned.
   */
  async register(
    body: z.output<typeof RegisterBody>,
    auth: AuthContext | null,
    reserved?: { userId: string; accountId: string; individualId: string; residentNo: string },
  ): Promise<{ me: z.output<typeof Me>; issued: IssuedToken | null }> {
    const { store, auth: provider, refs } = this.deps;
    const mobile = normalizeMobile(body.mobile);
    if (!mobile)
      throw new AppError(400, 'VALIDATION_FAILED', 'Mobile must be a PH mobile number (11 digits starting 09)', { field: 'mobile' });
    const email = body.email ? normalizeEmail(body.email) : null;
    if (auth?.user) throw new AppError(409, 'ALREADY_REGISTERED', 'This identity already has an account');
    const brgy = await resolveBarangayRef(store, { barangay: body.barangay, barangay_id: body.barangay_id });
    if (auth?.identity.phone && auth.identity.phone !== mobile) {
      throw new AppError(400, 'VALIDATION_FAILED', 'mobile must match the signed-in phone number', { field: 'mobile' });
    }

    if (!auth && provider.kind !== 'mock') throw new AppError(401, 'UNAUTHORIZED', 'Sign in with the auth provider first');
    if (!auth && !body.password)
      throw new AppError(400, 'VALIDATION_FAILED', 'password is required when registering without a token', { field: 'password' });

    const displayName = `${body.first_name} ${body.last_name}`;
    try {
      const result = await store.run(async (tx) => {
        const users = tx.repo(C.users);
        if (email && (await users.findOne({ email })))
          throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with this email already exists', { field: 'email' });
        if (await users.findOne({ mobile }))
          throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with this mobile number already exists', { field: 'mobile' });

        const identity: Identity = auth
          ? auth.identity
          : await provider.createIdentity({ email, phone: mobile, password: body.password!, displayName });

        const user = await users.insert({
          ...(reserved ? { id: reserved.userId } : {}),
          auth_uid: identity.uid,
          kind: 'citizen',
          email,
          mobile,
          display_name: displayName,
          person_id: null,
          disabled_at: null,
          token_version: 0,
          demo: false,
        });
        const draft = {
          user_id: user.id,
          resident_no: reserved?.residentNo ?? (await refs.next('MM-RES')),
          first_name: body.first_name,
          middle_name: body.middle_name ?? null,
          last_name: body.last_name,
          suffix: body.suffix ?? null,
          birthdate: body.birthdate,
          sex: body.sex,
          email,
          mobile,
          barangay: brgy.name,
          barangay_id: brgy.id,
          purok: body.purok ?? null,
          address: body.address ?? null,
          civil_status: null,
          occupation: null,
          status: STATUS.unverified!,
          blocked: false,
          terms_accepted_at: this.deps.clock.now().toISOString(),
          demo_scenario: null,
        };
        let account = await tx
          .repo(C.residentAccounts)
          .insert({ ...draft, ...(reserved ? { id: reserved.accountId } : {}), profile_completeness: 0 });
        // The master profile starts from the registration answers; completeness is computed from it (Sprint 8).
        const individual = await tx
          .repo(C.individuals)
          .insert({ ...individualFromAccount(account), ...(reserved ? { id: reserved.individualId } : {}) });
        account = await tx.repo(C.residentAccounts).update(account.id, { profile_completeness: completeness(individual).overall });
        await this.deps.events.emit(
          tx,
          {
            type: 'account.registered',
            entity: 'resident_account',
            entity_id: account.id,
            payload: { user_id: user.id, resident_no: account.resident_no },
          },
          { actor_user_id: user.id },
        );
        return { identity, user };
      });
      const issued = auth ? null : await provider.issueToken(result.identity, result.user.token_version);
      const me = await this.me({ identity: result.identity, user: result.user });
      return { me, issued };
    } catch (err) {
      if (err instanceof AuthError && err.code === 'IDENTITY_EXISTS') throw new AppError(409, 'ACCOUNT_EXISTS', err.message);
      if (err instanceof UniqueViolationError)
        throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists', { fields: err.fields });
      throw err;
    }
  }

  async upsertDevice(
    user: UserRow,
    input: { push_token: string; platform: 'android' | 'ios' | 'web'; app_version?: string | undefined },
    sessionKey: string | null = null,
  ) {
    const now = this.deps.clock.now().toISOString();
    return this.deps.store.run(async (tx) => {
      const devices = tx.repo(C.devices);
      const existing = await devices.findOne({ push_token: input.push_token });
      const data = {
        user_id: user.id,
        push_token: input.push_token,
        platform: input.platform,
        app_version: input.app_version ?? null,
        last_seen_at: now,
        session_id: sessionKey,
      };
      // Final-QA F-4: a placeholder token is no phone, so the account keeps none but the one registering now. Each
      // fresh web sign-in used to leave one behind (47 rows for 2 residents). Real tokens are never touched here.
      for (const d of await devices.all({ user_id: user.id }))
        if (d.id !== existing?.id && isPlaceholderPushToken(d.push_token)) await devices.delete(d.id);
      // A token moves with the phone: signing in as someone else on the same device re-points it.
      if (existing) return { device: await devices.update(existing.id, data), created: false };
      return { device: await devices.insert(data), created: true };
    });
  }

  async deleteDevice(user: UserRow, id: string): Promise<void> {
    const devices = this.deps.store.repo(C.devices);
    const d = await devices.get(id);
    if (!d || d.user_id !== user.id) throw new AppError(404, 'NOT_FOUND', 'Device not found');
    await devices.delete(id);
  }
}
