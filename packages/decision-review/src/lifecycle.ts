import { randomUUID } from 'node:crypto';
import { MemoryError, reviewSchema } from '@nmm/contracts';
import type { Decision, RecordRef, Review, ReviewAction, ReviewEntry } from '@nmm/contracts';
import type { ConditionEvaluation, TrustStatus } from './evaluate.js';

export type ReviewTransitionAction = 'create' | 'append' | 'supersede' | 'no-op';

export interface ReviewTrigger {
  readonly triggeringRevision: RecordRef;
  readonly recordedAt: string;
  readonly trustStatus: TrustStatus;
  readonly evaluation?: ConditionEvaluation;
  /** Used when decision.condition is absent (qualitative dependency). */
  readonly materialChange?: boolean;
}

export interface ReduceReviewOptions {
  /** Deadline assigned when creating a new review; defaults to recordedAt + 24h. */
  readonly deadlineMs?: number;
  readonly newReviewId?: () => string;
}

export interface ReviewTransition {
  readonly action: ReviewTransitionAction;
  readonly review: Review | null;
  readonly notifyOwner: boolean;
  readonly pendingPremise: boolean;
  readonly reason: string;
}

const DEFAULT_DEADLINE_MS = 24 * 60 * 60 * 1000;

function isActiveReview(review: Review | null): review is Review {
  return review !== null && (review.state === 'open' || review.state === 'acknowledged');
}

function hasRevision(review: Review, ref: RecordRef): boolean {
  return review.entries.some(
    entry => entry.triggeringRevision.id === ref.id && entry.triggeringRevision.revision === ref.revision,
  );
}

function buildTriggerReason(decision: Decision, trigger: ReviewTrigger): string {
  if (!decision.condition) {
    return 'Material change to qualitative dependency requires owner judgment';
  }
  const evaluation = trigger.evaluation;
  if (!evaluation) {
    throw new MemoryError('INVALID', 'Condition evaluation required for structured decision');
  }
  if (evaluation.status === 'violated') {
    return `Condition violated (${decision.condition.metric} ${decision.condition.operator} ${JSON.stringify(decision.condition.value)})`;
  }
  if (evaluation.status === 'not_evaluable') {
    return `Condition not evaluable (${evaluation.reason ?? 'unknown'}): owner judgment required`;
  }
  return 'Conflicting confirmed claims require owner judgment';
}

function shouldFlagStructuredReview(evaluation: ConditionEvaluation): boolean {
  return evaluation.status === 'violated' || evaluation.status === 'not_evaluable' || evaluation.conflicted;
}

function computeDeadline(recordedAt: string, deadlineMs: number): string {
  const base = Date.parse(recordedAt);
  if (Number.isNaN(base)) {
    throw new MemoryError('INVALID', 'Invalid trigger timestamp');
  }
  return new Date(base + deadlineMs).toISOString();
}

/**
 * Pure review lifecycle reducer. Never mutates or executes the decision's business action.
 */
export function reduceReviewLifecycle(
  decision: Readonly<Decision>,
  existingReview: Review | null,
  trigger: ReviewTrigger,
  options: ReduceReviewOptions = {},
): ReviewTransition {
  const activeReview = isActiveReview(existingReview) ? existingReview : null;
  const triggeringRevision: RecordRef = {
    id: trigger.triggeringRevision.id,
    revision: trigger.triggeringRevision.revision,
  };

  if (activeReview && hasRevision(activeReview, triggeringRevision)) {
    return {
      action: 'no-op',
      review: activeReview,
      notifyOwner: false,
      pendingPremise: false,
      reason: 'duplicate_triggering_revision',
    };
  }

  if (trigger.trustStatus !== 'confirmed') {
    const pendingPremise = trigger.trustStatus === 'proposed'
      && (trigger.evaluation ? trigger.evaluation.pendingPremises.length > 0 : Boolean(trigger.materialChange));
    return {
      action: 'no-op',
      review: activeReview,
      notifyOwner: false,
      pendingPremise,
      reason: trigger.trustStatus === 'proposed' ? 'proposed_claim_cannot_trigger_review' : 'rejected_claim_ignored',
    };
  }

  if (decision.condition) {
    const evaluation = trigger.evaluation;
    if (!evaluation) {
      throw new MemoryError('INVALID', 'Condition evaluation required for structured decision');
    }

    if (!shouldFlagStructuredReview(evaluation)) {
      if (activeReview) {
        const superseded: Review = reviewSchema.parse({
          ...activeReview,
          state: 'superseded',
        });
        return {
          action: 'supersede',
          review: superseded,
          notifyOwner: true,
          pendingPremise: false,
          reason: 'premise_returned_within_condition',
        };
      }
      return {
        action: 'no-op',
        review: null,
        notifyOwner: false,
        pendingPremise: false,
        reason: 'condition_satisfied',
      };
    }
  } else if (!trigger.materialChange) {
    return {
      action: 'no-op',
      review: activeReview,
      notifyOwner: false,
      pendingPremise: false,
      reason: 'no_material_change',
    };
  }

  const entryReason = buildTriggerReason(decision, trigger);
  const entry: ReviewEntry = {
    triggeringRevision,
    reason: entryReason,
    recordedAt: trigger.recordedAt,
  };

  if (activeReview) {
    const updated: Review = reviewSchema.parse({
      ...activeReview,
      entries: [...activeReview.entries, entry],
    });
    return {
      action: 'append',
      review: updated,
      notifyOwner: true,
      pendingPremise: false,
      reason: 'appended_to_open_review',
    };
  }

  const deadline = computeDeadline(trigger.recordedAt, options.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const created: Review = reviewSchema.parse({
    id: (options.newReviewId ?? randomUUID)(),
    scope: decision.scope,
    decisionId: decision.id,
    ...(decision.condition ? { condition: decision.condition } : {}),
    state: 'open',
    entries: [entry],
    owner: decision.owner,
    escalationLevel: 0,
    deadline,
  });

  return {
    action: 'create',
    review: created,
    notifyOwner: true,
    pendingPremise: false,
    reason: 'review_created',
  };
}

/** Apply an owner/supervisor action without changing the decision's business action. */
export function applyReviewAction(review: Readonly<Review>, action: ReviewAction): Review {
  if (review.state === 'resolved' || review.state === 'superseded') {
    throw new MemoryError('CONFLICT', `Cannot ${action.type} a ${review.state} review`);
  }
  switch (action.type) {
    case 'acknowledge':
      return reviewSchema.parse({ ...review, state: 'acknowledged' });
    case 'resolve':
      return reviewSchema.parse({ ...review, state: 'resolved', outcome: action.outcome });
    case 'reassign': {
      const nextOwner = action.owner.trim();
      if (!nextOwner) throw new MemoryError('INVALID', 'New owner must be nonempty');
      return reviewSchema.parse({ ...review, owner: nextOwner });
    }
  }
}
