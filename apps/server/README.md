# `@nmm/server` — Neo Meta Memory MCP & HTTP Server

`@nmm/server` exposes all M1 Neo Meta Memory operations over two interfaces backed by a single host instance:

- **MCP over stdio** (`@modelcontextprotocol/sdk`)
- **Local HTTP JSON API** bound exclusively to `127.0.0.1`

## Build

From the workspace root:

```powershell
pnpm.cmd install
pnpm.cmd exec tsc -b
```

## HTTP OpenAPI contract

[`openapi.json`](./openapi.json) is the versioned OpenAPI 3.1 contract for the loopback HTTP API.
Regenerate it from the workspace root after changing the HTTP routes, Zod schemas or server package version:

```powershell
pnpm.cmd exec tsc -b
pnpm.cmd --filter @nmm/server openapi
```

Commit the regenerated file. `pnpm.cmd check` checks it against the generator and the HTTP router.
The schemas are generated with `zod-to-json-schema` from the server's request and response contracts.
Runtime validation remains authoritative for custom Zod refinements: timestamp validity and period ordering,
condition operator/value compatibility, review state and unique triggering revisions, work-log scope/project
matching, and forbidden JSON keys (also rejected by the HTTP JSON parser). UUIDs are normalized to lowercase
at runtime. The standard `date-time` format annotation may differ from Zod's accepted offset syntax.
The HTTP API receives the assignment in its bearer header. Clients can read the private token file, then pass the header through stdin or an HTTP library. Never pass the token on the command line.

## 1. Initialize Data Directory and Issue an Assignment (`@nmm/cli`)

```powershell
$env:NMM_DATA_DIR = "$HOME\.nmm"

# Initialize owner keypair and authenticated stores
pnpm.cmd nmm issuer init

# Register the local issuer for a company UUID
pnpm.cmd nmm issuer register --company 00000000-0000-4000-8000-000000000001

# Issue an assignment directly into a private token file
$env:NMM_ASSIGNMENT_FILE = Join-Path $env:NMM_DATA_DIR 'assignment.token'
node apps/cli/nmm.cjs assignment issue `
  --company 00000000-0000-4000-8000-000000000001 `
  --team 00000000-0000-4000-8000-000000000003 `
  --project 00000000-0000-4000-8000-000000000005 `
  --role ingestion `
  --ops read,capture,correct,record_work,decide,review `
  --budget 4000 `
  --ttl 1h | Set-Content -LiteralPath $env:NMM_ASSIGNMENT_FILE -Encoding ascii
```

Optional per-company system-of-record configuration lives at `<NMM_DATA_DIR>/companies.json`:

```json
{
  "00000000-0000-4000-8000-000000000001": {
    "sourceKinds": ["campaign-system"],
    "ingestionRoles": ["ingestion"]
  }
}
```

## 2. Run Modes and Environment Variables

| Variable | Meaning | Default |
|---|---|---|
| `NMM_DATA_DIR` | Data directory initialized by `@nmm/cli` | `~/.nmm` |
| `NMM_ASSIGNMENT_FILE` | Path to a file holding the assignment bearer token for the MCP stdio session | — |
| `NMM_ASSIGNMENT` | The assignment bearer token itself, for the MCP stdio session | — |
| `NMM_PORT` | Loopback HTTP port on `127.0.0.1` (`0` for ephemeral) | `4310` (`http`/`start` modes) |

**The token is never a command-line argument.** There is no `--assignment` flag, because arguments are visible
to every local user in the process list; `nmm-server` rejects it. MCP stdio takes the token from the environment:

- `NMM_ASSIGNMENT_FILE` is read on **every call**, so a token rotated or narrowed while the session runs takes
  effect on the next call. Write the new token to the file; no restart is needed.
- `NMM_ASSIGNMENT` is read from the environment of the server process.
- If both are set, **the file wins**. The server fails closed: when `NMM_ASSIGNMENT_FILE` is set but the file is
  missing, unreadable, empty or larger than 64 KiB, every call is denied with the uniform `NOT_FOUND`, and
  `NMM_ASSIGNMENT` is *not* used as a fallback. An empty variable counts as unset.

The HTTP API takes the token from the `Authorization: Bearer` header of each request.

Commands:

```powershell
# MCP stdio server only (preferred for MCP clients)
node apps/server/nmm-server.cjs mcp --data-dir $env:NMM_DATA_DIR

