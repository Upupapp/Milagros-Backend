import { randomUUID } from 'node:crypto';

/** Primary-key generator (uuid now and in Postgres later). */
export interface IdGen {
  uuid(): string;
}

export const randomIdGen: IdGen = { uuid: () => randomUUID() };

/** Deterministic ids for tests: 00000000-0000-4000-8000-000000000001, …002, … */
export class SequentialIdGen implements IdGen {
  private n = 0;
  uuid(): string {
    this.n += 1;
    return `00000000-0000-4000-8000-${this.n.toString(16).padStart(12, '0')}`;
  }
}
