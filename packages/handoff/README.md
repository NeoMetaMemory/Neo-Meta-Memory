# `@nmm/handoff`

Pure project-handoff assembly, plain-text rendering, and work-log validation with zero storage dependencies (`depends only on @nmm/contracts`).

## Overview
- **`buildHandoff(input, options?)`**: Accepts a `ScopeFilteredHandoffInput` (`scopeFiltered: true`, `projectScope`) and validates every record's scope at runtime (no TypeScript-only trust). Enforces the narrowest-scope rule across contributing records, requires `allowedScopes` when any record is broader than `projectScope`, rejects foreign or ungrantable mixed-scope inputs, preserves canonical facts over stale cached projections, surfaces `pendingUpdate` and `staleRecordRefs`, bounds `workLog` via `recentWorkLimit` (default `20`), and orders outputs deterministically (`updatedAt ?? recordedAt` desc, then ID).
- **`toHandoffResult(view)`**: Projects a `HandoffView` onto the `@nmm/contracts` `HandoffResult` schema.
- **`renderHandoffPlainText(view, wrapUntrustedContent, options?)`**: Deterministically formats a `HandoffView` for agent prompts, placing all provider-supplied free text inside `wrapUntrustedContent`. Confirmed and proposed claims are rendered under separate headings (`## Confirmed claims` and `## Proposed claims (unconfirmed)`).
- **`validateWorkLogEntry(entry, assignment, scanner, options?)`**: Derives `author`, `assignmentId`, `projectId`, `scope`, `id` (from `options.newId()`), and `recordedAt` (from `options.now()`) solely from `assignment` and injected options (ignoring any `id`/`recordedAt` in the draft body and rejecting spoofed identities, foreign projects, or unauthorized assignments), and runs every free-text field through the injected secret scanner (`scanSecrets` or `applySecretPolicy`).

## Caller Responsibilities
- **Review-reason text**: `buildHandoff` and `renderHandoffPlainText` drop pending premises whose `claimRef` points to a tombstoned claim in `claims`, but they do not inspect or redact free-text `reason` strings inside `Review.entries`. Callers are responsible for ensuring `review.entries[].reason` text has already been redacted or sanitized before passing reviews into `buildHandoff`.
