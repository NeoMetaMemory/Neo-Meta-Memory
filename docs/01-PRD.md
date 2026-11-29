# Neo Meta Memory | Product requirements
Planning baseline v3 · 30 November 2026 · Works with any agent harness

## Problem
Agents start each session with no reliable memory of a company's work. They re-ask, re-derive or invent facts. They cannot tell a measured result from a guess. When a fact behind an earlier decision changes, nobody learns which open action needs another look. Memory built into a single harness locks that knowledge to the harness. Memory that ignores tenancy leaks one client's information to another.

## Product promise
A fresh worker on any harness can pick up a company assignment, find current evidence within a bounded prompt, explain a decision and act with the credentials it is allowed to use. When a premise changes, its owner learns which outstanding action deserves another look. All runtime components run on hardware the operator controls.

## Non-goals for the first release
- Being an agent harness, orchestrator or chat UI.
- Running business actions on its own. Memory flags; owners decide.
- Raw conversation archives and procedural skills (see Architecture, "Memory types in scope").
- Model calls inside memory. Agents and people write facts; memory stores, scopes and recalls them.
- Production vector infrastructure, distributed offline writes and automatic model training.

## People and jobs
- **Worker (agent).** Receive a small assignment-specific index, open a relevant overview, cite an exact passage or metric, use a permitted credential through its tool executor, and record work for the next session.
- **Team supervisor.** Read decisions, owners, open work and changed premises. Acknowledge and resolve reviews. Receive escalations and reassigned ownership.
- **Top supervisor.** Hold grants across the teams of one company (or a sharing group). Receive the last level of escalation. Uses the same API and checks as everyone else.
- **Platform owner.** Configure companies, issuers, sharing groups, providers and budgets. Inspect content only through audited break-glass access. Restore a company from backup and purge a company.
- **Internal analyst.** Compare eligible operational outcomes across workflows and trace corrections within authorized datasets.
- **Harness integrator.** Connect a harness through MCP, HTTP or a harness adapter without changing memory.

## Glossary
- **Company.** A tenant with its own isolated store and keys. "Client" means a company that is not owned by the operator.
- **Assignment.** A signed, expiring token naming issuer, subject, company, team, project, role, operations and budget.
- **Source revision.** One immutable version of a captured source.
- **Claim.** A typed statement (action, outcome or interpretation) extracted from a source revision, with a valid period and trust status.
- **Card / overview.** A one-line routing entry, and the short page it points to.
- **Decision / condition / review.** A recorded choice, the structured premise it depends on, and the owner check raised when that premise changes.
- **Learning record.** A typed, derived generalization across outcomes, with lineage.
- **Credential handle.** A reference an agent can see, standing for a secret value it never sees.
- **Peer / alias.** A person or agent the company works with, and an external identity (chat ID, email, assignment subject) that resolves to it.
- **Peer profile.** The facts about a peer that the caller may read, assembled on read with citations and trust status.

