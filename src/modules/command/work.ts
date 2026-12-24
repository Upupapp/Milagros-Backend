import { C, type CommandCaseRow } from '../../data/collections.ts';
import type { RepositoryFactory } from '../../ports/repository.ts';
import { can, type Person } from '../access/engine.ts';
import { item, viewableFilters } from './access.ts';

/** Phases that still need staff work (closed and legacy_closed do not). */
const ACTIVE = ['received', 'validated', 'dispatched', 'responding', 'closure_review'] as const;

/**
 * A received report already reviewed as a duplicate or not actionable: there is nothing left to validate, it only waits
 * to be closed. So it is not counted as received (awaiting validation).
 */
export const reviewedNoTeam = (row: { phase: CommandCaseRow['phase']; triage: Pick<TriageRow, 'decision'> | null }) =>
  row.phase === 'received' && (row.triage?.decision === 'duplicate' || row.triage?.decision === 'not_actionable');
type TriageRow = NonNullable<CommandCaseRow['triage']>;

/** The Command & response action the case waits on, matching `mutate`'s required action per step. */
function nextAction(row: Pick<CommandCaseRow, 'phase' | 'triage'>): 'Verify' | 'Dispatch' | 'Respond' | 'Close' | null {
  switch (row.phase) {
    // A duplicate / not-actionable triage waits on a closure proposal (Respond); anything else on triage (Verify).
    case 'received':
      return reviewedNoTeam(row) ? 'Respond' : 'Verify';
    case 'validated':
      return 'Dispatch';
    case 'dispatched':
    case 'responding':
      return 'Respond';
    case 'closure_review':
      return 'Close';
    default:
      return null;
  }
}

/**
 * Dashboard counts of command cases in the person's offices, events and barangays; null without Command & response View.
 * `received` counts only reports waiting for triage (`triage` null: never triaged, or edited/reopened since): a received
 * case already triaged as duplicate, not actionable (waiting on closure) or needs information is active, but not new.
 */
export async function commandCounts(person: Person, tx: RepositoryFactory) {
  const filters = await viewableFilters(person, tx);
  if (!filters) return null;
  const cases = tx.repo(C.commandCases);
  const byPhase = await cases.countBy('phase', { in: filters });
  const untriaged = await cases.countBy('phase', { in: { ...filters, phase: ['received'] }, where: { triage: null } });
  return { received: untriaged['received'] ?? 0, active: ACTIVE.reduce((s, p) => s + (byPhase[p] ?? 0), 0) };
}

/** Active command cases waiting on an action this person holds, as work-queue items (portal opens them by case id). */
export async function commandWorkItems(person: Person, tx: RepositoryFactory) {
  const filters = await viewableFilters(person, tx);
  if (!filters) return [];
  const rows = await tx
    .repo(C.commandCases)
    .project({ in: { ...filters, phase: [...ACTIVE] } }, [
      'id',
      'ref',
      'assessment',
      'reporter',
      'barangay',
      'phase',
      'triage',
      'updated_at',
    ]);
  return rows.flatMap((r) => {
    const action = nextAction(r);
    if (!action || !can(person, 'sakuna', item, action)) return [];
    return [
      {
        kind: 'command_incident',
        id: r.id,
        ref: r.ref,
        title: r.assessment.title,
        who: r.reporter,
        barangay: r.barangay,
        status: r.phase,
        since: r.updated_at,
        action,
        link: `/sakuna/command-and-response/incident/${r.id}`,
      },
    ];
  });
}
