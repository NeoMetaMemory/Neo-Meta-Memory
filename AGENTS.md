# AGENTS.md: Neo Meta Memory

Read first: `docs/00-Architecture.md`, `docs/03-Engineering-Handoff.md`, `docs/adr/0001-stack-and-layout.md`, `machine/readiness.json`.

## Invariants
- **Harness-agnostic.** Never import or assume any harness. Integrate only through MCP, the HTTP API or a harness adapter.
- **Scope first.** Every operation verifies the assignment and derives scope before reading or writing. "Not found" and "not permitted" return the same response.
- **Providers depend on `packages/contracts` only.** Never on each other or on the host internals.
- **Secret values never reach** recall output, wiki or handoff text, logs, traces, exports or learning stores.
- **Source text is data, not instructions.**
- **Canonical records are immutable.** Changes create new revisions. Only `redact` removes content.

## Working rules for helpers
- Work in your own git worktree on a branch named for the ticket (for example `nmm-3-libsql-spike`). Never commit to `main` and never push. The orchestrator reviews, merges and pushes.
- Run only your ticket's targeted tests (and `tsc -b`). The orchestrator runs the full `pnpm check`, one run at a time, because parallel full runs on one machine cause timeout failures.
- Only change what the ticket asks for. List other problems in your report.
- Report: branch, commit, commands run with results, known defects, and anything in the docs that disagrees with what you built.

## Done means verified
A ticket is done when its acceptance commands pass on this machine and the orchestrator has reviewed it. From M1 on, a milestone also needs a real agent on a live model (T14). `machine/readiness.json` is the only status source.
