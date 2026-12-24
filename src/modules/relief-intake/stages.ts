import type { IntakeData } from './schemas.ts';

type Stage = IntakeData['stage'];
/**
 * What "approved" and "given out" mean wherever relief requests are listed or counted (Sakuna live test, 25 Dec 2026).
 * A family has its pack only when it is recorded as received: until then a pack that left the warehouse is still an
 * approved request someone must finish.
 */
export const APPROVED_STAGES = ['approved', 'reserved', 'released', 'delivery_recorded'] as const satisfies readonly Stage[];
/** Of the approved ones, those whose pack left the warehouse and is not recorded as received. */
export const RELEASED_STAGES = ['released', 'delivery_recorded'] as const satisfies readonly Stage[];
export const GIVEN_OUT_STAGES = ['received'] as const satisfies readonly Stage[];
/** Whether a stage is one of a group's. */
export const inStages = (group: readonly Stage[], stage: Stage) => group.includes(stage);
