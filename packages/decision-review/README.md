# `@nmm/decision-review`

Pure functions for structured decision condition evaluation, review lifecycle state transitions, and owner/supervisor escalation in M1 (no storage dependencies).

## M1 Design Decisions

### A. Single-value conditions in M1
- Omitted `aggregation` and `latest` both select one value using source precedence and recency, with the same conflict handling and review identity.
- Multi-source aggregation (`sum`, `min`, `max`, `average`) is out of scope for M1.
- Conditions whose `aggregation` is anything other than `'latest'` (or absent/`undefined`) return `{ status: 'not_evaluable', reason: 'aggregation_unsupported_in_m1', usedClaims: [], premiseClaims: [/* matching current claim refs */], conflicted: false, conflictingClaims: [], pendingPremises: [] }`.
- In M2, the data model must first distinguish additive contributions from competing measurements before enabling multi-source aggregation.

### B. Source Identity and Deterministic Selection
- Source identity for per-source collapsing is the normalized lowercase **source ID** (`claim.evidence.id.toLowerCase()`), not `claim.evidence.locator`.
- The current claim per source (and recency tie-breaker across equal-precedence sources) is chosen in strict order:
  1. Latest `recordedAt` (using `compareTimestamps`)
  2. Highest `claim.revision`
  3. Claim ID (lexicographic ascending after lowercase normalization) as the final tie-breaker
- Selection and output ordering are independent of input array order. Pending premises use the recency comparator; conflicting claims retain source-precedence order.

### C. Unified Timestamp Comparison (`@nmm/contracts`)
- One timestamp parser and comparator (`compareTimestamps` and `addTimestampMilliseconds` in `packages/contracts/src/timestamps.ts`, exported from `@nmm/contracts`) is used across:
  - `validPeriodSchema` refinement in `packages/contracts/src/entities.ts`
  - `evaluateCondition` (`periodsEqual` and claim recency)
  - `reduceReviewLifecycle` (`conditionsEqual` period matching and deadline arithmetic)
  - `evaluateEscalation` (`nowIso` vs `review.deadline`)
- Contract validation and comparison share the same grammar, including omitted seconds, `Z`, `+0530`, and `+05:30`. Invalid evaluation timestamps return `not_evaluable` with reason `invalid_timestamp`.
- Deadline arithmetic and escalation comparisons retain all fractional digits, including beyond nanoseconds.

### D. Redaction Tombstones Across All Trust Statuses
- Redaction tombstones remove all revisions of the redacted claim and every claim linked transitively through supersession in either direction, across **all** trust statuses. Cycles are guarded.
- Tombstones may retain a value-free `supersedes` reference so correction lineage survives redaction even when the active revision is unavailable. Redacted proposals never surface as `pendingPremises`.
- Pass the complete scoped claim lineage to the evaluator before filtering by metric, subject or period. The encrypted storage provider exposes this through `readClaimLineage`; its ordinary `queryClaims` returns active claims only.

### E. Required Replay History in `reduceReviewLifecycle`
- `historicalTriggeringRevisions` is a required, non-optional parameter on `reduceReviewLifecycle(decision, existingReview, trigger, historicalTriggeringRevisions, options?)`.
- Storage passes the full set of historical triggering revisions for the `(decision, condition)` pair (enforced by a unique index in storage), ensuring replays after a review is `resolved` or `superseded` remain `no-op` even when `existingReview` is `null` or inactive.
