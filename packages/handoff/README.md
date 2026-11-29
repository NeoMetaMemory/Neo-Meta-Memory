# `@nmm/handoff`

Pure project-handoff assembly, plain-text rendering, and work-log validation with zero storage dependencies (`depends only on @nmm/contracts`).

## Overview
- **`buildHandoff(input)`**: Accepts a `ScopeFilteredHandoffInput` (`scopeFiltered: true`, `projectScope`) and validates every record's scope at runtime (no TypeScript-only trust). Enforces the narrowest-scope rule across contributing records, rejects foreign or ungrantable mixed-scope inputs, preserves canonical facts over stale cached projections, surfaces `pendingUpdate` and `staleRecordRefs`, and orders outputs deterministically (`updatedAt ?? recordedAt` desc, then ID).
- **`toHandoffResult(view)`**: Projects a `HandoffView` onto the `@nmm/contracts` `HandoffResult` schema.
- **`renderHandoffPlainText(view, wrapUntrustedContent)`**: Deterministically formats a `HandoffView` for agent prompts, placing all provider-supplied free text inside `wrapUntrustedContent`.
- **`validateWorkLogEntry(entry, assignment, scanner, options?)`**: Derives `author`, `assignmentId`, `projectId`, and project `scope` solely from `assignment` (rejecting spoofed identities, foreign projects, or unauthorized assignments) and runs every free-text field through the injected secret scanner (`scanSecrets` or `applySecretPolicy`).
