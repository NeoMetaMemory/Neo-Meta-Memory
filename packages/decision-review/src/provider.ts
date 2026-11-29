import { randomUUID } from 'node:crypto';
import { manifestSchema, MemoryError } from '@nmm/contracts';
import type { DecisionReviewProvider, MemoryViewStorage, OperationContext, RecordRef, JsonValue } from '@nmm/contracts';
import { evaluateCondition } from './evaluate.js';
import { applyReviewAction, reduceReviewLifecycle } from './lifecycle.js';

export const decisionReviewManifest = manifestSchema.parse({
  id: 'decision-review', version: '0.1.0', hostApi: '^0.2.0',
  roles: ['decisionReview'], required: { decisionReview: true }, dependencies: {},
  capabilities: [], eventVersions: { 'source.captured': [1], 'source.corrected': [1] }, stateSchemaVersion: 1, firstParty: true,
});

export function createDecisionReviewProvider(storage: MemoryViewStorage, scan: (value: JsonValue) => void): DecisionReviewProvider {
  return {
    async recordDecision(context, input) {
      scan(JSON.parse(JSON.stringify(input)) as JsonValue);
      return storage.recordDecision(context, { ...input, scope: context.scope, id: randomUUID(),
        revision: 1, recordedAt: new Date().toISOString(), status: 'approved' });
    },
    async listReviews(context, filter) { return storage.listReviews(context, filter); },
    async updateReview(context, id, action) {
      scan(JSON.parse(JSON.stringify(action)) as JsonValue);
      const review = (await storage.listReviews(context, {})).find(item => item.id === id);
      if (!review) throw new MemoryError('NOT_FOUND');
      if (action.type === 'resolve' && review.owner !== context.assignment.subject) throw new MemoryError('NOT_FOUND');
      return storage.updateReview(context, applyReviewAction(review, action), review.state);
    },
  };
}

/** Host-only post-commit subscriber. Its context is scoped to the committed project. */
export async function reviewCapture(storage: MemoryViewStorage, context: OperationContext, ref: RecordRef): Promise<void> {
  const sources = await storage.listSources(context);
  if (sources.some(source => source.id === ref.id && source.revision > ref.revision)) return;
  const lineage = await storage.readClaimLineage(context);
  const changes = lineage.filter(claim => 'value' in claim && claim.evidence.id === ref.id &&
    claim.evidence.revision === ref.revision);
  const decisions = await storage.listDecisions(context);
  const latest = decisions.filter(d => !decisions.some(other => other.id === d.id && other.revision > d.revision));
  for (const decision of latest) {
    if (decision.status === 'cancelled') continue;
    const reviews = await storage.listReviews(context, {});
    const existing = reviews.find(r => r.decisionId === decision.id && (r.state === 'open' || r.state === 'acknowledged')) ?? null;
    const history = await storage.readReplayHistory(context, decision.id, decision.condition);
    for (const claim of changes) {
      if (!('value' in claim)) continue;
      const condition = decision.condition;
      const dependency = decision.evidenceRefs.some(premise => premise.id === claim.id && premise.revision < claim.revision);
      if (condition ? claim.metric !== condition.metric || claim.subject !== condition.subject || claim.type !== 'outcome' : !dependency) continue;
      const transition = reduceReviewLifecycle(decision, existing, {
        triggeringRevision: { id: claim.id, revision: claim.revision },
        recordedAt: claim.recordedAt, trustStatus: claim.trustStatus,
        ...(condition ? { evaluation: evaluateCondition(condition, lineage) } : { materialChange: dependency }),
      }, history);
      if (!transition.review || transition.action === 'no-op') continue;
      if (transition.action === 'create') await storage.createReview(context, transition.review);
      else if (existing) await storage.updateReview(context, transition.review, existing.state);
      break;
    }
  }
}

