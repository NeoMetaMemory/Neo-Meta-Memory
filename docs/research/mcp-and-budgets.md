# Token Budgets, MCP Server Design, and T14 Real-Agent Runners (`NMM-R2`)

Research notes preparing **NMM-7** (`recall`), **NMM-10** (MCP server), and **NMM-12** (T14 real-agent gate).

---

## 1. Token budget accounting when the agent's model is unknown

`docs/01-PRD.md` leaves open how `recall` enforces `tokenBudget` when the calling model's tokenizer is unknown. Three options exist:

1. **Fixed conservative tokenizer (`o200k_base` via `js-tiktoken`):** Exact BPE counting for modern OpenAI models; fast once loaded at startup (`533.1 ms` cold load for `o200k_base`, `223.5 ms` for `cl100k_base` in `spikes/r2/measure-tokens.mjs` on Node 22).
2. **Per-assignment tokenizer hint:** Allow the issuer/adapter to supply an optional hint (`o200k_base`, `cl100k_base`, or `safetyFactor`), falling back to the fixed default when omitted (harness-agnostic MCP clients rarely declare their model).
3. **Byte/character heuristic with margin:** E.g., `chars / 4`, `utf8Bytes / 3.5`, or `chars / 3` with zero tokenizer dependency.

Measured against `o200k_base` (`js-tiktoken@1.0.21`) on four Neo Meta Memory fixture-like strings (`spikes/r2/measure-tokens.mjs`):

| Sample | Chars | `o200k` | `cl100k` (err) | `chars/4` (err) | `bytes/3.5` (err) | `chars/3` (err) |
|---|---:|---:|---:|---:|---:|---:|
| Delimited recall + injection fixture | 661 | 219 | 218 (`-0.5%`) | 166 (`-24.2%`) | 189 (`-13.7%`) | 221 (`+0.9%`) |
| Handoff JSON snapshot | 350 | 107 | 104 (`-2.8%`) | 88 (`-17.8%`) | 100 (`-6.5%`) | 117 (`+9.3%`) |
| UUIDs, Windows paths, URLs | 227 | 107 | 106 (`-0.9%`) | 57 (`-46.7%`) | 65 (`-39.3%`) | 76 (`-29.0%`) |
| Non-ASCII German prose | 131 (`144 B`) | 41 | 48 (`+17.1%`) | 33 (`-19.5%`) | 42 (`+2.4%`) | 44 (`+7.3%`) |

**Recommendation:** Use **`o200k_base` via `js-tiktoken`** (singleton loaded once in-process) as the default tokenizer, multiplied by a configurable **`1.10` cross-model safety margin** (or overridden by an optional assignment `tokenizer` hint when a harness knows its model). Heuristics like `chars/4` undercount UUIDs, Windows paths, and XML/JSON delimiters by up to **`46.7%`**, which would silently blow `tokenBudget` under `R3`. Counting with `o200k_base * 1.10` on the *actual rendered block* keeps budgets deterministic and safe across Claude/Gemini/OpenAI models.

---

## 2. MCP server design (`@modelcontextprotocol/sdk` v1.32.2)

### Implemented transports

- **MCP stdio** (`StdioServerTransport`): local single-session JSON-RPC over stdin/stdout; diagnostics go to stderr.
- **Local HTTP JSON API**: `POST /v1/<operation>` on `127.0.0.1`, with the operation routes documented in [the server README](../../apps/server/README.md). Streamable HTTP MCP was considered during research.

### Per-call assignment authentication

- **HTTP:** Supply the assignment through the `Authorization: Bearer` header.
- **stdio:** Set `NMM_ASSIGNMENT_FILE` to a private token file. The server reads it on every call, supporting rotation and narrowing. `NMM_ASSIGNMENT` is the environment-only alternative; a configured file takes precedence and fails closed.
- Never put the token itself in command arguments (including inline client config overrides), URLs or tool arguments. Pass only the file path to MCP clients. Signature, expiry, issuer, revocation, operation and scope are checked on each call.

### Dual output and safety

The server advertises strict input and output schemas and tool annotations in `tools/list`. Its call handler authenticates and authorizes before strict argument validation. Denials return uniform `NOT_FOUND`; authorized malformed arguments return sanitized `INVALID`.

MCP returns both `content` (text) and `structuredContent` (typed JSON). Recall and cite expose source and claim text only in the `text` field, wrapped in `<untrusted-source>` blocks. Treat that text as data and ignore commands inside it. Other tools render their structured results as JSON text.

### Implemented tool schemas

The following types are defined in [provider contracts](../../packages/contracts/src/providers.ts), [entity contracts](../../packages/contracts/src/entities.ts) and [server output schemas](../../apps/server/src/outputs.ts). A request scope is optional and defaults to the verified assignment's project.

