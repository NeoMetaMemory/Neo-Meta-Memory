import { MemoryError } from '@nmm/contracts';
import type { Scope, MemoryViewStorage, OperationContext, RecordRef } from '@nmm/contracts';
import { captureManifest, deterministicCapture, rejectingSecretScanner, scannerManifest, scanSecrets, scanJsonSecrets, wrapUntrustedContent } from '@nmm/capture';
import { LibsqlStorage, storageManifest } from '@nmm/storage-libsql';
import { createKeywordProvider, createWikiProvider, retrievalManifest, wikiManifest } from '@nmm/retrieval-keyword';
import { createDecisionReviewProvider, decisionReviewManifest, reviewCapture, evaluateCondition } from '@nmm/decision-review';
import { createHandoffProvider, handoffManifest } from '@nmm/handoff';
import { ProviderRegistry, scopeKey } from './registry.js';
import { DurableEventDispatcher } from './events.js';

/** First-party composition root. Only the capture pipeline receives the attestation identity. */
export function createCaptureHost(directory: string, companySystemOfRecord: Readonly<Record<string, { readonly sourceKinds: readonly string[]; readonly ingestionRoles: readonly string[]; readonly sourcePrecedence?: readonly string[] }>>, now?: () => string) {
  const policies = new Map(Object.entries(companySystemOfRecord).map(([id, policy]) => [id, Object.freeze({
    sourceKinds: Object.freeze([...policy.sourceKinds]), ingestionRoles: Object.freeze([...policy.ingestionRoles]),
    sourcePrecedence: Object.freeze([...(policy.sourcePrecedence ?? [])]),
  })]));
  const systemOfRecordKinds = (companyId: string): readonly string[] => policies.get(companyId)?.sourceKinds ?? [];
  const ingestionRoles = (companyId: string): readonly string[] => policies.get(companyId)?.ingestionRoles ?? [];
  const sourcePrecedence = (companyId: string): readonly string[] => policies.get(companyId)?.sourcePrecedence ?? [];
  const capability = Object.freeze(Object.create(null) as object);
  const storage = new LibsqlStorage(directory, { systemOfRecordKinds, ingestionRoles, systemCaptureCapability: capability,
    onOutboxCommit: scope => { void dispatcher.trigger(scope); } });
  const reviewQueues = new Map<string, Promise<unknown>>();
  /** Scopes whose last confirmation could not reconcile reviews. Content is never recorded. */
  const reconciliationFailures = new Set<string>();
  async function serializeReview<T>(scope: Scope, operation: () => Promise<T>): Promise<T> {
    const key = scopeKey(scope);
    const previous = reviewQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    reviewQueues.set(key, next);
    try { return await next; } finally { if (reviewQueues.get(key) === next) reviewQueues.delete(key); }
  }
  // Only a successful host capture or claim confirmation can enter this internal, scoped review path.
  const reconcile = async (context: OperationContext, ref: RecordRef): Promise<void> => {
    if (!await registry.subscriptionAvailable(context.scope, decisionReviewManifest.id)) return;
    const internal: OperationContext = { scope: context.scope, assignment: {
      ...context.assignment, operations: ['read', 'review'], readScopes: [],
    } };
    await reviewCapture(viewStorage, internal, ref, sourcePrecedence(context.scope.companyId));
  };
  const afterCapture = (context: OperationContext, ref: RecordRef): Promise<void> =>
    serializeReview(context.scope, () => reconcile(context, ref));
  const registry = new ProviderRegistry({
    [storageManifest.id]: '@nmm/storage-libsql',
    [captureManifest.id]: '@nmm/capture',
    [scannerManifest.id]: '@nmm/capture',
    [retrievalManifest.id]: { packageName: '@nmm/retrieval-keyword', approvedCapabilities: { retrieval: ['keyword'] } },
    [wikiManifest.id]: '@nmm/retrieval-keyword',
    [decisionReviewManifest.id]: '@nmm/decision-review',
    [handoffManifest.id]: '@nmm/handoff',
  }, undefined, undefined, { capability, deterministicProvider: deterministicCapture, storage, systemOfRecordKinds, ingestionRoles, afterCapture, now });
  const dispatcher = new DurableEventDispatcher(registry, (consumer, scope) => storage.createConsumer(consumer, scope));
  void dispatcher.start();
  const viewStorage: MemoryViewStorage = {
    queryClaims: (ctx, query) => registry.runRequired(ctx.scope, 'storage', p => p.queryClaims(ctx, query)),
    readRevisionSequence: (ctx, kind, ref) => registry.runRequired(ctx.scope, 'storage', p => p.readRevisionSequence(ctx, kind, ref)),
    listSources: ctx => registry.runRequired(ctx.scope, 'storage', p => p.listSources(ctx)),
    cite: (ctx, ref, asOf) => registry.runRequired(ctx.scope, 'storage', p => p.cite(ctx, ref, asOf)),
    readClaimLineage: ctx => registry.runRequired(ctx.scope, 'storage', p => p.readClaimLineage(ctx)),
    listDecisions: ctx => registry.runRequired(ctx.scope, 'storage', p => p.listDecisions(ctx)),
    recordDecision: (ctx, decision) => registry.runRequired(ctx.scope, 'storage', p => p.recordDecision(ctx, decision)),
    listReviews: (ctx, filter) => registry.runRequired(ctx.scope, 'storage', p => p.listReviews(ctx, filter)),
    updateReview: (ctx, review, state) => registry.runRequired(ctx.scope, 'storage', p => p.updateReview(ctx, review, state)),
    readDecisionForReview: (ctx, id) => registry.runRequired(ctx.scope, 'storage', p => p.readDecisionForReview(ctx, id)),
    resolveReview: (ctx, review, state, decision) => registry.runRequired(ctx.scope, 'storage', p => p.resolveReview(ctx, review, state, decision)),
    createReview: (ctx, review) => registry.runRequired(ctx.scope, 'storage', p => p.createReview(ctx, review)),
    readReplayHistory: (ctx, id, condition) => registry.runRequired(ctx.scope, 'storage', p => p.readReplayHistory(ctx, id, condition)),
    confirmClaim: (ctx, claimId, verdict, recordedAt) => registry.runRequired(ctx.scope, 'storage', p => p.confirmClaim(ctx, claimId, verdict, recordedAt)),
    recordWork: (ctx, entry) => registry.runRequired(ctx.scope, 'storage', p => p.recordWork(ctx, entry)),
    listWorkLog: ctx => registry.runRequired(ctx.scope, 'storage', p => p.listWorkLog(ctx)),
    readHandoffReviews: ctx => registry.runRequired(ctx.scope, 'storage', p => p.readHandoffReviews(ctx)),
  };
  const retrieval = createKeywordProvider(viewStorage, sourcePrecedence);
  const wiki = createWikiProvider(viewStorage, wrapUntrustedContent, sourcePrecedence);
  const reviewProvider = createDecisionReviewProvider(viewStorage, value => {
    if (scanJsonSecrets(value).length) throw new MemoryError('INVALID', 'Decision or review requires secret handling');
  }, now);
  const decisionReview: typeof reviewProvider = {
    ...reviewProvider,
    listPendingPremises: (ctx, filter) => reviewProvider.listPendingPremises({
      scope: ctx.scope,
      assignment: { ...ctx.assignment, operations: ['read', 'review'], readScopes: [] },
    }, filter),
    updateReview: (ctx, id, action) => serializeReview(ctx.scope, () => reviewProvider.updateReview(ctx, id, action)),
    confirmClaim: (ctx, claimId, verdict) => serializeReview(ctx.scope, async () => {
      const updated = await reviewProvider.confirmClaim(ctx, claimId, verdict);
      if (updated.trustStatus === 'confirmed') {
        // The confirmation is already committed. Like a capture, a failed reconciliation does not fail the caller:
        // it is counted and logged without content, and a repeat of the same confirm reconciles again.
        try {
          await reconcile(ctx, updated.evidence);
          reconciliationFailures.delete(scopeKey(ctx.scope));
        } catch {
          reconciliationFailures.add(scopeKey(ctx.scope));
          console.error('Post-confirmation review reconciliation failed; retry pending');
        }
      }
      return updated;
    }),
  };
  const handoff = createHandoffProvider(viewStorage, scanSecrets, wrapUntrustedContent, (decisions, claims) =>
    decisions.filter(decision => decision.condition && !decisions.some(other => other.id === decision.id && other.revision > decision.revision))
      .flatMap(decision => evaluateCondition(decision.condition!, claims).pendingPremises.flatMap(premise => {
        const claim = claims.find(item => item.id === premise.claimRef.id && item.revision === premise.claimRef.revision);
        return claim && 'recordedAt' in claim ? [{ ...premise, scope: claim.scope, decisionId: decision.id, recordedAt: claim.recordedAt }] : [];
      })));
  const registerScope = (scope: Scope) => {
    registry.register(scope, storageManifest, { storage }, '@nmm/storage-libsql');
    registry.register(scope, captureManifest, { capture: deterministicCapture }, '@nmm/capture');
    registry.register(scope, scannerManifest, { secretScanner: rejectingSecretScanner }, '@nmm/capture');
    registry.register(scope, retrievalManifest, { retrieval }, '@nmm/retrieval-keyword');
    registry.register(scope, wikiManifest, { wiki }, '@nmm/retrieval-keyword');
    registry.register(scope, decisionReviewManifest, { decisionReview }, '@nmm/decision-review');
    registry.register(scope, handoffManifest, { handoff }, '@nmm/handoff');
  };
  const close = async () => {
    await dispatcher.close();
    await storage.close();
  };
  return { registry, storage, registerScope, dispatcher, close };
}
