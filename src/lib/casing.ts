/**
 * Wire casing (decision 4): snake_case is canonical. Some routes still accept the mobile app's camelCase keys on
 * input for compatibility, and a few frozen v1 responses keep the app's camelCase shapes (citizen request detail,
 * profile, interest/view counters; see docs/mobile-contract-gaps.md row 1). These helpers are the one place the
 * input conversion happens.
 */

/** `dateOfBirth` → `date_of_birth`, `party1FullName` → `party1_full_name`; snake_case passes through. */
export function snakeKey(k: string): string {
  return k
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/** Answer keys in either casing → snake_case (later duplicates do not overwrite an explicit snake_case key). */
export function normalizeAnswerKeys(answers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(answers)) {
    const s = snakeKey(k);
    if (s in out && k !== s) continue;
    out[s] = v;
  }
  return out;
}
