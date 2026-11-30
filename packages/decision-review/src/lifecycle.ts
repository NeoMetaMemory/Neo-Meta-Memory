import { randomUUID } from 'node:crypto';
import { addTimestampMilliseconds, idSchema, MemoryError, normalizeCondition, reviewSchema } from '@nmm/contracts';
import type { Condition, Decision, RecordRef, Review, ReviewAction, ReviewEntry } from '@nmm/contracts';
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

function sameRecordRef(left: RecordRef, right: RecordRef): boolean {
  return left.id.toLowerCase() === right.id.toLowerCase() && left.revision === right.revision;
}

function hasRevision(review: Review, ref: RecordRef): boolean {
  if (review.entries.some(entry => sameRecordRef(entry.triggeringRevision, ref))) return true;
  return review.supersededBy !== undefined && sameRecordRef(review.supersededBy, ref);
}

function conditionsEqual(left: Condition | undefined, right: Condition | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  const a = normalizeCondition(left);
  const b = normalizeCondition(right);
  return a.metric === b.metric
    && a.subject === b.subject
    && a.operator === b.operator
    && JSON.stringify(a.value) === JSON.stringify(b.value)
    && a.units === b.units
    && a.period.start === b.period.start
    && a.period.end === b.period.end
    && a.aggregation === b.aggregation;
}

function assertReviewMatchesDecision(decision: Readonly<Decision>, review: Review): void {
  if (review.decisionId.toLowerCase() !== decision.id.toLowerCase()) {
    throw new MemoryError('INVALID', 'Review belongs to a different decision');
  }
  if (!conditionsEqual(decision.condition, review.condition)) {
    throw new MemoryError('INVALID', 'Review condition does not match decision condition');
  }
}

function buildTriggerReason(decision: Decision, trigger: ReviewTrigger): string {
  if (!decision.condition) {
    if (trigger.trustStatus === 'rejected') return 'A premise this decision cited was rejected and requires owner judgment';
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

/**
 * Pure review lifecycle reducer. Never mutates or executes the decision's business action.
 *
 * @param historicalTriggeringRevisions Required full set of historical triggering revisions
 * already seen for this decision + condition (sourced from persistent storage, where a unique
 * index enforces deduplication). The reducer never creates a review for a revision already in this set.
 */
export function reduceReviewLifecycle(
  decision: Readonly<Decision>,
  existingReview: Review | null,
  trigger: ReviewTrigger,
  historicalTriggeringRevisions: readonly RecordRef[],
  options: ReduceReviewOptions = {},
): ReviewTransition {
  if (!Array.isArray(historicalTriggeringRevisions)) {
    throw new MemoryError('INVALID', 'historicalTriggeringRevisions is required');
  }
  if (existingReview !== null) {
    assertReviewMatchesDecision(decision, existingReview);
  }
  const activeReview = isActiveReview(existingReview) ? existingReview : null;
  const triggeringRevision: RecordRef = {
    id: idSchema.parse(trigger.triggeringRevision.id),
    revision: trigger.triggeringRevision.revision,
  };

  if (
    (existingReview && hasRevision(existingReview, triggeringRevision))
    || historicalTriggeringRevisions.some(ref => sameRecordRef(ref, triggeringRevision))
  ) {
    return {
      action: 'no-op',
      review: activeReview,
      notifyOwner: false,
      pendingPremise: false,
      reason: 'duplicate_triggering_revision',
    };
  }

  // Rejecting a premise that a qualitative decision cited is material. A structured condition never reads a rejected claim.
  const citedPremiseRejected = trigger.trustStatus === 'rejected' && !decision.condition && Boolean(trigger.materialChange);
  if (trigger.trustStatus !== 'confirmed' && !citedPremiseRejected) {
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
        const supersededReason = 'Premise returned within condition';
        const superseded: Review = reviewSchema.parse({
          ...activeReview,
          state: 'superseded',
          supersededBy: triggeringRevision,
          supersededReason,
          supersededAt: trigger.recordedAt,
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

  const deadline = addTimestampMilliseconds(trigger.recordedAt, options.deadlineMs ?? DEFAULT_DEADLINE_MS);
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
export function applyReviewAction(review: Readonly<Review>, action: ReviewAction, actor?: ReviewActor): Review {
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
      if (!nextOwner || !actor) throw new MemoryError('INVALID', 'New owner must be nonempty');
      if (nextOwner === review.owner) throw new MemoryError('INVALID', 'Review already belongs to that owner');
      // A reassignment is recorded as a review entry and hands the review back to its new owner unacknowledged.
      const sequence = review.entries.filter(entry => entry.reassignment).length + 1;
      const entry: ReviewEntry = {
        triggeringRevision: { id: review.id, revision: sequence },
        reason: `Reassigned from ${review.owner} to ${nextOwner} by ${actor.subject}`,
        recordedAt: actor.recordedAt,
        reassignment: { from: review.owner, to: nextOwner, by: actor.subject },
      };
      return reviewSchema.parse({ ...review, state: 'open', owner: nextOwner, entries: [...review.entries, entry] });
    }
  }
}

/** Who performs a review action and when. Reassignment records both. */
export interface ReviewActor {
  readonly subject: string;
  readonly recordedAt: string;
}
