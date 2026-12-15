import { SEX_VALUES } from '../../data/collections.ts';
import { NewPassword, PASSWORD_RULE } from '../../lib/password-policy.ts';
import { z } from 'zod';

const Capabilities = z
  .object({
    dokyu: z.boolean(),
    tulong: z.boolean(),
    sakuna_incident: z.boolean(),
    satisfaction_survey: z.boolean(),
    community_post: z.boolean(),
  })
  .meta({ id: 'Capabilities', description: 'Per-category gates (Alignment §4a). Clients enforce with these.' });

export const ResidentAccount = z
  .object({
    id: z.string(),
    resident_no: z.string().meta({ example: 'MM-RES-2026-0001' }),
    first_name: z.string(),
    middle_name: z.string().nullable(),
    last_name: z.string(),
    suffix: z.string().nullable(),
    full_name: z.string(),
    birthdate: z.string().nullable().meta({ description: 'YYYY-MM-DD' }),
    sex: z.enum(SEX_VALUES).nullable(),
    email: z.string().nullable(),
    mobile: z.string().nullable().meta({ example: '09190009002' }),
    mobile_verified: z
      .boolean()
      .meta({ description: 'BE-23: the resident proved `mobile` with a one-time code (POST /citizen/profile/mobile/verified)' }),
    barangay: z.string().meta({ example: 'Matanglad' }),
    barangay_id: z.string(),
    purok: z.string().nullable(),
    address: z.string().nullable(),
    civil_status: z.string().nullable(),
    occupation: z.string().nullable(),
    status: z.string().meta({ description: 'Canonical account status label', example: 'Unverified' }),
    profile_completeness: z.number().int().min(0).max(100),
    created_at: z.string(),
  })
  .meta({ id: 'ResidentAccount' });

export const Me = z
  .object({
    registered: z.boolean().meta({ description: 'False when the identity is signed in but has no account yet' }),
    kind: z.enum(['citizen', 'staff']).nullable(),
    user: z.object({ id: z.string(), email: z.string().nullable(), mobile: z.string().nullable(), display_name: z.string() }).nullable(),
    status: z
      .string()
      .nullable()
      .meta({ description: 'The stored account status (e.g. "Approved", "Pending Review"); null for staff', example: 'Approved' }),
    access_level: z
      .enum(['Unverified', 'Verified'])
      .nullable()
      .meta({ description: 'Derived tier; null for staff. Guest is client-only.', example: 'Verified' }),
    capabilities: Capabilities,
    account: ResidentAccount.nullable(),
    staff: z
      .object({ person_id: z.string(), display_name: z.string() })
      .nullable()
      .meta({ description: 'Full grants arrive with GET /staff/me (Sprint 4)' }),
  })
  .meta({ id: 'AuthMe', description: 'GET /api/v1/auth/me — the inherited contract (status, access_level, capabilities)' });

const isoDate = z.iso.date().meta({ example: '2001-02-04' });

export const RegisterBody = z
  .object({
    client_uuid: z.uuidv4().optional().meta({
      description:
        'Required for enabled Firebase onboarding: stable operation UUIDv4; retain with frozen registration details during recovery.',
    }),
    first_name: z.string().trim().min(1).max(80),
    middle_name: z.string().trim().max(80).optional(),
    last_name: z.string().trim().min(1).max(80),
    suffix: z.string().trim().max(10).optional(),
    birthdate: isoDate,
    sex: z.enum(SEX_VALUES),
    mobile: z
      .string()
      .trim()
      .min(10)
      .max(20)
      .meta({ description: 'PH mobile, 11 digits starting 09 (spaces and +63 accepted)', example: '0917 123 4567' }),
    email: z.email().max(254).optional(),
    barangay: z
      .string()
      .trim()
      .min(1)
      .optional()
      .meta({ description: 'Barangay name, code or alternate name (one of the 27). Send this or barangay_id.', example: 'Tawad' }),
    barangay_id: z.string().min(1).optional().meta({ description: 'Stable id from GET /barangays (alias of barangay)' }),
    purok: z.string().trim().max(80).optional(),
    address: z.string().trim().max(240).optional(),
    password: NewPassword.optional().meta({
      description:
        'Required for mock password registration and enabled Firebase Email/Password onboarding. Never stored or logged. ' +
        `Rule from 26 Nov 2026 (owner). ${PASSWORD_RULE} Sign-in does not check it, so older accounts still sign in.`,
    }),
    terms_accepted: z.literal(true),
    contact_token: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .meta({
        description:
          'Sign-up contact check (15 Dec 2026): the pass from POST /citizen/register/email-code/verify or /citizen/register/phone-proof ' +
          'for this email or mobile. Required when the server sets SIGNUP_CONTACT_VERIFICATION=required. Not part of the registration details.',
      }),
  })
  .meta({ id: 'RegisterRequest' });

export const EmailCodeBody = z.object({ email: z.email().max(254) }).meta({ id: 'SignupEmailCodeRequest' });
export const EmailCodeResponse = z
  .object({
    challenge_id: z.string().meta({ description: 'Send it back with the code to /citizen/register/email-code/verify' }),
    sent_to: z.string().meta({ example: 'ma•••@gmail.com' }),
    expires_at: z.string(),
    resend_after_s: z.number().int(),
    dev_code: z.string().nullable().meta({ description: 'Only with MAIL_PROVIDER=log (local/test): the code, as nothing is sent' }),
  })
  .meta({ id: 'SignupEmailCodeResponse' });
