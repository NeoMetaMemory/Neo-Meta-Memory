import { randomUUID } from 'node:crypto';
import { compareTimestamps, idSchema, MemoryError, parseTimestampNanos, reviewSchema } from '@nmm/contracts';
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
  return left.metric === right.metric
    && left.subject === right.subject
    && left.operator === right.operator
    && JSON.stringify(left.value) === JSON.stringify(right.value)
    && left.units === right.units
    && compareTimestamps(left.period.start, right.period.start) === 0
    && compareTimestamps(left.period.end, right.period.end) === 0
    && left.aggregation === right.aggregation;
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

function formatTimestampNanos(nanos: bigint): string {
  const millis = nanos >= 0n
    ? nanos / 1_000_000n
    : -((-nanos + 999_999n) / 1_000_000n);
  const subMsNanos = nanos - millis * 1_000_000n;
  const iso = new Date(Number(millis)).toISOString();
  if (subMsNanos === 0n) return iso;
  const frac = subMsNanos.toString().padStart(6, '0').replace(/0+$/, '');
  return iso.slice(0, -1) + frac + 'Z';
}

function computeDeadline(recordedAt: string, deadlineMs: number): string {
  if (!Number.isFinite(deadlineMs)) {
    throw new MemoryError('INVALID', 'Invalid trigger deadline offset');
  }
  const baseNanos = parseTimestampNanos(recordedAt);
  return formatTimestampNanos(baseNanos + BigInt(Math.trunc(deadlineMs)) * 1_000_000n);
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
        const supersededReason = 'Premise returned within condition';
        const superseded: Review = reviewSchema.parse({
          ...activeReview,
          state: 'superseded',
          supersededBy: triggeringRevision,
          supersededReason,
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
