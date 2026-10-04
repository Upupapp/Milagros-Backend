/** Drops keys whose value is `undefined` (PATCH bodies: absent means "leave unchanged"; `null` still clears). */
export function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
