import { randomUUID } from 'node:crypto';
import { claimCellKey, claimMeasurementKey, compareTimestamps, manifestSchema, MemoryError } from '@nmm/contracts';
import type {
  ActiveClaim, ClaimVerdict, Decision, DecisionReviewProvider, JsonValue, MemoryViewStorage,
  OperationContext, PendingPremiseNotice, RecordRef, ReviewFilter,
} from '@nmm/contracts';
import { evaluateCondition } from './evaluate.js';
import { applyReviewAction, reduceReviewLifecycle } from './lifecycle.js';

export const decisionReviewManifest = manifestSchema.parse({
  id: 'decision-review', version: '0.1.0', hostApi: '^0.2.0',
  roles: ['decisionReview'], required: { decisionReview: true }, dependencies: {},
  capabilities: [], eventVersions: {
    'source.captured': [1], 'source.corrected': [1],
    'claim.confirmed': [1], 'claim.rejected': [1], 'review.reassigned': [1],
  }, stateSchemaVersion: 1, firstParty: true,
});

function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function claimSequence(storage: MemoryViewStorage, context: OperationContext, claim: ActiveClaim): Promise<number> {
  if (claim.revision > 1) {
    try {
      return await storage.readRevisionSequence(context, 'claim', { id: claim.id, revision: claim.revision });
    } catch (error) {
      if (!(error instanceof MemoryError) || error.code !== 'NOT_FOUND') throw error;
    }
  }
  return storage.readRevisionSequence(context, 'source', { id: claim.evidence.id, revision: claim.evidence.revision });
}

export function createDecisionReviewProvider(storage: MemoryViewStorage, scan: (value: JsonValue) => void,
  now: () => string = () => new Date().toISOString()): DecisionReviewProvider {
  return {
    async recordDecision(context, input) {
      scan(JSON.parse(JSON.stringify(input)) as JsonValue);
      return storage.recordDecision(context, { ...input, scope: context.scope, id: randomUUID(),
        revision: 1, recordedAt: now(), status: 'approved' });
    },
    async listReviews(context, filter) { return storage.listReviews(context, filter); },
    async listPendingPremises(context, filter: ReviewFilter = {}): Promise<PendingPremiseNotice[]> {
      if (filter.state !== undefined && filter.state !== 'open') return [];
      if (filter.escalationLevel !== undefined && filter.escalationLevel !== 0) return [];
      const [decisions, lineage] = await Promise.all([
        storage.listDecisions(context),
        storage.readClaimLineage(context),
      ]);
      const latest = decisions.filter(d => !decisions.some(other => other.id === d.id && other.revision > d.revision));
      const notices: PendingPremiseNotice[] = [];
      for (const decision of latest) {
        if (decision.status === 'cancelled' || !decision.condition) continue;
        if (filter.owner !== undefined && decision.owner !== filter.owner) continue;
        const evaluation = evaluateCondition(decision.condition, lineage);
        for (const premise of evaluation.pendingPremises) {
          const claim = lineage.find(item => item.id === premise.claimRef.id && item.revision === premise.claimRef.revision);
          if (!claim || !('recordedAt' in claim)) continue;
          notices.push({
            ...premise,
            scope: claim.scope,
            decisionId: decision.id,
            recordedAt: claim.recordedAt,
          });
        }
      }
      return notices.sort((left, right) => {
        const timeCmp = compareTimestamps(right.recordedAt, left.recordedAt);
        if (timeCmp !== 0) return timeCmp;
        const decisionCmp = compareLex(left.decisionId, right.decisionId);
        if (decisionCmp !== 0) return decisionCmp;
        const claimCmp = compareLex(left.claimRef.id, right.claimRef.id);
        if (claimCmp !== 0) return claimCmp;
        return right.claimRef.revision - left.claimRef.revision;
      });
    },
    async updateReview(context, id, action) {
      scan(JSON.parse(JSON.stringify(action)) as JsonValue);
      const review = (await storage.listReviews(context, {})).find(item => item.id === id);
      if (!review) throw new MemoryError('NOT_FOUND');
      // Only the current owner acknowledges, resolves or reassigns. Anyone else gets the answer for a missing review.
      if (review.owner !== context.assignment.subject) throw new MemoryError('NOT_FOUND');
      const updated = applyReviewAction(review, action, { subject: context.assignment.subject, recordedAt: now() });
      if (action.type !== 'resolve') return storage.updateReview(context, updated, review.state);
      const decision = await storage.readDecisionForReview(context, review.id);
      const status: Decision['status'] = ({ proceed: 'approved', revise: 'revision_required', cancel: 'cancelled' } as const)[action.outcome];
      return storage.resolveReview(context, updated, review.state, {
        ...decision, revision: decision.revision + 1, recordedAt: now(), status,
      });
    },
    async confirmClaim(context, claimId, verdict: ClaimVerdict) {
      return storage.confirmClaim(context, claimId, verdict, now());
    },
  };
}

