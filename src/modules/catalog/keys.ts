import { snakeKey } from '../../lib/casing.ts';
import type { ServiceDefinition } from './portal/service-def.ts';

/**
 * Canonical keys are snake_case (decision 4, Aryhan 4 Oct 2026). The mobile app still sends camelCase field keys
 * (`dateOfBirth`) and the service key `mcro_live_birth`; both are accepted on input and normalized here.
 * The list is kept in docs/mobile-contract-gaps.md.
 */
const SERVICE_KEY_ALIASES: Record<string, string> = {
  mcro_live_birth: 'dokyu_mcro_live_birth',
  mcro_death_certificate: 'dokyu_mcro_death_certificate',
};
const CANON_TO_ALIAS = Object.fromEntries(Object.entries(SERVICE_KEY_ALIASES).map(([a, c]) => [c, a]));

export const canonicalServiceKey = (k: string) => SERVICE_KEY_ALIASES[k] ?? k;
/** The key the mobile app knows a service by, when it differs from the canonical one. */
export const mobileServiceKey = (k: string): string | null => CANON_TO_ALIAS[k] ?? null;

/** Rewrites field keys and the keys other fields point at (derivedFromKey, visibleWhenKey) to snake_case. */
export function normalizeDefinitionKeys<T extends Pick<ServiceDefinition, 'key' | 'formSpec'>>(def: T): T {
  return {
    ...def,
    key: canonicalServiceKey(def.key),
    formSpec: {
      ...def.formSpec,
      steps: (def.formSpec?.steps ?? []).map((s) => ({
        ...s,
        fields: s.fields.map((f) => ({
          ...f,
          key: snakeKey(f.key),
          ...(f.derivedFromKey ? { derivedFromKey: snakeKey(f.derivedFromKey) } : {}),
          ...(f.visibleWhenKey ? { visibleWhenKey: snakeKey(f.visibleWhenKey) } : {}),
        })),
      })),
    },
  };
}
