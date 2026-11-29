# Development roadmap
Delivery order for a solo founder and implementation agents. Gates are demonstrable outcomes. Dates can be set after the first slice shows throughput.

**Every milestone from M1 has a real-agent gate:** a real agent on a live model, connected through MCP on the owner's machine, runs the milestone's scenario and gets the right answer. Tests against scripted fakes are needed but are never enough to close a milestone.

| Milestone | Depends on | Deliverable and exit gate |
|---|---|---|
| M0 · Boot locally | Architecture v0.3 | Start the service standalone with no harness. Sign assignments with the local issuer. Load first-party providers in-process from manifests and reject an incompatible one. Initialize two encrypted company stores. Demonstrate offline startup. |
| M1 · One end-to-end decision | M0 | Capture a campaign report and record an approval with a structured condition. Read its card and evidence, apply two corrections and show one supervisor review. Demonstrate isolation using a second client. Ship the MCP server for recall, cite, capture, record work, correct, record decision and handoff. Pass T1–T3, T9 and T14 with real local storage. |
| M2 · Reliable work and handoff | M1 | Add durable event processing, revision conflicts, recovery, read traces, the full review lifecycle with escalation, the two time axes and source conflicts, untrusted-content handling, owner handoff with work log, deterministic page rebuilds, redaction and company purge. Pass T7, T8 and T10–T13, including encrypted backup restore. |
| M2b · Peer profiles | M2 | Peers and aliases with reviewed merges, agent-proposed cited facts, profiles built on read, perspectives, `askAboutPeer` and forget-peer redaction, as first-party code with no model calls (ADR 0003). The read features ship as the optional `peer-profile` provider. Pass T16, rerun T1 and T13 with peers, and a real agent over MCP records a fact about a person in one session and answers from it with a citation in a fresh session. |
| M3 · Sharing, learning and credentials | M2b | Add per-company opt-in typed platform exports with a minimum contributor count, group-only confidential learning, membership revocation with rebuild, and hybrid credentials (local encrypted plus one external vault adapter). Replay an outcome correction. Pass T4, T5 and T15. |
| M4 · Extension and pilot acceptance | M3 | Run third-party providers in isolated workers with brokered handles. Install a second local retrieval plugin for one company, replay its index, measure it against keyword retrieval, disable it and verify fallback. Connect a second harness (any harness adapter or a bare MCP client). Pass T6 and rerun T1–T15 with external connectivity disabled. Deliver the local setup, backup and recovery instructions and one founder acceptance demo. |

## First implementation ticket
The first ticket covers M0 and the M1 slice together, so the host is never built ahead of a working product. Build the vertical slice with a structured campaign report as input. Use deterministic extraction of its dated inquiry count so that model variance cannot hide a lifecycle bug. Implement the same capture, evidence, retrieval and decision interfaces that future plugins will use, with providers in-process. Run the slice across two company assignments.

Definition of done:
- one local command to start
- one command to seed and run the fixture
- an output trace showing the card, source revision, trust status, changed condition, review owner and the second company's result
- a recorded run of a real agent over MCP that answers the T2 and T3 questions correctly
- no credentials or private source text in diagnostic logs

## Handoff between milestones
The implementation agent records the commit, commands, fixture results, the real-agent run transcript, known defects and the next unblocked ticket. Automate milestone checks locally. The founder checks the real-agent run at each milestone and does the full test at the pilot demo. If a later provider needs another interface, add a versioned contract and its conformance check before changing existing callers.
