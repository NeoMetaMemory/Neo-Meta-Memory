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

## 1. Initialize Data Directory and Issue an Assignment (`@nmm/cli`)

```powershell
$env:NMM_DATA_DIR = "$HOME\.nmm"

# Initialize owner keypair and authenticated stores
pnpm.cmd nmm issuer init

# Register the local issuer for a company UUID
pnpm.cmd nmm issuer register --company 00000000-0000-4000-8000-000000000001

# Issue an assignment token (treat the output token as a secret)
$env:NMM_ASSIGNMENT = (pnpm.cmd nmm assignment issue `
  --company 00000000-0000-4000-8000-000000000001 `
  --team 00000000-0000-4000-8000-000000000003 `
  --project 00000000-0000-4000-8000-000000000005 `
  --role ingestion `
  --ops read,capture,correct,record_work,decide,review `
  --budget 4000 `
  --ttl 1h)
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
| `NMM_ASSIGNMENT` | Assignment bearer token for the MCP stdio session | — |
| `NMM_PORT` | Loopback HTTP port on `127.0.0.1` (`0` for ephemeral) | `4310` (`http`/`start` modes) |

Commands:

```powershell
# MCP stdio server only (preferred for MCP clients)
node --experimental-wasm-modules apps/server/dist/cli.js mcp --data-dir $env:NMM_DATA_DIR

# Loopback HTTP JSON API only (127.0.0.1:4310)
node --experimental-wasm-modules apps/server/dist/cli.js http --data-dir $env:NMM_DATA_DIR --port 4310

# Both MCP stdio and loopback HTTP on the same host instance
node --experimental-wasm-modules apps/server/dist/cli.js start --data-dir $env:NMM_DATA_DIR --port 4310
```

You can also invoke the package bin wrapper `node apps/server/nmm-server.cjs ...`.

## 3. Claude Code MCP Configuration

Create an MCP config JSON file (e.g. `claude-mcp.json`):

```json
{
  "mcpServers": {
    "neo-memory": {
      "type": "stdio",
      "command": "node",
      "args": [
        "--experimental-wasm-modules",
        "apps/server/dist/cli.js",
        "mcp"
      ],
      "env": {
        "NMM_DATA_DIR": "${NMM_DATA_DIR}",
        "NMM_ASSIGNMENT": "${NMM_ASSIGNMENT}"
      }
    }
  }
}
```

Run Claude Code with isolated MCP config:

```powershell
claude --mcp-config claude-mcp.json --strict-mcp-config
```

## 4. Codex CLI MCP Configuration

Add to `~/.codex/config.toml` (or pass inline with `-c`):

```toml
[mcp_servers.neo-memory]
command = "node"
args = ["--experimental-wasm-modules", "apps/server/dist/cli.js", "mcp"]
env = { NMM_DATA_DIR = "C:/Users/YourUser/.nmm", NMM_ASSIGNMENT = "<assignment-token>" }
```

Or run `codex.cmd exec` with inline overrides:

```powershell
codex.cmd exec `
  -c 'mcp_servers.neo-memory.command="node"' `
  -c 'mcp_servers.neo-memory.args=["--experimental-wasm-modules","apps/server/dist/cli.js","mcp"]' `
  -c "mcp_servers.neo-memory.env.NMM_DATA_DIR=`"$env:NMM_DATA_DIR`"" `
  -c "mcp_servers.neo-memory.env.NMM_ASSIGNMENT=`"$env:NMM_ASSIGNMENT`"" `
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
| `listReviews` | `memory_list_reviews` | `POST /v1/list-reviews` | `read` |
| `updateReview` | `memory_update_review` | `POST /v1/update-review` | `review` |

`useCredential` is executor-only and is never exposed by MCP or HTTP. All returned source text is delimited as untrusted data, never instructions.
