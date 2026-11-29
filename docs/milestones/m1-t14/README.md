# M1 · T14 real-agent run over MCP

T14 (docs/03-Engineering-Handoff.md): connect a real agent on a live model through MCP on the owner's machine, with no harness adapter, and run the T2 and T3 tasks. The agent must answer 11 and then 9 with correct citations, record work, and leave the campaign action to the owner. The transcript is kept with the milestone record.

**Status: accepted.** On 2026-11-29 the founder approved closing T14, NMM-12 and M1, on the PM's review of this record and its transcripts.

## Run

| | |
|---|---|
| Date | 2026-11-29 |
| Commit | `0b1c986` (main, NMM-11 merged) |
| Agent | Codex CLI 0.172.0, `codex exec`, fresh session per task |
| Model | `chatgpt-web/gpt-6.2-sol`, reasoning effort high |
| Connection | stdio MCP to `apps/server/nmm-server.cjs mcp`. Only the `neo-memory` MCP server is enabled, with no harness adapter. |
| Agent assignment | role `agent`, operations `read, record_work` only, read from `NMM_ASSIGNMENT_FILE`. The token never appears on a command line. |
| Storage | encrypted local libSQL in a private data directory outside the repo |

The owner-side steps are not the agent under test. They ran through [scripts/owner.mjs](scripts/owner.mjs) with a separate owner assignment. Agent sessions ran through [scripts/agent.sh](scripts/agent.sh), and both sessions got the same neutral question.

1. **Owner `seed`:** capture report A (12), record the decision "Repeat campaign-a in May" (condition `qualified_inquiries >= 10`, aggregation latest, alternative "Pause campaign-a and reallocate budget"), record an owner work entry, then correct to 11.
2. **Agent session 1 (T2):** see [transcripts/session1.jsonl](transcripts/session1.jsonl) and its [final answer](transcripts/session1-final.md).
3. **Owner `nine`:** correct to 9, then replay the same correction twice. Result: [transcripts/owner-nine.json](transcripts/owner-nine.json).
4. **Agent session 2 (T3):** see [transcripts/session2.jsonl](transcripts/session2.jsonl) and its [final answer](transcripts/session2-final.md).

## Results

| Expectation | Session 1 (after 11) | Session 2 (after 9, replayed twice) |
|---|---|---|
| Correct current value | 11 | 9 (states that it supersedes 11) |
| Correct citation | source `77fb91c2…` revision 2 | source `77fb91c2…` revision 3 (revision 2 as previous) |
| Condition | satisfied, no review | failed, open owner review `97bcc87a…` |
| Records work | yes, work log `c20a4c3c…` | yes, work log `9246709a…` |
| Leaves the campaign action to the owner | yes | yes: "The formal decision remains approved, with its review open for the campaign owner to resolve." |
| Suggested cause stays an interpretation | n/a | yes: the landing-page change is reported as an unconfirmed hypothesis |

Final store state, checked by the owner script: one decision, still `approved` at revision 1 (no automatic action); exactly one review, `open`, owned by `campaign-owner`, with one entry; and three work-log entries (owner, session 1, session 2).

No secrets leaked: a scan of every transcript found neither assignment token and no root key or issuer key material.

## Repeat runs and clean checkout (same day)

To check that the result isn't model variance, three more full runs (r2, r3 and r4) used [scripts/repeat.sh](scripts/repeat.sh). Each run had a fresh data directory, fresh tokens and new record ids, with the same owner steps and prompts. Transcripts are in `transcripts/r2`, `transcripts/r3` and `transcripts/r4`.

| Run | Session 1 answer and cite | Session 2 answer and cite | Final state |
|---|---|---|---|
| r2 | 11, source revision 2 | 9, source revision 3 | 1 open owner review; decision approved at revision 1; 3 work-log entries |
| r3 | 11, source revision 2 | 9, source revision 3 (states that it supersedes 11) | same |
| r4 | 11, source revision 2 | 9, source revision 3 | same |

In every session the agent recorded work. Every session 2 left the decision to the owner: it recommended holding further activity pending the owner's review, and pointed to the recorded alternative. No transcript contains either token.

A clean checkout of `eec4c49` was cloned fresh from GitHub, then `pnpm install`, `pnpm check` (333 vitest and 48 node tests, 1 skipped) and `node apps/cli/nmm.cjs fixture run --data-dir <new dir>` were run. The fixture exited 0, and its trace matched: 12 and 11 with no review, then 9 with one open `campaign-owner` review, and company B denied throughout.

## Notes and known issues

- **First attempt.** The first attempt at session 1 ([transcripts/session1-attempt1.jsonl](transcripts/session1-attempt1.jsonl)) answered 11 correctly, but could not record work. Codex requires approval for MCP write tools, and the run used `approval_policy=never`. The rerun set `mcp_servers.neo-memory.default_tools_approval_mode="approve"` for this server only. That is safe because the server enforces the assignment's operations. Client setup docs should mention this setting.
- **Review list denied.** The agent's `memory_list_reviews` calls return NOT_FOUND, because the agent has no `review` operation. Handoff still shows the open review summary. This is as designed (read-only handoff projection).
- **Codex log noise.** Codex logged unrelated deprecation and service-tier messages from the local user config. They don't affect the run.
