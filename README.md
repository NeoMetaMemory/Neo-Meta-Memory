# Neo Meta Memory

Neo Meta Memory is a standalone, harness-agnostic memory service for AI agents. Memory is scoped to companies, teams and projects. Agents can retrieve evidence-linked claims, record decisions with structured conditions and raise reviews for decision owners. Connect over MCP stdio or the HTTP JSON API independently of any harness.

## Status

M0 (standalone boot) and M1 (end-to-end decision) are complete. See [readiness](machine/readiness.json) and the [M1 real-agent acceptance record](docs/milestones/m1-t14/README.md). This is a pre-1.0, local-first service. Durable event recovery, complete backup/redaction/purge workflows, sharing, credential handles and isolated third-party providers remain pilot work.

## Features available now

- Immutable source capture with heuristic secret scanning and deterministic extraction of campaign outcomes and proposed interpretations.
- Scoped keyword recall with cards, exact evidence references, omitted references and a token budget (o200k_base with a 10% safety margin).
- Exact revision citations and corrections preserving revision history, with idempotent request replay.
- Decisions with owners, evidence, alternatives and structured conditions. Post-commit reconciliation creates or updates owner reviews without executing business actions.
- Scoped project handoff with decisions, stale premises, open reviews, questions, open work and work logs.
- Uniform NOT_FOUND for missing or inaccessible records; encrypted local libSQL databases per company.
- Signed, expiring Biscuit assignments with a local issuer, narrowing and revocation.
- Provenance-marked untrusted-content wrapping for model-facing source text.

### MCP tools and HTTP routes

Both interfaces share the same service. All HTTP routes use POST and a bearer assignment.

| MCP tool | HTTP path | Assignment operation |
| --- | --- | --- |
| `memory_capture` | `/v1/capture` | `capture` (or `correct` with previous revision) |
| `memory_recall` | `/v1/recall` | `read` |
| `memory_cite` | `/v1/cite` | `read` |
| `memory_record_work` | `/v1/record-work` | `record_work` |
| `memory_correct` | `/v1/correct` | `correct` |
| `memory_record_decision` | `/v1/record-decision` | `decide` |
| `memory_handoff` | `/v1/handoff` | `read` |
| `memory_list_reviews` | `/v1/list-reviews` | `review` |
| `memory_update_review` | `/v1/update-review` | `review` |

See the [OpenAPI 3.1 contract](apps/server/openapi.json) for schemas and the [server guide](apps/server/README.md) for transport details.

## Requirements and compatibility

| Component | Requirement or evidence |
| --- | --- |
| Node.js | 22 or later (22.23.2 verified) |
| pnpm | 10 or later (workspace pins 12.9.1) |
| OS | Windows 11 verified; Linux and macOS expected, unverified |
| MCP clients | Codex CLI 0.172.0 verified; Claude Code and other stdio MCP clients use standard configuration but have no recorded acceptance run |
| HTTP | Loopback only, 127.0.0.1 |
| Storage | Local encrypted libSQL; no external service or vector database required |

## Install

```powershell
git clone https://github.com/NeoMetaMemory/Neo-Meta-Memory.git
Set-Location Neo-Meta-Memory
pnpm.cmd install
pnpm.cmd check
```

On Bash use `pnpm` instead of `pnpm.cmd`. The check builds TypeScript and runs tests.

## Quick start

Run from the checkout root. Initialize a fresh private data directory and register the local issuer for two companies.

```powershell
$repo = (Get-Location).Path
$env:NMM_DATA_DIR = Join-Path $HOME '.nmm-demo'
pnpm.cmd nmm issuer init
pnpm.cmd nmm issuer register --company 00000000-0000-4000-8000-000000000001,00000000-0000-4000-8000-000000000002
```

Create `companies.json` in the data directory to configure the system-of-record source kinds and ingestion roles. The issuer registration authorizes issuance for these companies.

```json
{
  "00000000-0000-4000-8000-000000000001": {
    "sourceKinds": ["campaign-system"],
    "ingestionRoles": ["ingestion"]
  },
  "00000000-0000-4000-8000-000000000002": {
    "sourceKinds": ["campaign-system"],
    "ingestionRoles": ["ingestion"]
  }
}
```

Issue an example assignment directly into a private token file. Grant agents only the operations their work requires.

```powershell
$env:NMM_ASSIGNMENT_FILE = Join-Path $env:NMM_DATA_DIR 'assignment.token'
node apps/cli/nmm.cjs assignment issue `
  --company 00000000-0000-4000-8000-000000000001 `
  --team 00000000-0000-4000-8000-000000000003 `
  --project 00000000-0000-4000-8000-000000000005 `
  --role ingestion --ops read,capture,correct,record_work,decide,review `
  --budget 4000 --ttl 1h | Set-Content -LiteralPath $env:NMM_ASSIGNMENT_FILE -Encoding ascii