/** Host-only post-commit subscriber. Reconciles the exact scope of the committed capture. */
export async function reviewCapture(storage: MemoryViewStorage, context: OperationContext, ref: RecordRef, sourcePrecedence: readonly string[] = []): Promise<void> {
  const sources = await storage.listSources(context);
  const trigger = sources.find(source => source.id === ref.id && source.revision === ref.revision);
  if (!trigger || trigger.scope.level !== context.scope.level || trigger.scope.companyId !== context.scope.companyId
    || ('teamId' in trigger.scope ? trigger.scope.teamId : undefined) !== ('teamId' in context.scope ? context.scope.teamId : undefined)
    || ('projectId' in trigger.scope ? trigger.scope.projectId : undefined) !== ('projectId' in context.scope ? context.scope.projectId : undefined)) throw new MemoryError('NOT_FOUND');
  const lineage = await storage.readClaimLineage(context);
  // M2 will replace unbounded reconciliation reads and quadratic scans.
  const current = await storage.queryClaims(context);
  // A rejected claim is never current, but rejecting a premise a decision cited is itself a change the owner must see.
  const latestRevision = new Map<string, ActiveClaim>();
  for (const claim of lineage) {
    if (!('type' in claim)) continue;
    const seen = latestRevision.get(claim.id);
    if (!seen || claim.revision > seen.revision) latestRevision.set(claim.id, claim);
  }
  const rejected = [...latestRevision.values()].filter(claim => claim.trustStatus === 'rejected');
  const changes = await Promise.all([...current, ...rejected].map(async claim => ({
    claim, sequence: await claimSequence(storage, context, claim),
  })));
  changes.sort((a, b) => a.sequence - b.sequence || a.claim.id.localeCompare(b.claim.id));
  const decisions = await storage.listDecisions(context);
  const latest = decisions.filter(d => !decisions.some(other => other.id === d.id && other.revision > d.revision));
  for (const decision of latest) {
    if (decision.status === 'cancelled') continue;
    const reviews = await storage.listReviews(context, {});
    let existing = reviews.find(r => r.decisionId === decision.id && (r.state === 'open' || r.state === 'acknowledged')) ?? null;
    const history = await storage.readReplayHistory(context, decision.id, decision.condition);
    const condition = decision.condition;
    const evaluation = condition ? evaluateCondition(condition, current, {
      sourcePrecedence, sourceKindOf: claim => sources.find(source => source.id === claim.evidence.id && source.revision === claim.evidence.revision)?.sourceKind,
    }) : undefined;
    const decisionSequence = await storage.readRevisionSequence(context, 'decision', { id: decision.id, revision: decision.revision });
    for (const { claim, sequence } of changes) {
      if (sequence <= decisionSequence) continue;
      const dependency = decision.evidenceRefs.some(premise => {
        const original = lineage.find(item => item.id === premise.id && item.revision === premise.revision);
        if (premise.id === claim.id && premise.revision < claim.revision) {
          // Confirming a cited proposal changes only who vouches for it, not what it says. A rejection or any other change is material.
          return !(original && 'type' in original && original.trustStatus === 'proposed' && claim.trustStatus === 'confirmed'
            && claimCellKey(original) === claimCellKey(claim) && claimMeasurementKey(original) === claimMeasurementKey(claim));
        }
        return original && 'type' in original && original.trustStatus === 'confirmed' &&
          claim.trustStatus === 'confirmed' && claim.conflicted && original.evidence.id !== claim.evidence.id &&
          claimCellKey(original) === claimCellKey(claim) && claimMeasurementKey(original) !== claimMeasurementKey(claim);
      });
      if (evaluation ? !evaluation.premiseClaims.some(premise => premise.id === claim.id && premise.revision === claim.revision) : !dependency) continue;
      const triggeringRevision = { id: claim.id, revision: claim.revision };
      const transition = reduceReviewLifecycle(decision, existing, {
        // The review clock starts when a person vouched for or rejected the claim, not when it was first proposed.
        triggeringRevision, recordedAt: claim.confirmedAt ?? claim.recordedAt, trustStatus: claim.trustStatus,
        ...(evaluation ? { evaluation } : { materialChange: dependency }),
      }, history);
      if (!transition.review || transition.action === 'no-op') continue;
      if (transition.action === 'create') existing = await storage.createReview(context, transition.review);
      else if (existing) existing = await storage.updateReview(context, transition.review, existing.state);
      history.push(triggeringRevision);
      if (existing?.state === 'superseded' || existing?.state === 'resolved') existing = null;
    }
  }
}
