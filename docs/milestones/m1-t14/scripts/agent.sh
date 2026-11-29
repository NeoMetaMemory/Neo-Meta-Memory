#!/usr/bin/env bash
# T14 agent session: a fresh Codex exec (ChatGPT web model from ~/.codex/config.toml) with only the neo-memory MCP server.
# Usage: agent.sh <session-name> <prompt>
set -u
NAME="$1"; PROMPT="$2"
W=/c/Users/Neo/.nmm-t14/work; O=/c/Users/Neo/.nmm-t14/out; mkdir -p "$W" "$O"
export NMM_DATA_DIR="C:/Users/Neo/.nmm-t14/data" NMM_ASSIGNMENT_FILE="C:/Users/Neo/.nmm-t14/data/agent.token"
cd "$W" && timeout 900 codex exec --skip-git-repo-check --sandbox read-only --json \
  -c approval_policy='"never"' \
  -c 'mcp_servers.browserharness.enabled=false' -c 'mcp_servers.node_repl.enabled=false' \
  -c 'mcp_servers.neo-memory.command="node"' \
  -c 'mcp_servers.neo-memory.args=["C:/Users/Neo/Desktop/NeoMetaHarness-org/Neo-Meta-Memory/apps/server/nmm-server.cjs","mcp"]' \
  -c 'mcp_servers.neo-memory.env_vars=["NMM_DATA_DIR","NMM_ASSIGNMENT_FILE"]' \
  -c 'mcp_servers.neo-memory.default_tools_approval_mode="approve"' \
  -o "$O/$NAME-final.md" "$PROMPT" < /dev/null > "$O/$NAME.jsonl" 2> "$O/$NAME.stderr"
echo "exit=$?"
