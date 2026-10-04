// Mirrors the Admin Portal's access types (src/app/core/access.ts @ b1d66a5).
export type Scope = 'lgu' | string[];

export interface TabGrant {
  /** Sub function slugs the person may open. */
  subs: string[];
  /** Item name → actions. For tabs without items, the key is the sub function label. */
  items: Record<string, string[]>;
}

export interface Person {
  id: string;
  name: string;
  role: string;
  roleKey?: string;
  superAdmin: boolean;
  scope: Scope;
  tabs: Record<string, TabGrant>;
}
