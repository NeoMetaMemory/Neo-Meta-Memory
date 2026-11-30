# ADR 0001: Stack and repository layout
Status: accepted (proposed by the orchestrator, 29 November 2026; revised 30 November 2026 to match the code as built in M0 and M1)

## Context
The build pack leaves the implementation language open. Memory must work with any harness, run on one owned Windows or Linux machine, store data in encrypted libSQL and expose MCP and HTTP.

## Decision
- **Language and runtime:** TypeScript (strict) on Node.js 22 LTS, ES modules.
- **Workspace:** pnpm workspaces. Tests with vitest, plus `node:test` suites for process-level tests. Schemas with zod; the OpenAPI 3.1 document (`apps/server/openapi.json`) is generated from the zod schemas.
- **Storage:** `@libsql/client` in local file mode with an encryption key per company database.
- **MCP:** `@modelcontextprotocol/sdk` over the **stdio** transport. Harnesses and services that want HTTP use the loopback **HTTP JSON API**, which calls the same operations and checks. Streamable HTTP MCP is not built; add it only when a client needs it.
- **Assignments:** Biscuit tokens (`@biscuit-auth/biscuit-wasm`) behind an `AssignmentVerifier` interface, so the format can change without touching callers. Ed25519 issuer keys.
- **IDs:** random UUIDv4 for every externally visible record ID.

## Layout
```
packages/contracts         types, provider interfaces, manifest schema, error codes (no runtime deps besides zod)
packages/host              provider registry, compatibility check, capability broker, event dispatch, first-party composition
packages/auth              issuers, assignment sign/verify/narrow/revoke, local issuer
packages/storage-libsql    storage provider: per-company encrypted stores, revisions, outbox
packages/capture           capture provider, secret scanner, untrusted-content wrapping
packages/retrieval-keyword keyword and metadata retrieval, cards and budgeted recall rendering
packages/decision-review   conditions and the review lifecycle
packages/handoff           handoff and work log
apps/recall                recall rendering wired to the tokenizer and untrusted wrapper
apps/server                HTTP JSON API and stdio MCP server: nmm-server.cjs start | mcp | http
apps/cli                   `nmm` command: issuer, assignment issue/narrow/verify/revoke, fixture run
fixtures/                  synthetic fixtures (campaign report, two companies)
spikes/                    finished experiments, not production code
```

There is no separate wiki package: cards and overviews are rendered by `packages/retrieval-keyword` and `apps/recall`. `apps/server start` runs MCP and HTTP together; the `nmm` CLI has no `start` command.

## Consequences
First-party providers are workspace packages loaded in-process through manifests (architecture v0.3, "Staging"). Each provider depends on `contracts`, never on another provider. The host's composition module assembles the first-party set, so it is the only package that imports providers; the apps (`apps/server`, `apps/recall`) may import them too.