## Release requirements
| ID | Observable behavior | Acceptance |
|---|---|---|
| R1 | Derive company, team, project, role and grants from a signed, expiring assignment. Read and write operations are granted separately. Apply grants to every read, write and derived view. Narrowed assignments never widen. Revocation takes effect mid-task. Hide the existence of foreign records. | T1, T5, T9 |
| R2 | Capture immutable source revisions with provenance. Cite an exact local record, passage or report row. Classify claims as action, outcome or interpretation. Keep valid period and recorded time separately. Preserve correction history. Mark and surface conflicts between sources. | T2, T3, T10 |
| R3 | Offer cards with a one-line reason to open, short overviews and exact evidence, each showing trust status. Report context budget, cited revisions and omitted references. Support scoped keyword and metadata search. | T1, T2 |
| R4 | A decision carries an owner, evidence dependencies, alternatives, open action and an optional structured condition. A changed confirmed premise creates or updates a single review. Reviews follow the open, acknowledged, resolved, superseded lifecycle with escalation. The owner controls any resulting business action. | T3, T12 |
| R5 | Each project has a readable handoff with current decisions, alternatives, recent changes, open questions, open work, work-log entries and owners. Workers and supervisors use the same API. | T2, T3 |
| R6 | Outcomes Only is a per-company opt-in and exports only typed, allowlisted fields with a minimum contributor count. Full Internal Sharing lets designated owned companies read each other's evidence in place. Platform learning, confidential group learning and credentials have distinct access paths. Leaving a group hides and rebuilds learning derived from that company. | T4, T5 |
| R7 | Store credentials as recallable records. Secret values are kept locally (encrypted) or in an external vault, per credential. Only the authorized tool executor receives a value. Values never reach model context, derived text, logs, exports or learning stores. Every use is audited. | T15 |
| R8 | Works with any harness. Ship an MCP server and an HTTP API with a versioned contract. A harness adapter is optional. Run and pass acceptance with no harness installed, using the local issuer. | T14 |
| R9 | Storage, capture, secret scanning, retrieval, wiki, handoff, decision review, sharing, learning export, credentials and notification are replaceable providers behind versioned interfaces. | T6, T7 |
| R10 | Run locally with encrypted libSQL as the first storage provider. Retry interrupted work, preserve concurrent revisions, and restore evidence, attachments, credentials and checkpoints together. | T7, T8 |
| R11 | Redact a revision so its content leaves the store, projections, indexes and exports. Purge a company by destroying its key, which also makes its backups unreadable. | T13 |
| R12 | Treat all captured content as untrusted data. Agent-written claims start as proposed. Recall delivers content in delimited, provenance-marked blocks. | T11 |
| R13 | Keep peers (people and agents) with aliases that resolve external identities to one peer; merges need review. Facts about a peer are cited claims that agents propose and reviewers or the person confirm. A profile is built on read within the caller's grants and budget, can be limited to one observer's perspective, and can be queried with cited recall. Forgetting a peer removes its facts from the store, projections, indexes and exports. Memory makes no model calls for this. Disabling the profile provider leaves the rest working. | T16 |

The test procedures are in `03-Engineering-Handoff.md`.

## Scope after the first working slice
Complete the requirements above for the pilot; peer profiles (R13) arrive in M2b, after M2. Then assess reviewed entity merges beyond peers, and file/Markdown import and export. Rank them by measured need. Experiment with importance scoring, embeddings and compression against the keyword baseline. The pilot includes a local retriever extension demonstration and a second harness connection.

## Product measures
Track current-answer and citation accuracy on a maintained fixture set, input tokens per task, retrieval latency on target hardware, duplicate or missed reviews, incorrect disclosure across scopes, and secret values found anywhere outside the credential path. Record cold and warm measurements. Initial hard gates:
- correct answers on mandatory fixtures
- zero scope violations
- zero leaked secret values
- no duplicate review on replay
- compliance with the configured context budget
- a passing real-agent run on a live model (T14) at every milestone from M1

Set latency targets after the first hardware baseline.

## Expected scale for the pilot
Up to 20 companies, 10,000 source revisions and 20 GB of attachments per company, and 10 concurrent agents on one machine. Revisit these after the pilot.

## Risks
| Risk | Mitigation |
|---|---|
| Tests pass only against fakes, as happened in Neo Meta Harness v1. | T14 real-agent gate at every milestone from M1. |
| The plugin platform is built before the product works. | First-party providers run in-process until M4. M1 is a working vertical slice. |
| Cross-tenant leakage through derived views or caches. | Narrowest-scope rule for stored views, read-time checks, and T1/T5 at every milestone. |
| Poisoned memory from a wrong or compromised agent. | Provenance, proposed status and untrusted-content rendering (T11). |
| A secret is captured in content. | Secret scanner at capture, redaction (T13). |
| The client contract forbids outcome sharing. | Per-company opt-in, default off. |
| Peer profiles hold personal data and wrong guesses about people. | Facts start proposed and cite sources; the person can reject them; forget-peer redaction; scope rules and T16. |

## Open questions
- Which assignment token format: Biscuit, macaroons or signed JWT with an attenuation claim?
- Default *k* for Outcomes Only cells (proposed 5).
- Default escalation timings for unacknowledged reviews.
- Which external vault adapters ship first.
- Tokenizer used for budget accounting when the agent's model is unknown.
