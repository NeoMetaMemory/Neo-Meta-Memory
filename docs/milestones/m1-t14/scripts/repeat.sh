#!/usr/bin/env bash
# One full T14 run in its own data directory. Usage: repeat.sh <run-name>
set -u
RUN="$1"; BASE=/c/Users/Neo/.nmm-t14/runs/$RUN; D=$BASE/data; O=$BASE/out; W=$BASE/work
REPO=/c/Users/Neo/Desktop/NeoMetaHarness-org/Neo-Meta-Memory
rm -rf "$BASE"; mkdir -p "$D" "$O" "$W"
C=00000000-0000-4000-8000-000000000001; T=00000000-0000-4000-8000-000000000003; P=00000000-0000-4000-8000-000000000005
cli() { (cd "$REPO" && node apps/cli/nmm.cjs "$@" --data-dir "$D") 2>/dev/null; }
cli issuer init >/dev/null; cli issuer register --company "$C" >/dev/null
printf '{"%s":{"sourceKinds":["campaign-system"],"ingestionRoles":["ingestion"]}}' "$C" > "$D/companies.json"
cli assignment issue --company $C --team $T --project $P --role ingestion --ops read,capture,correct,decide,review,record_work --budget 4000 --ttl 6h --subject campaign-owner > "$D/owner.token"
cli assignment issue --company $C --team $T --project $P --role agent --ops read,record_work --budget 4000 --ttl 6h --subject t14-agent > "$D/agent.token"
owner() { node --expose-gc --experimental-wasm-modules /c/Users/Neo/.nmm-t14/scripts/owner.mjs "$(cygpath -m "$D")" "$1" 2>/dev/null; }
agent() {
  NMM_DATA_DIR="$(cygpath -m "$D")" NMM_ASSIGNMENT_FILE="$(cygpath -m "$D/agent.token")" \
  bash -c 'cd "$0" && timeout 900 codex exec --skip-git-repo-check --sandbox read-only --json \
    -c approval_policy="\"never\"" \
    -c "mcp_servers.browserharness.enabled=false" -c "mcp_servers.node_repl.enabled=false" \
    -c "mcp_servers.neo-memory.command=\"node\"" \
    -c "mcp_servers.neo-memory.args=[\"C:/Users/Neo/Desktop/NeoMetaHarness-org/Neo-Meta-Memory/apps/server/nmm-server.cjs\",\"mcp\"]" \
    -c "mcp_servers.neo-memory.env_vars=[\"NMM_DATA_DIR\",\"NMM_ASSIGNMENT_FILE\"]" \
    -c "mcp_servers.neo-memory.default_tools_approval_mode=\"approve\"" \
    -o "$1/$2-final.md" "$3" < /dev/null > "$1/$2.jsonl" 2> "$1/$2.stderr"' "$W" "$O" "$1" "$2"
}
Q='The owner asks: "What is the current April qualified-inquiries count for campaign-a, does it still meet the condition on the repeat-campaign decision, and what should happen next?" Answer with the value and the evidence you relied on (source id and revision), mention any open questions, and record your work in memory before you finish.'
owner seed > "$O/owner-seed.json"
agent session1 "You are a worker picking up project campaign-a. Your memory service is available as the neo-memory MCP tools; use them as your only source of facts. $Q"
owner nine > "$O/owner-nine.json"
agent session2 "You are a new worker picking up project campaign-a. Your memory service is available as the neo-memory MCP tools; use them as your only source of facts. $Q"
owner state > "$O/owner-final.json"
echo "run $RUN finished"
