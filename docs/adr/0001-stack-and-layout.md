# ADR 0001: Stack and repository layout
Status: accepted (proposed by the orchestrator, 29 November 2026; owner may revise)

## Context
The build pack leaves the implementation language open. Memory must work with any harness, run on one owned Windows or Linux machine, store data in encrypted libSQL and expose MCP and HTTP.

## Decision
- **Language and runtime:** TypeScript (strict) on Node.js 22 LTS, ES modules.
- **Workspace:** pnpm workspaces. Tests with vitest. Schemas with zod; the OpenAPI document is generated from the zod schemas.
- **Storage:** `@libsql/client` in local file mode with an encryption key per company database.
- **MCP:** `@modelcontextprotocol/sdk` (stdio and streamable HTTP transports).
- **Assignments:** Biscuit tokens (`@biscuit-auth/biscuit-wasm`) behind an `AssignmentVerifier` interface, so the format can change without touching callers. Ed25519 issuer keys.
- **IDs:** random UUIDv4 for every externally visible record ID.

## Layout
```
packages/contracts         types, provider interfaces, manifest schema, error codes (no runtime deps besides zod)
packages/host              provider registry, compatibility check, capability broker, event dispatch
packages/auth              issuers, assignment sign/verify/narrow/revoke, local issuer
packages/storage-libsql    storage provider: per-company encrypted stores, revisions, outbox
packages/capture           capture provider and secret scanner
packages/retrieval-keyword keyword and metadata retrieval
packages/decision-review   conditions and the review lifecycle
packages/wiki              cards and overviews
packages/handoff           handoff and work log
apps/server                HTTP API and MCP server
apps/cli                   `nmm` command: start, issue assignments, seed and run fixtures
fixtures/                  synthetic fixtures (campaign report, two companies)
spikes/                    finished experiments, not production code
```

## Consequences
First-party providers are workspace packages loaded in-process through manifests (architecture v0.3, "Staging"). Each package depends on `contracts`, never on another provider.