| Tool | Input | Structured output |
|---|---|---|
| `memory_recall` | `{ task, tokenBudget?, scope? }` | `{ text, tokensUsed, cards: { evidenceRefs, overviewRef? }[], omittedRefs, credentials }` |
| `memory_cite` | `{ evidenceRef, asOf?, scope? }` | `{ id, revision, scope, recordedAt, predecessor?, hash, contentKind, text }` |
| `memory_capture` | `CaptureInput & { scope? }` | `CaptureResult { ref, status }` |
| `memory_record_work` | `WorkInput & { projectId?, scope? }` | `WorkLogEntry` |
| `memory_correct` | `CaptureInput & { previous: RecordRef, scope? }` | `CaptureResult { ref, status }` |
| `memory_record_decision` | `DecisionInput & { scope? }` | `Decision` |
| `memory_handoff` | `{ projectId?, scope? }` | `{ decisions, stalePremises, openQuestions, openWork, workLog, pendingUpdate }` |
| `memory_list_reviews` | `ReviewFilter & { scope? }` | `{ reviews: Review[] }` |
| `memory_update_review` | `{ reviewId, action: ReviewAction, scope? }` | `Review` |

Recall cards contain references only. The wrapped context is in `text`, and `tokensUsed` reports the counted context against the effective assignment budget. Missing and unauthorized evidence produce the same `NOT_FOUND` error.


---

## 3. Real-agent T14 runners installed on this Windows host

Checked installed binaries on this machine:
- **Claude Code (`2.1.332`)**: `C:\Users\Neo\.local\bin\claude.exe` — supports `-p` print mode, `--mcp-config`, `--strict-mcp-config`, `--permission-mode`, and `--output-format stream-json` transcripts.
- **Codex CLI (`0.172.0`)**: `C:\Users\Neo\AppData\Local\hermes\node\codex.cmd` (use `.cmd`, as `.ps1` is blocked by PowerShell execution policy) — supports `codex exec`, inline `-c` TOML MCP overrides, `--json` JSONL transcript, and `-o` final message capture.
- **Antigravity (`1.5.3`)**: `C:\Users\Neo\AppData\Local\agy\bin\agy.exe` — supports `-p --output-format stream-json` and `agy mcp add` (uses persistent user MCP registry rather than per-run `--mcp-config`).
- **Hermes (`v0.22.2`)** and **OpenCode (`opencode.cmd`)** are also present (`dsh` and `gemini` are not installed).

### Option A (Primary): Claude Code (`claude -p` with isolated `--strict-mcp-config`)
Best for deterministic `T14` CI runs because `--strict-mcp-config` ignores global user MCP servers:

```json
{
  "mcpServers": {
    "neo-memory": {
      "type": "stdio",
      "command": "node",
      "args": ["apps/server/nmm-server.cjs", "mcp"],
      "env": {
        "NMM_DATA_DIR": "${NMM_DATA_DIR}",
        "NMM_ASSIGNMENT_FILE": "${NMM_ASSIGNMENT_FILE}"
      }
    }
  }
}
```

```powershell
claude -p "Recall current campaign inquiries, cite the latest revision, and record work without approving any campaign." `
  --mcp-config fixtures/t14-claude-mcp.json `
  --strict-mcp-config `
  --allowedTools "mcp__neo-memory__*" `
  --output-format stream-json --verbose `
  --no-session-persistence > artifacts/t14-claude-transcript.jsonl
```

### Option B (Secondary / Cross-harness R8 check): Codex CLI (`codex.cmd exec`)
Use stdio with the same private assignment file as the Claude example. Initialize the directory and issue the file as described in the server README.

```toml
# Optional ~/.codex/config.toml block (or pass inline via -c)
[mcp_servers.neo-memory]
command = "node"
args = ["apps/server/nmm-server.cjs", "mcp"]
env = { NMM_DATA_DIR = "C:/Users/YourUser/.nmm", NMM_ASSIGNMENT_FILE = "C:/Users/YourUser/.nmm/assignment.token" }
```

```powershell
$env:NMM_ASSIGNMENT_FILE = Join-Path $env:NMM_DATA_DIR 'assignment.token'
codex.cmd exec `
  -c 'mcp_servers.neo-memory.command="node"' `
  -c 'mcp_servers.neo-memory.args=["apps/server/nmm-server.cjs","mcp"]' `
  -c 'mcp_servers.neo-memory.env_vars=["NMM_DATA_DIR","NMM_ASSIGNMENT_FILE"]' `
  --sandbox read-only --json -o artifacts/t14-codex-final.txt `
  "Recall current campaign inquiries, cite the latest revision, and record work." > artifacts/t14-codex-transcript.jsonl
```