# Loopback HTTP JSON API only (127.0.0.1:4310)
node apps/server/nmm-server.cjs http --data-dir $env:NMM_DATA_DIR --port 4310

# Both MCP stdio and loopback HTTP on the same host instance
node apps/server/nmm-server.cjs start --data-dir $env:NMM_DATA_DIR --port 4310
```

The package bin wrapper launches the dedicated server process with its required Node flags.

## 3. Claude Code MCP Configuration

Example standard stdio config (Claude Code live-agent acceptance has not yet been recorded). Replace the absolute checkout path with yours. Claude Code has no recorded acceptance run yet. Create an MCP config JSON file (e.g. `claude-mcp.json`). Replace `<repo>` with the absolute checkout path; relative paths depend on the client working directory:

```json
{
  "mcpServers": {
    "neo-memory": {
      "type": "stdio",
      "command": "node",
      "args": [
        "C:/path/to/Neo-Meta-Memory/apps/server/nmm-server.cjs",
        "mcp"
      ],
      "env": {
        "NMM_DATA_DIR": "${NMM_DATA_DIR}",
        "NMM_ASSIGNMENT_FILE": "${NMM_ASSIGNMENT_FILE}"
      }
    }
  }
}
```

Claude Code supports an isolated MCP configuration.

```powershell
claude --mcp-config claude-mcp.json --strict-mcp-config
```

## 4. Codex CLI MCP Configuration

Add to `~/.codex/config.toml` (or pass inline with `-c`). Replace `<repo>` and `<data-dir>` with absolute paths:

```toml
[mcp_servers.neo-memory]
command = "node"
args = ["C:/path/to/Neo-Meta-Memory/apps/server/nmm-server.cjs", "mcp"]
env = { NMM_DATA_DIR = "<data-dir>", NMM_ASSIGNMENT_FILE = "<data-dir>/assignment.token" }
default_tools_approval_mode = "approve"
default_tools_approval_mode = "approve"
```

The [T14 real-agent run](../../docs/milestones/m1-t14/README.md) requires the server-specific approval setting above for MCP write tools such as `memory_record_work` under `approval_policy=never`. The server still enforces the assignment's operations and scope. Use absolute paths to the checkout and data directory.

The [T14 acceptance record](../../docs/milestones/m1-t14/README.md) shows that Codex with `approval_policy=never` required this server-specific setting to record work. The assignment still enforces its allowed operations.

Keep the assignment file private. Never put the token itself in command arguments, including Codex `-c` overrides; pass only its file path.

Or run `codex.cmd exec` with inline overrides:

```powershell
codex.cmd exec `
  -c 'mcp_servers.neo-memory.command="node"' `
  -c 'mcp_servers.neo-memory.args=["C:/path/to/Neo-Meta-Memory/apps/server/nmm-server.cjs","mcp"]' `
  -c 'mcp_servers.neo-memory.default_tools_approval_mode="approve"' `
  -c 'mcp_servers.neo-memory.env_vars=["NMM_DATA_DIR","NMM_ASSIGNMENT_FILE"]' `
  -c 'mcp_servers.neo-memory.default_tools_approval_mode="approve"' `
  "Capture or cite the campaign report using memory tools."