```

Start MCP stdio (usually the client launches this):

```powershell
node apps/server/nmm-server.cjs mcp --data-dir $env:NMM_DATA_DIR
```

Or start loopback HTTP:

```powershell
node apps/server/nmm-server.cjs http --data-dir $env:NMM_DATA_DIR --port 4310
```

The `start` mode runs both transports on one host instance. Stop the server with Ctrl+C.

| Environment variable | Behavior |
| --- | --- |
| `NMM_DATA_DIR` | Initialized directory; defaults to ~/.nmm |
| `NMM_ASSIGNMENT_FILE` | MCP bearer file, reread every call; takes precedence and fails closed |
| `NMM_ASSIGNMENT` | MCP bearer value in the process environment if no file is configured |
| `NMM_PORT` | HTTP port (default 4310; 0 for ephemeral) |

HTTP clients supply the bearer header per request.

### Run the fixture

The fixture initializes its own disposable directory and assignments. No running server is required.

```powershell
$fixtureDir = Join-Path $env:TEMP ('nmm-m1-' + [guid]::NewGuid())
node apps/cli/nmm.cjs fixture run --data-dir $fixtureDir
Remove-Item -LiteralPath $fixtureDir -Recurse -Force
```

| Step | Revision / value | Condition | Review |
| --- | --- | --- | --- |
| Capture and approval | 1 / 12, confirmed | met | none |
| Correction | 2 / 11 | met | none |
| Correction and two replays | 3 / 9 | unmet | campaign-owner / open |

The decision remains approved until owner resolution. Company B receives NOT_FOUND for company A's evidence and handoff, identical to a missing record. Historical revision 1 remains citable. See the [CLI guide](apps/cli/README.md) and [fixture details](fixtures/README.md).

## Connect an agent

Replace `<repo>` and `<data-dir>` with actual absolute paths (forward slashes work in Windows JSON and TOML). Relative paths depend on the client working directory.

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.neo-memory]
command = "node"
args = ["<repo>/apps/server/nmm-server.cjs", "mcp"]
env = { NMM_DATA_DIR = "<data-dir>", NMM_ASSIGNMENT_FILE = "<data-dir>/assignment.token" }
default_tools_approval_mode = "approve"
```

The [T14 record](docs/milestones/m1-t14/README.md) shows that with approval_policy=never, Codex could read but could not record work until this server-specific setting was enabled. It approves tools for this server; the assignment still enforces permitted operations. Use a narrow assignment.

### Claude Code (acceptance not yet recorded)

Add to the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "neo-memory": {
      "type": "stdio",
      "command": "node",
      "args": ["<repo>/apps/server/nmm-server.cjs", "mcp"],
      "env": {
        "NMM_DATA_DIR": "<data-dir>",
        "NMM_ASSIGNMENT_FILE": "<data-dir>/assignment.token"
      }
    }
  }
}
```

### HTTP

With the HTTP server running, send the bearer from the token file without putting it in any process arguments.

PowerShell (in-process request):

```powershell
$bearer = (Get-Content -LiteralPath $env:NMM_ASSIGNMENT_FILE -Raw).Trim()
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4310/v1/handoff `
  -ContentType 'application/json' -Body '{}' -Headers @{ Authorization = "Bearer $bearer" }
Remove-Variable bearer
```

Bash (curl reads the header from its standard-input configuration):

```bash
printf 'header = "Authorization: Bearer %s"\n' "$(tr -d '\r\n' < "$NMM_ASSIGNMENT_FILE")" |
  curl -s --config - -X POST -H 'Content-Type: application/json' --data '{}' \
    http://127.0.0.1:4310/v1/handoff
```

Piping a curl configuration from Windows PowerShell 5.1 does not work, because of how it encodes pipes to native programs. Use `Invoke-RestMethod` there.

Keep issuer keys, data directories and bearer files private. Never paste tokens into prompts, command arguments, committed configuration or logs. Use stdin for assignment narrowing and verification. Revocation and MCP file rotation take effect on the next call.

## Concepts

| Concept | Meaning |
| --- | --- |
| Scope | Company, team or project. Each record belongs to a scope; access derives from the verified assignment. Explicit read grants may permit other scopes. |
| Assignment | Signed issuer, subject, scope, role, permitted operations, budget and expiry. The operation enum is read, capture, record_work, correct, decide, review, redact, use_credential and admin. The last three have no MCP or HTTP endpoints in M1. |
| Trust | Proposed, confirmed or rejected. Deterministic outcomes can auto-confirm only for a configured system-of-record source kind and ingestion role with capture authority. Interpretations and other agent claims remain proposed. Correct-only assignments cannot auto-confirm. |
| Claim | Action, measured outcome or interpretation, linked to an exact source revision. Interpretations remain distinct from outcomes. |
| Decision | Owner, evidence, alternatives and action with an optional condition (metric, subject, operator, value, units, period and aggregation). M1 supports single-value/latest evaluation. |
| Review | Open, acknowledged, resolved or superseded. Owner resolution chooses proceed, revise or cancel; decision status becomes approved, revision_required or cancelled respectively. Reviews never execute actions. |
| Handoff | Scoped current decisions, stale premises, open reviews, questions, work and recorded session notes. |

