# `@nmm/decision-review`

Pure functions for structured decision condition evaluation, review lifecycle state transitions, and owner/supervisor escalation in M1 (no storage dependencies).

## M1 Design Decisions

### A. Aggregation in M1 (`latest` only)
- Multi-source aggregation (`sum`, `min`, `max`, `average`) is out of scope for M1.
- Conditions whose `aggregation` is anything other than `'latest'` (or absent/`undefined`) return `{ status: 'not_evaluable', reason: 'aggregation_unsupported_in_m1', usedClaims: [], conflicted: false, conflictingClaims: [], pendingPremises: [] }`.
- In M2, the data model must first distinguish additive contributions from competing measurements before enabling multi-source aggregation.

### B. Source Identity and Deterministic Selection
- Source identity for per-source collapsing is the normalized lowercase **source ID** (`claim.evidence.id.toLowerCase()`), not `claim.evidence.locator`.
- The current claim per source (and recency tie-breaker across equal-precedence sources) is chosen in strict order:
  1. Latest `recordedAt` (using `compareTimestamps`)
  2. Highest `claim.revision`
  3. Claim ID (lexicographic ascending after lowercase normalization) as the final tie-breaker
- Selection is completely independent of input array order.

### C. Unified Timestamp Comparison (`@nmm/contracts`)
- One timestamp parser and comparator (`compareTimestamps` and `parseTimestampNanos` in `packages/contracts/src/timestamps.ts`, exported from `@nmm/contracts`) is used across:
  - `validPeriodSchema` refinement in `packages/contracts/src/entities.ts`
  - `evaluateCondition` (`periodsEqual` and claim recency)
  - `reduceReviewLifecycle` (`conditionsEqual` period matching and `computeDeadline`)
  - `evaluateEscalation` (`nowIso` vs `review.deadline`)
- It accepts every ISO-8601 offset format valid under the `@nmm/contracts` timestamp schema (including `Z`, `+0530`, and `+05:30`) and compares arbitrary sub-millisecond fractional digits without truncation to milliseconds.

### D. Redaction Tombstones Across All Trust Statuses
- Redaction tombstones remove a claim lineage (`claim.id`) for **every** trust status (`confirmed`, `proposed`, and `rejected`).
- Redacted proposals never surface as `pendingPremises`, and redacted claims cannot supersede other claims.

### E. Required Replay History in `reduceReviewLifecycle`
- `historicalTriggeringRevisions` is a required, non-optional parameter on `reduceReviewLifecycle(decision, existingReview, trigger, historicalTriggeringRevisions, options?)`.
- Storage passes the full set of historical triggering revisions for the `(decision, condition)` pair (enforced by a unique index in storage), ensuring replays after a review is `resolved` or `superseded` remain `no-op` even when `existingReview` is `null` or inactive.