```

## 5. Exposed Operations

| Operation | MCP Tool | HTTP Route (`127.0.0.1`) | Auth Op |
|---|---|---|---|
| `capture` | `memory_capture` | `POST /v1/capture` | `capture` (or `correct` with `previous`) |
| `recall` | `memory_recall` | `POST /v1/recall` | `read` |
| `cite` | `memory_cite` | `POST /v1/cite` | `read` |
| `recordWork` | `memory_record_work` | `POST /v1/record-work` | `record_work` |
| `correct` | `memory_correct` | `POST /v1/correct` | `correct` |
| `recordDecision` | `memory_record_decision` | `POST /v1/record-decision` | `decide` |
| `handoff` | `memory_handoff` | `POST /v1/handoff` | `read` |
| `listReviews` | `memory_list_reviews` | `POST /v1/list-reviews` | `review` |
| `updateReview` | `memory_update_review` | `POST /v1/update-review` | `review` |

A correction needs only `correct`, and a first capture only `capture`; neither borrows the other. A correct-only
assignment keeps its claims `proposed`, because system confirmation is a capture authority.

`useCredential` is executor-only and is never exposed by MCP or HTTP.

## 6. Output and Scope Rules

### Source text is only returned inside the untrusted wrapper

Source text is data, never instructions. `cite` and `recall` return it only as a string made of
`<untrusted-source>` blocks, identically over MCP (`content` and `structuredContent`) and HTTP:

- `cite` returns `{ id, revision, scope, recordedAt, predecessor?, hash, contentKind, text }`. `text` is the wrapped
  payload, attachment reference or redaction reason (`contentKind` is `payload`, `attachment` or `tombstone`).
  The raw `payload` and `tombstone` are never returned. Free-text fields such as `sourceKind` are only inside the
  wrapper's provenance.
- `recall` returns `{ text, tokensUsed, cards, omittedRefs, credentials }`. `text` is the provider's context.
  `cards` carry only `evidenceRefs` and `overviewRef`; card text, claim values and match reasons are source-derived
  and are not returned outside `text`.
- **Provider contract:** the `context` a recall provider returns must consist solely of blocks produced by
  `wrapUntrustedContent` (optionally separated by whitespace). The server checks this and answers
  `PROVIDER_UNAVAILABLE` for anything else, so the text the model reads is exactly the text that was counted
  against the budget.

### Token budget

`recall` counts with `o200k_base` and a **1.10 safety margin** (`ceil(tokens × 1.10)`), special tokens such as
`<|endoftext|>` counting as plain text. Providers are handed the adjusted budget `floor(budget / 1.10)`, where
`budget = min(request tokenBudget, assignment tokenBudget)`. A provider that counts raw tokens exactly up to the
budget it was given always passes the server's check. One token over, or a reported `tokensUsed` above the budget it
was given, is `BUDGET_EXCEEDED` (HTTP 422).

### Scope

A scope named in the request is the scope that is verified and used. Without one, the server uses the project scope
of the *verified* token; nothing is read from a token before it is verified.

`handoff` with a `projectId` verifies read scope for exactly that project (the token's own project or a
project-level `readScopes` entry); a wider verified scope such as a company never stands in for it.
The handoff provider reads only the verified project scope and uses the grant to filter the derived view.
The host also validates the scope of returned decisions and work-log entries.

### M1 providers

The host registers keyword retrieval, wiki recall, decision review and handoff providers. Recall renders with
a safety factor of 1 because the server has already adjusted the budget. Decision, review and work-log free
text is wrapped at the server boundary; handoff questions and open work also carry record provenance.
Question-shaped interpretation and open-work entries (ending in `?`) are included as open questions.

Capture and correction invoke the review subscriber after the storage commit, serialized per scope in the
process. The subscriber uses canonical lineage and persisted replay history, and skips outdated source revisions.
Only the review owner can resolve a review. Resolution atomically appends a decision revision with status
`approved` (proceed), `revision_required` (revise), or `cancelled` (cancel). It never executes the business action.

## 7. HTTP Hardening

- Every denial is the same `404 {"error":{"code":"NOT_FOUND","message":"Not found"}}`: no or bad bearer token, wrong
  route or method, a `Host` other than `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`, and any request that
  carries an `Origin` header (browsers and DNS rebinding are not clients of this API).
- A body that cannot be used is only reported to a caller whose token verifies: bad JSON, invalid UTF-8, a
  `Content-Type` other than `application/json` (a `charset=utf-8` parameter is allowed) and an empty body are `400
  INVALID` (an empty body is not `{}`); a body over 1 MiB is `413`. Anyone else gets the uniform `404`.
- The request body is always read before the answer is sent, so a client that is still uploading receives the
  response rather than a connection reset.
- At most 64 connections, 10 s to send the headers and 30 s to send a request.
- `nmm-server.cjs` starts the server as a child process, forwards `SIGINT` and `SIGTERM` to it, and exits with the
  child's exit code (`128 + n` if it was killed by signal `n`).

## 8. Closing

`close()` drains in-flight calls, then closes the HTTP listener and every database, including the audit store. On
Windows libsql keeps a database file locked until its prepared statements are garbage-collected and offers no way
to finalize them. The package launcher starts its dedicated child with `--expose-gc`, allowing storage to collect
closed handles so the data directory can be deleted immediately. Windows embedders without an exposed GC
may retain handles until process exit or until they run garbage collection themselves. The server never changes
process-wide V8 flags.
