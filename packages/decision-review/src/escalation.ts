import { addTimestampMilliseconds, compareTimestamps, decisionSchema, MemoryError, reviewSchema } from '@nmm/contracts';
import type { Decision, Review } from '@nmm/contracts';

export type EscalationRole = 'owner' | 'team_supervisor' | 'top_supervisor';

export interface EscalationConfig {
  /** Additional time after review.deadline before escalating from team_supervisor (1) to top_supervisor (2). */
  readonly topSupervisorAfterMs: number;
  readonly teamSupervisor?: string;
  readonly topSupervisor?: string;
}

export interface EscalationStatus {
  readonly level: number;
  readonly role: EscalationRole;
  readonly escalated: boolean;
  readonly assignee: string;
}

export interface AccessLossReassignment {
  readonly reassigned: boolean;
  readonly decision: Decision;
  readonly reviews: readonly Review[];
}

export function roleForEscalationLevel(level: number): EscalationRole {
  if (level <= 0) return 'owner';
  if (level === 1) return 'team_supervisor';
  return 'top_supervisor';
}

/**
 * Compute escalation level for a review at `nowIso`.
 * Only `open` (unacknowledged) reviews escalate; escalation never moves backwards.
 */
export function evaluateEscalation(
  review: Readonly<Review>,
  nowIso: string,
  config: EscalationConfig,
): EscalationStatus {
  if (!Number.isFinite(config.topSupervisorAfterMs) || config.topSupervisorAfterMs < 0) {
    throw new MemoryError('INVALID', 'topSupervisorAfterMs must be non-negative');
  }
  const deadlineComparison = compareTimestamps(nowIso, review.deadline);

  let computedLevel = review.escalationLevel;
  if (review.state === 'open' && deadlineComparison >= 0) {
    const topDeadline = addTimestampMilliseconds(review.deadline, config.topSupervisorAfterMs);
    const timeLevel = compareTimestamps(nowIso, topDeadline) >= 0 ? 2 : 1;
    computedLevel = Math.max(review.escalationLevel, timeLevel);
  }

  const role = roleForEscalationLevel(computedLevel);
  const assignee = role === 'top_supervisor'
    ? (config.topSupervisor ?? config.teamSupervisor ?? review.owner)
    : role === 'team_supervisor'
      ? (config.teamSupervisor ?? review.owner)
      : review.owner;

  return {
    level: computedLevel,
    role,
    escalated: computedLevel > review.escalationLevel,
    assignee,
  };
}

/**
 * When a decision/review owner loses access or leaves, pass their decision and
 * any active (`open` | `acknowledged`) reviews to the team supervisor.
 */
export function reassignOnOwnerAccessLoss(input: {
  readonly decision: Readonly<Decision>;
  readonly reviews: readonly Review[];
  readonly ownerHasAccess: boolean;
  readonly teamSupervisor: string;
}): AccessLossReassignment {
  const supervisor = input.teamSupervisor.trim();
  if (!supervisor) {
    throw new MemoryError('INVALID', 'teamSupervisor must be nonempty');
  }
  const orderedReviews = [...input.reviews].sort((left, right) => {
    const a = left.id.toLowerCase();
    const b = right.id.toLowerCase();
    return a < b ? -1 : a > b ? 1 : 0;
  });
  if (input.ownerHasAccess) {
    return {
      reassigned: false,
      decision: input.decision,
      reviews: orderedReviews,
    };
  }

  const departedOwner = input.decision.owner;
  const targetDecisionId = input.decision.id.toLowerCase();
  const decision = decisionSchema.parse({
    ...input.decision,
    owner: supervisor,
  });

  const reviews = orderedReviews.map(review => {
    const active = review.state === 'open' || review.state === 'acknowledged';
    if (!active || review.decisionId.toLowerCase() !== targetDecisionId || review.owner !== departedOwner) {
      return review;
    }
    return reviewSchema.parse({
      ...review,
      owner: supervisor,
      escalationLevel: Math.max(review.escalationLevel, 1),
    });
  });

  return {
    reassigned: true,
    decision,
    reviews,
  };
}
