# ADR 0002: Trust model for in-process providers until M4
Status: accepted (orchestrator, 29 November 2026; owner may revise)

## Context
Until M4, first-party providers run in the host process (architecture v0.3, "Staging"). Reviews of NMM-1 showed that a provider written to be hostile can always reach host objects in a shared JavaScript process, through results it returns, getters, prototypes or timing. Closing every such path inside one process isn't achievable. It is the job of the isolated workers planned for M4.

## Decision
1. **Before M4, in-process providers are trusted code.** Only providers on the host's first-party allowlist load, and every one of them is reviewed in this repository.
2. **The host still protects data integrity against honest mistakes.** It snapshots and freezes the arguments it passes to providers, validates and reconstructs everything providers return using the contract schemas (returning detached data only), rechecks registration and availability right before each call, binds the credential executor to a verified assignment and its derived scope, and turns any provider exception (including from getters) into PROVIDER_UNAVAILABLE.
3. **Hardening against hostile providers is M4 work.** That covers separate worker processes, brokered scoped handles, no shared objects, and the conformance tests for third-party providers.
4. **Durable event delivery uses atomic leases.** M2 dispatchers claim checkpoints in storage, renew active leases, and fence completion and release by exact scope, owner and claim token. Expiry permits another claimant to take over; completion remains valid until takeover. Delivery is at least once and may overlap, so subscribers must persist idempotent effects by event ID. Lease arithmetic assumes clocks on the same host remain comparable across processes.
5. **`scripts/check-deps.mjs` is a lint, not a security boundary.** It catches common mistakes in first-party code: static imports, literal dynamic imports, require, package specifiers and tsconfig paths. Code review covers the rest.

## Consequences
Reviews before M4 should report hostile-provider escapes as M4 inputs, not as NMM-1 defects. Findings about data integrity with honest providers remain defects.
