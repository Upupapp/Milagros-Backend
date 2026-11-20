/**
 * Historical imports (Kim, 20 Nov 2026): every kind of import. A new kind is one handler file (./kinds.ts) and one
 * line here.
 */
import { disastersImport } from './disasters.ts';
import { evacueesImport } from './evacuees.ts';
import { incidentsImport } from './incidents.ts';
import type { ImportHandler } from './kinds.ts';
import { residentsImport } from './residents.ts';
import { tulongHistoryImport } from './tulong-history.ts';

export const KINDS: readonly ImportHandler[] = [residentsImport, tulongHistoryImport, disastersImport, incidentsImport, evacueesImport];
export const KIND_KEYS = KINDS.map((k) => k.kind) as [string, ...string[]];
export const handlerOf = (kind: string): ImportHandler | undefined => KINDS.find((k) => k.kind === kind);
