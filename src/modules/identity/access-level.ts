import { CITIZEN_CAPABILITY_REQUIREMENTS, STATUS, type AccessLevel, type Capability } from '../reference/data.ts';

/**
 * Alignment §4a. The tier is a property of the ACCOUNT; the gate is a property of the CATEGORY.
 * `Approved` (stored) and `Verified` (displayed) are the same state; every other account status is Unverified.
 * Guest (no session) is client-only and never a server value.
 */
export function accessLevelOf(status: string): AccessLevel {
  return status === STATUS.approved || status === STATUS.verified ? 'Verified' : 'Unverified';
}

const RANK: Record<AccessLevel, number> = { Unverified: 1, Verified: 2 };

export type Capabilities = Record<Capability, boolean>;

export function capabilitiesFor(level: AccessLevel): Capabilities {
  return Object.fromEntries(
    Object.entries(CITIZEN_CAPABILITY_REQUIREMENTS).map(([cap, needed]) => [cap, RANK[level] >= RANK[needed]]),
  ) as Capabilities;
}

export function hasCapability(status: string, cap: Capability): boolean {
  return capabilitiesFor(accessLevelOf(status))[cap];
}