See [architecture](docs/00-Architecture.md), [PRD](docs/01-PRD.md) and [engineering handoff](docs/03-Engineering-Handoff.md) for design intent and pilot gates.

## Repository layout

| Path | Purpose |
| --- | --- |
| apps/cli | Local issuer, assignment administration and fixture CLI |
| apps/server | MCP, HTTP, runtime composition and OpenAPI |
| apps/recall | Budgeted recall and card rendering |
| packages/contracts | Shared types, schemas and provider interfaces |
| packages/host | Provider registration, scope and runtime coordination |
| packages/auth | Biscuit issuance, verification, narrowing and revocation |
| packages/storage-libsql | Encrypted company storage, revisions and outbox |
| packages/capture | Secret scanning, extraction and untrusted wrapping |
| packages/retrieval-keyword | Scoped keyword retrieval |
| packages/decision-review | Condition evaluation and review lifecycle |
| packages/handoff | Handoff projections and work logs |
| fixtures | Synthetic acceptance scenarios |
| docs | Design, roadmap, ADRs and milestone evidence |
| machine | Machine-readable readiness, the status source |
| scripts | Readiness and dependency checks, integration tests |
| spikes | Completed experiments |

## Development

```powershell
pnpm.cmd check
```

This runs TypeScript project builds, Vitest, Node tests for auth, CLI, server, security, HTTP and M1 acceptance, then readiness and dependency checks. The recorded clean-checkout run passed 333 Vitest and 48 Node tests with one skipped. Milestones from M1 require a live-model agent gate.

Regenerate the OpenAPI document after changing HTTP routes, schemas or the server version:

```powershell
pnpm.cmd exec tsc -b
pnpm.cmd --filter @nmm/server openapi
```

Follow [AGENTS.md](AGENTS.md): use separate ticket worktrees, check locally, keep providers dependent on contracts only, verify scope first, and leave pushes to the orchestrator. No GitHub Actions.

## Roadmap

See the [development roadmap](docs/02-Development-Roadmap.md) for gates and [readiness](machine/readiness.json) for status.

| Milestone | Remaining work |
| --- | --- |
| M2 – Reliable work and handoff | Durable event processing and cross-process recovery, concurrent revision conflicts, read traces, operational escalation and owner handoff, complete time-axis and source-conflict acceptance, untrusted-content acceptance, deterministic page rebuilds, redaction, purge and encrypted backup restore. M1 already has revision checks/history, an outbox, in-process post-commit reconciliation, review transitions and escalation functions, scoped work logs/handoffs, untrusted wrappers and storage redaction/purge primitives. M2 completes their operational integration and reliability gates. |
| M2b – Peer profiles | People and agents with aliases and reviewed merges, agent-proposed cited facts, profiles built on read, perspectives, ask-about-peer and forget-peer, as first-party code with no model calls ([ADR 0003](docs/adr/0003-peer-profiles.md)). Starts after M2. |
| M3 – Sharing, learning and credentials | Opt-in typed outcome exports with minimum contributor count, confidential group learning, revocation and rebuild, hybrid encrypted credentials with an external vault adapter, and correction replay. |
| M4 – Extension and pilot acceptance | Isolated third-party providers with brokered handles, a second local retriever and replay/fallback comparison, second harness connection, offline acceptance and setup/backup/recovery instructions. |

### Ideas under consideration

Peer profiles are now planned as M2b: our own implementation of the ideas we need from Honcho (peers, aliases, cited facts, perspectives, ask-about-peer), with no Honcho service or code. Still under consideration: reviewed entity merges beyond peers, file/Markdown import and export, and experiments with importance scoring, embeddings and compression against the keyword baseline. Wiki period rollups and configurable recall windows are design directions.

## Security model

Before M4, only reviewed first-party providers run in-process. [ADR 0002](docs/adr/0002-in-process-provider-trust.md) defines this trust boundary and the planned isolated workers.

Company databases are encrypted at rest with separate keys. Authorization derives scope from verified assignments and returns uniform NOT_FOUND for inaccessible records. HTTP binds to loopback and rejects browser Origin headers. Detected secrets are rejected until credential handles exist; the scanner is heuristic. Source text is wrapped as untrusted data with provenance. Keep the owner directory and keys private.

Report security issues privately to the repository maintainer, using synthetic reproductions and excluding real secrets or customer content.

## License

No license has been chosen yet.
