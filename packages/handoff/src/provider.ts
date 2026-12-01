import { handoffReviewSummarySchema, manifestSchema, MemoryError } from '@nmm/contracts';
import type { ActiveClaim, Claim, Decision, HandoffProvider, MemoryViewStorage } from '@nmm/contracts';
import type { PendingPremiseInput, UntrustedContentWrapper } from './handoff.js';
import { buildHandoff, toHandoffResult } from './handoff.js';
import { validateWorkLogEntry } from './work-log.js';
import type { WorkLogSecretScanner } from './work-log.js';

export const handoffManifest = manifestSchema.parse({
  id: 'handoff', version: '0.1.0', hostApi: '^0.2.0',
  roles: ['handoff'], required: { handoff: false }, dependencies: {},
  capabilities: [], eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
});

export function createHandoffProvider(storage: MemoryViewStorage, scanner: WorkLogSecretScanner, wrap: UntrustedContentWrapper, pending: (decisions: Decision[], claims: Claim[]) => PendingPremiseInput[]): HandoffProvider {
  return {
    async recordWork(context, projectId, input) {
      return storage.recordWork(context, validateWorkLogEntry({ ...input, projectId }, context.assignment, scanner), input.requestKey);
    },
    async handoff(context, projectId) {
      if (context.scope.level !== 'project' || context.scope.projectId !== projectId) throw new MemoryError('NOT_FOUND');
      const [decisions, reviews, claims, workLog, current] = await Promise.all([
        storage.listDecisions(context), storage.readHandoffReviews(context),
        storage.readClaimLineage(context), storage.listWorkLog(context), storage.queryClaims(context),
      ]);
      const canReview = context.assignment.operations.includes('review') &&
        context.scope.companyId === context.assignment.companyId && context.scope.teamId === context.assignment.teamId &&
        context.scope.projectId === context.assignment.projectId;
      const visibleReviews = canReview ? reviews : [];
      const activeReviews = reviews.filter(review => review.state === 'open' || review.state === 'acknowledged');
      const visibleActiveReviews = canReview ? activeReviews : [];
      const view = buildHandoff({
        scopeFiltered: true, projectScope: context.scope,
        allowedScopes: [{ level: 'project', companyId: context.assignment.companyId, teamId: context.assignment.teamId, projectId: context.assignment.projectId }, ...(context.assignment.readScopes ?? [])], decisions, reviews: visibleReviews, claims, workLog,
        pendingPremises: pending(decisions, current).filter(premise => canReview || !reviews.some(review =>
          review.entries.some(entry => entry.triggeringRevision.id === premise.claimRef.id &&
            entry.triggeringRevision.revision === premise.claimRef.revision))),
        openQuestions: [...visibleActiveReviews.flatMap(review => review.entries.filter(entry => !entry.reassignment).map(entry => ({
          scope: review.scope, ref: entry.triggeringRevision, text: entry.reason, recordedAt: entry.recordedAt,
        }))), ...current.filter((claim): claim is ActiveClaim & { value: string } => claim.type === 'interpretation'
          && claim.trustStatus !== 'rejected' && typeof claim.value === 'string' && claim.value.trim().endsWith('?')).map(claim => ({
          scope: claim.scope, ref: { id: claim.id, revision: claim.revision }, text: claim.value, recordedAt: claim.recordedAt,
        })), ...workLog.flatMap(entry => entry.open.filter(text => text.trim().endsWith('?')).map(text => ({
          scope: entry.scope, ref: { id: entry.id, revision: 1 }, text, recordedAt: entry.recordedAt,
        })))],
      });
      return { ...toHandoffResult(view),
        openReviews: canReview ? [...view.openReviews] : activeReviews.map(({ id, decisionId, state, escalationLevel }) =>
          handoffReviewSummarySchema.parse({ id, decisionId, state, escalationLevel })),
        openQuestions: view.openQuestions.map(item => wrap(item.text, { ...item.ref!, scope: item.scope,
          sourceKind: 'open_question', ...(item.recordedAt ? { recordedAt: item.recordedAt } : {}) })),
        openWork: view.openWork.map(item => wrap(item.text, { id: item.workLogEntryId ?? item.ref!.id,
          revision: item.workLogEntryId ? 1 : item.ref!.revision, scope: item.scope, sourceKind: 'open_work',
          ...(item.recordedAt ? { recordedAt: item.recordedAt } : {}) })),
      };
    },
  };
}