export const EmailCodeVerifyBody = z
  .object({ challenge_id: z.string().min(1).max(4096), code: z.string().trim().min(1).max(12) })
  .meta({ id: 'SignupEmailCodeVerifyRequest' });
export const PhoneProofBody = z
  .object({
    phone_token: z.string().min(1).max(8192).meta({ description: 'Firebase phone sign-in ID token (mock auth: a code sign-in token)' }),
    mobile: z.string().trim().min(10).max(20).meta({ example: '0917 123 4567' }),
  })
  .meta({ id: 'SignupPhoneProofRequest' });
export const ContactTokenResponse = z
  .object({
    contact_token: z.string().meta({ description: 'Send as `contact_token` with POST /citizen/register' }),
    channel: z.enum(['email', 'phone']),
    expires_at: z.string(),
  })
  .meta({ id: 'SignupContactToken' });

export const RegisterResponse = z
  .object({
    token: z
      .string()
      .nullable()
      .meta({ description: 'Mock auth: a session token for the new identity; null when you registered with a Bearer token' }),
    token_type: z.literal('Bearer'),
    expires_at: z.string().nullable(),
    refresh_token: z
      .string()
      .nullable()
      .optional()
      .meta({ description: 'v1.1: single-use refresh token for POST /auth/refresh (null when you registered with a Bearer token)' }),
    refresh_expires_at: z.string().nullable().optional(),
    session_id: z.string().nullable().optional(),
    me: Me,
  })
  .meta({ id: 'RegisterResponse' });

export const DeviceBody = z
  .object({
    push_token: z.string().min(8).max(4096),
    platform: z.enum(['android', 'ios', 'web']),
    app_version: z.string().max(40).optional(),
  })
  .meta({ id: 'DeviceRequest' });

export const Device = z
  .object({
    id: z.string(),
    push_token: z.string(),
    platform: z.enum(['android', 'ios', 'web']),
    app_version: z.string().nullable(),
    last_seen_at: z.string(),
  })
  .meta({ id: 'Device' });

// ---------------------------------------------------------------- v1.1 sessions
const SessionUser = z
  .object({ id: z.string(), kind: z.enum(['citizen', 'staff']), display_name: z.string(), person_id: z.string().nullable() })
  .nullable()
  .meta({ description: 'null when the identity has not registered an account yet (call POST /citizen/register with the token)' });

/** Fields every token-issuing response carries (v1.1). */
export const sessionFields = {
  token: z.string().meta({ description: 'Access token: send as `Authorization: Bearer <token>`' }),
  token_type: z.literal('Bearer'),
  expires_at: z.string().meta({ description: 'Access token expiry (ISO UTC); refresh shortly before it' }),
  refresh_token: z.string().nullable().meta({
    description:
      'Single-use: POST /auth/refresh returns a new one each time. Store it securely (Keychain / Keystore). null if the provider refreshes on the client',
  }),
  refresh_expires_at: z
    .string()
    .nullable()
    .meta({ description: 'Refresh token expiry; the session ends if it is not refreshed before this' }),
  session_id: z.string().nullable().meta({ description: 'This sign-in session (stays the same across refreshes)' }),
};

export const AuthSession = z.object({ ...sessionFields, user: SessionUser }).meta({ id: 'AuthSession' });

export const SignInBody = z
  .discriminatedUnion('method', [
    z.object({
      method: z.literal('password'),
      identifier: z.string().trim().min(3).max(254).meta({ description: 'Email or PH mobile', example: 'perlita.quiambao@example.com' }),
      password: z.string().min(1).max(128),
    }),
    z.object({
      method: z.literal('otp'),
      challenge_id: z.string().min(1).meta({ description: 'From POST /auth/otp/start' }),
      code: z.string().regex(/^\d{6}$/),
    }),
  ])
  .meta({ id: 'SignInRequest' });

export const SignInResponse = AuthSession.extend({
  identity_created: z.boolean().meta({ description: 'True when this OTP sign-in created the identity (register next)' }),
}).meta({ id: 'SignInResponse' });

export const OtpStartBody = z
  .object({ phone: z.string().trim().min(10).max(20).meta({ example: '0919 000 9002' }) })
  .meta({ id: 'OtpStartRequest' });
export const OtpStartResponse = z
  .object({
    challenge_id: z.string(),
    phone: z.string().meta({ description: 'Normalized (09XXXXXXXXX)' }),
    expires_at: z.string(),
    dev_code: z.string().nullable().meta({ description: 'Mock auth only (never in production): the code that was "sent"' }),
  })
  .meta({ id: 'OtpStartResponse' });

export const RefreshBody = z.object({ refresh_token: z.string().min(16).max(512) }).meta({ id: 'RefreshRequest' });

export const SignOutBody = z
  .object({
    refresh_token: z
      .string()
      .min(16)
      .max(512)
      .optional()
      .meta({ description: 'Identifies the session when the access token is expired or missing' }),
    all: z.boolean().optional().meta({ description: 'Sign out every session of this account (needs a valid access token)' }),
  })
  .meta({ id: 'SignOutRequest' });

export const SignOutResponse = z
  .object({
    signed_out: z
      .enum(['session', 'all', 'none'])
      .meta({ description: '`none`: nothing valid identified a session (already signed out); safe to treat as success' }),
    devices_removed: z.number().int().min(0),
  })
  .meta({ id: 'SignOutResponse' });

export const DeviceUnregisterBody = z.object({ push_token: z.string().min(8).max(4096) }).meta({ id: 'DeviceUnregisterRequest' });
