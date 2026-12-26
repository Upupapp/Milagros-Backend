import type { RepositoryFactory } from '../../ports/repository.ts';
import { resolveOfficeLabel } from '../reference/offices.ts';
import { C, type ProgramWindowRow } from '../../data/collections.ts';
import { AppError } from '../../lib/errors.ts';
import { canonicalFamily } from '../evacuees/identity.ts';
import { sameUnit } from '../relief/quantity.ts';
import { recipientAliases } from '../residents/identity-aliases.ts';
import { bodyHash } from '../relief-intake/service.ts';
import { ManualDecision, Claim } from '../relief-coverage/schemas.ts';
import { sameFamily } from '../relief-coverage/recipient.ts';
import { Material } from '../relief-rules/schemas.ts';
import { closedButHeld, publicationHolds } from '../relief-rules/holds.ts';
import { termsVersion } from '../tulong/windows.ts';
import { liveDefinition } from '../catalog/service.ts';

/** Internal canonical approved-owner binding. Caller establishes exact own/staff scope first.
 * No new eligibility/repeat calculation; source facts mirror normal physical authority.
 */
export async function recipientBinding(tx: RepositoryFactory, id: string, at: string) {
  const intake = await tx.repo(C.reliefIntakes).require(id),
    identity = await canonicalFamily(tx, intake.family_id),
    family = await tx.repo(C.families).require(intake.family_id);
  if (identity.owner_user_id !== intake.owner_user_id || identity.owner_account_id !== intake.owner_account_id)
    throw new AppError(409, 'RELIEF_QR_STALE', 'The owner changed. Reload the record and check it again.');
  const op = await tx.repo(C.reliefOperations).findOne({ intake_id: id }),
    saved = await tx.repo(C.reliefDecisions).findOne({ intake_id: id }),
    decision = saved ? ManualDecision.parse(saved.decision) : null;
  const reasons: string[] = [];
  if (!op) reasons.push('RELIEF_QR_MAPPING_REQUIRED');
  // A make-up pack is approved once the second person says so (NS-2, 25 Dec 2026): no code before that.
  if (!decision || decision.kind !== 'approve' || !decision.line || !decision.claim || (decision.make_up && !decision.make_up.approval))
    reasons.push('RELIEF_QR_APPROVAL_REQUIRED');
  if (identity.identity !== 'verified_account') reasons.push('RELIEF_QR_ACCOUNT_VERIFICATION_REQUIRED');
  const aliases = await recipientAliases(tx, Object.values(identity.member_keys)),
    headAliases = await recipientAliases(tx, [identity.member_keys[family.head_individual_id]!]);
  let claim = null,
    sourceCurrent = false,
    approvedFacts: Record<string, unknown> | null = null,
    sourceFacts: Record<string, unknown> | null = null,
    windowRow: ProgramWindowRow | null = null,
    recipientOkay = false;
  if (op && decision?.kind === 'approve' && decision.line && decision.claim) {
    const stored = await tx.repo(C.reliefCoverageClaims).findOne({ intake_id: id });
    if (
      !stored ||
      stored.id !== decision.claim.id ||
      decision.mapping_version !== op.mapping.version ||
      decision.publication.id !== op.mapping.publication.id
    )
      throw new AppError(
        503,
        'RELIEF_QR_SOURCE_UNAVAILABLE',
        "The approved claim's history cannot be confirmed right now. Try again shortly.",
      );
    claim = Claim.parse(stored.claim);
    if (
      claim.decision_id !== decision.id ||
      bodyHash({ ...claim, version: decision.claim.version, state: decision.claim.state }) !== bodyHash(decision.claim)
    )
      throw new AppError(503, 'RELIEF_QR_SOURCE_UNAVAILABLE', "This claim's details changed. Reload it and check again.");
    const members = await tx.repo(C.reliefCoverageClaimMembers).find({ where: { claim_id: claim.id }, limit: 501 });
    if (members.length > 500)
      throw new AppError(
        503,
        'RELIEF_QR_SOURCE_UNAVAILABLE',
        "The recipient's full history is needed and is not available. Try again shortly.",
      );
    recipientOkay = !aliases.ambiguous && !headAliases.ambiguous && members.some((m) => headAliases.keys.includes(m.member_key));
    const svc = await tx.repo(C.services).findOne({ key: op.mapping.program.key, kind: 'tulong' }),
      def = svc ? await liveDefinition(tx, svc) : null,
      window = await tx.repo(C.programWindows).findOne({ service_key: op.mapping.program.key });
    const office = def ? await resolveOfficeLabel(tx, def.office) : null;
    const publication = await tx.repo(C.reliefRulePublications).require(decision.publication.id),
      policy = Material.parse(publication.material.material),
      item = await tx.repo(C.reliefItems).require(decision.line.item_id),
      cycle = await tx.repo(C.reliefCycles).require(op.mapping.cycle.id),
      active = (await tx.repo(C.reliefRuleHeads).findOne({ program_key: op.mapping.program.key }))?.active,
      physicalReservation = (await tx.repo(C.reliefPhysicalStates).findOne({ intake_id: id }))?.data.reservation ?? null;
    sourceCurrent =
      svc?.status === 'Published' &&
      !!def &&
      office?.id === op.mapping.line.item.office.id &&
      publicationHolds(active, decision.publication, policy) &&
      identity.identity === 'verified_account' &&
      !aliases.ambiguous &&
      (await sameFamily(tx, identity, decision, stored, members)) &&
      sameUnit(item, decision.line.unit) &&
      item.active &&
      Date.parse(item.provenance.checked_at) <= Date.parse(at) &&
      closedButHeld(cycle, at, policy, physicalReservation);
    // Relief plan 4.2: the code stays usable when the rule is published again for the same item and unit, or the
    // operation is renamed or closed while the pack is held, and (R2 and R3, 25 Dec 2026) when the item is edited or the
    // family adds a newborn. The binding names the approved publication, the operation as mapped, and the item and the family
    // as approved, which are what it was before whenever nothing has changed, so existing codes keep working.
    const approvedVersions = {
      active: sourceCurrent ? publication.material : active,
      item_version: sourceCurrent ? decision.line.unit.item_version : item.version,
      cycle_version: sourceCurrent ? op.mapping.cycle.version : cycle.version,
    };
    // Decided 26 Dec 2026: the program as it was when the rule was published, so other slots, dates or conditions leave the code
    // usable as they leave the approval.
    approvedFacts = { ...approvedVersions, program: policy.eligibility };
    sourceFacts = {
      ...approvedVersions,
      service: svc?.published_version,
      definition: def,
      // The program's terms, not its count of applications (null: never changed, as codes made without a window have it).
      window: termsVersion(window) || null,
    };
    windowRow = window;
    if (!sourceCurrent) reasons.push('APPROVED_SOURCE_CHANGED');
  }
  if (!recipientOkay) reasons.push('RELIEF_QR_RECIPIENT_UNRESOLVED');
  if (intake.stage === 'cancelled') reasons.push('RELIEF_QR_REQUEST_CANCELLED');
  const bindingOf = (facts: Record<string, unknown> | null) =>
    bodyHash({
      owner: intake.owner_user_id,
      account: intake.owner_account_id,
      intake_id: id,
      identity: sourceCurrent && decision ? decision.identity_fingerprint : identity.fingerprint,
      member: family.head_individual_id,
      decision,
      op: op?.mapping,
      sourceFacts: facts,
    });
  const binding = bindingOf(approvedFacts),
    // Codes made before 27 Dec 2026 were bound to the program as it was when they were made, and before 25 Dec to the whole
    // window row: they go on working while that is as it was.
    older = [bindingOf(sourceFacts), ...(windowRow ? [bindingOf({ ...sourceFacts, window: windowRow })] : [])];
  return {
    intake,
    identity,
    op,
    decision,
    claim,
    member_id: family.head_individual_id,
    recipientOkay,
    sourceCurrent,
    binding,
    boundTo: (reference: { binding: string }) => reference.binding === binding || older.includes(reference.binding),
    reasons,
    eligible: reasons.length === 0,
  };
}
