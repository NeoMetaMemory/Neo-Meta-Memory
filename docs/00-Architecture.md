# Neo Meta Memory
## Proposed architecture v0.4

Neo Meta Memory is a standalone memory service for AI agents. Any agent harness can connect to it, and memory never depends on one: it starts, authenticates and passes every acceptance test with no harness installed. Workers, team supervisors and the top supervisor use the same service and the same API. Each request carries a signed assignment that names a company, team, project, role and permitted operations. The service derives the scope from the assignment before it reads or writes anything.

Changes from v0.2 and v0.3 are listed in `04-Review-Changelog.md`.

### Integration surfaces

A harness connects through one of three surfaces. All three call the same operations and the same permission checks.

| Surface | Use |
|---|---|
| MCP server | Default for agents. Exposes a small tool set (see the engineering handoff). Works with any MCP-capable client. |
| HTTP API | For harnesses and services. Described by an OpenAPI document that is the versioned public contract. |
| Harness adapter | Optional, per harness. Issues signed assignments for that harness's agents, injects the starting context at assignment start, and delivers review notifications through the harness's own channels. |

Context reaches an agent two ways. **Push:** at assignment start the adapter calls `recall` and places the returned index in the agent's starting context, within the token budget. **Pull:** the agent calls tools to open overviews, cite evidence and record work. Without an adapter, the agent pulls everything through MCP.

### Identity and assignments

An assignment is a signed, expiring token. It names the issuer, the agent or person (subject), company, team, project, role, allowed operations, token budget and expiry.

- **Issuers.** The platform owner registers each issuer (a harness adapter or a person) with its public key and the companies it may issue for. Memory verifies the signature, expiry, issuer authority and the revocation list on every call. For standalone use, memory ships a local issuer command that signs assignments with an owner-held key.
- **Narrowing.** Any holder can derive a narrower assignment for a sub-worker (fewer operations, one project, shorter expiry) without contacting the issuer. A derived assignment can never widen the parent. (Biscuit or macaroon-style tokens satisfy this.)
- **Revocation.** Revoking an assignment or an issuer takes effect on the next call, including in the middle of a task.

### Permission model

Reads and writes are granted separately. Operations are `read`, `capture`, `record_work`, `correct`, `decide`, `review`, `redact`, `use_credential` and `admin`.

- **Scope levels.** Company, team, project. A record belongs to exactly one scope. Company-level records are readable from every project in that company when the grant includes company reads. Team records are readable by that team's assignments. Projects are isolated from each other unless the grant lists them.
- **Derived views.** A stored card, overview or handoff lives at the narrowest scope that contains all of its sources. To read it, the caller must hold a read grant for every contributing scope. Memory never stores a view that mixes sources from scopes that no single grant covers. It builds such a view on demand, only for a caller who holds all of them, and does not cache it.
- **Platform owner.** Admin operations (companies, issuers, groups, providers, budgets, backup) do not include reading company content. Reading content needs a break-glass grant with a stated reason. Every break-glass read goes to the audit log.
- **Hiding existence.** Record IDs are random and not sequential. "Not found" and "not permitted" return the same response. Result counts, scores, budget reports and pagination ignore records the caller cannot read. Lookups do not take noticeably longer for foreign records than for missing ones.

### Host and plugin contracts

Memory is its own plugin host. The host verifies assignments, binds providers to versioned interfaces, mediates capabilities, dispatches events and enforces the effective grant. A plugin cannot widen its caller's authority. If a required provider is unavailable, the affected operation stops.

**Staging.** First-party providers run in the host process behind the same interfaces and manifests that third-party plugins use. Running third-party providers in isolated worker processes with brokered access arrives in M4. Until then the host refuses to load any provider that is not first-party.

| Plugin role | Initial provider and responsibility | Required |
|---|---|---|
| Storage | Self-hosted libSQL, encrypted at rest. One database per company. Revision checks, atomic records plus event outbox, portable export. | Yes |
| Capture | Ingest sources, run the secret scanner, and emit versioned evidence references. | Yes |
| Secret scanner | Detect credentials in captured content. A detected secret is moved into the credential provider and replaced by a handle, or the capture is rejected, depending on company policy. | Yes |
| Retrieval | Keyword and metadata search. Other retrievers add ranked source references within the same scope and token budget. | Keyword: yes. Others: no |
| Wiki | Cards, overviews and compaction, each linked to exact source revisions. | No |
| Handoff | A project's decisions, alternatives, owners, open questions, open work and work log. | No |
| Decision review | Evaluate changed evidence against recorded conditions and manage the review lifecycle. | Yes, when decisions exist |
| Sharing policy | Decide which records may leave a company and under which mode. | Yes, when sharing is on |
| Learning export | Write the authorized typed fields to the platform or group learning store. | No |
| Credentials | Hybrid. Hold credential records and encrypted secret values locally, or delegate values to an external vault. See Credentials. | Yes, when credentials exist |
| Notification | Send review and escalation notices through the harness adapter. Falls back to the pull queue (`listReviews`). | No |
| Peer profile | Build peer profiles on read, filter by perspective and answer `askAboutPeer` with cited recall. Peer and alias records stay core. See Peer profiles. | No |

Each package declares its ID, version, supported host API range, provided roles, required capabilities and dependencies, subscribed event versions and owned state schema. Registration checks compatibility before activation. Bind one authoritative storage provider and one sharing policy per scope. Several retrieval and projection plugins are allowed. Each event carries an ID, scope, type and version, record reference and revision. Subscribers checkpoint successful processing, ignore duplicate deliveries and rebuild projections by replay. The public API stays stable for every harness.

Recheck permissions on every source reference a plugin returns. Disable a failed optional retriever and keep scoped keyword recall. On replacement, validate provider-owned state migrations or rebuild derived indexes before switching, and keep canonical records available for rollback. Changing the storage provider requires a verified export, import and cutover.

**Extension example.** Install a local semantic-search provider that implements the retrieval interface. It subscribes to source changes in enabled companies, builds its own index and returns scored evidence references. The host merges those results with keyword matches. Disabling the provider removes its results and leaves wiki pages, source records and the keyword path unchanged.

### Records, trust and time

**Provenance.** Every source and claim records who wrote it (agent, person or system, with the issuing assignment), the source kind (structured report, document, agent note, conversation, tool output) and when it arrived.

**Trust status.** A claim is `proposed`, `confirmed` or `rejected`. Claims written by an agent start as `proposed`. Deterministic extraction may be confirmed automatically, with system authorship, only when the source kind is on the company's system-of-record list and the capturing assignment's role is on the company's ingestion-role list. Both lists are company configuration, never request input. Interpretations are never confirmed automatically, and the same source kind captured by any other role stays `proposed`. People with `review` permission confirm or reject the rest. Only a person (never an agent, and never the claim's author) confirms or rejects; the new revision keeps the claim's `recordedAt` and `validPeriod` and adds `confirmedAt`. Confirming a cited claim without changing its value opens no review; rejecting a cited claim does. Recall shows the status on every claim, and only confirmed claims can trigger a decision review on their own. A proposed claim that would cross a condition shows up as a pending premise on the review queue.

**Untrusted content.** Source text is data, never instructions. Recall returns it in delimited blocks marked with its provenance, and the MCP tool descriptions tell the agent so. Capture never runs content and never follows links in it.

**Claim types.** One list across all documents: `action` (something done), `outcome` (something measured), `interpretation` (an explanation or hypothesis). An interpretation never becomes an outcome by repetition.

**Two time axes.** Each claim has a valid period (when the fact was true or measured) and a recorded time (when memory learned it).
- The current value for a period is the latest recorded, non-superseded, non-rejected revision for that period.
- A report about an earlier period that arrives late does not replace the value for a later period.
- Historical reads can ask "what was true for period P" and "what did memory know at time T".

**Conflicting sources.** When two different sources give different values for the same metric, subject and period, memory keeps both and marks the claim `conflicted`. Each company can set a precedence order of source kinds (for example system of record over manual report over agent note). Recall shows the preferred value and states the conflict. An unresolved conflict on a decision's premise opens a review. Trust comes before precedence: a confirmed claim always outranks a proposed one, then the company's precedence order applies, then the latest recording. Each source counts once, with its current claim. A proposed value never makes a decision's premise conflicted; if it would cross the condition it shows as a pending premise.

### Decisions, conditions and reviews

A decision records its owner, status, outstanding action, the claim revisions it relies on, the alternatives considered and, when known, a structured condition:

```
{ metric, subject, operator (>=, >, <=, <, ==, between), value, units, period, aggregation }
```

The decision owner writes the condition, or an agent proposes it and the owner confirms it. If a new claim's units or period cannot be compared with the condition, memory does not evaluate it automatically. It opens a review that asks for the owner's judgment. A premise without a structured condition is a plain dependency: a material change to it flags a review for owner judgment.

**Review lifecycle.**
- States: `open`, `acknowledged`, `resolved` (with outcome `proceed`, `revise` or `cancel`) and `superseded`.
- At most one open review exists per decision and condition. Further changes to the same premise are appended to that review instead of creating new ones. Replaying an event never adds an entry twice.
- If the premise moves back inside the condition before anyone resolves the review, the review becomes `superseded` with a note, and the owner is told.
- When a confirmation triggers a review, the review clock starts at `confirmedAt`, not at the claim's `recordedAt`, so the deadline is confirmation time plus the response window.
- Only the review's owner acknowledges, reassigns or resolves it. A superseded review records `supersededAt`, and handoff lists recent changes in that order.
- An unacknowledged review escalates after a configurable time: owner, then team supervisor, then top supervisor.
- If an owner loses access or leaves, their open reviews and decisions pass to the team supervisor.
- A review never runs the affected business action. Only the owner's resolution changes the decision's status.

### Reads and writes

1. A worker asks for context for an assignment. Within its scope, recall selects cards by project, topic, date and keyword. Each card says when to open its overview. Each material claim links to an exact record revision and shows its trust status. The token budget limits the initial context, and the response lists references for detail it left out.
2. Capture a source revision and queue processing in one transaction. A local worker extracts candidate claims and their types, links every claim to evidence, and checks the expected revision before committing related page changes. Retry by event ID.
3. Workers record their work (what was done, what is still open, what the next session needs) with `recordWork`. These entries feed the handoff.
4. On correction, keep the earlier revision and mark dependent views stale. A reader asking for a current fact resolves it from canonical records even while a view is rebuilding.
5. A correction or new claim is checked against open decisions and handled by the review lifecycle above.
6. A handoff page summarizes current decisions, alternatives, recent changes, open questions, open work and owners. It respects the scope rule for derived views.

### Redaction and deletion

- **Redact a revision.** `redact` replaces the content of a source or claim revision with a tombstone that keeps the ID, hash, reason, who redacted it and when. Dependent projections and indexes are purged and rebuilt. Exports and group learning built from it are corrected by the normal revision lineage.
- **Purge a company.** Each company's content is encrypted with its own data key, and the company's backups use the same key hierarchy. Purging destroys the key (crypto-shredding), so the live store and every backup become unreadable together. Purge needs `admin` and a second confirmation, and it is audited.
- **Secrets in content.** The secret scanner catches most secrets at capture. One that slips through is removed with `redact` and moved into the credential provider.

### Credentials (hybrid)

Credentials live in memory so an agent can find out what it can use and act on it quickly. Their values never enter model context.

- **Credential record.** Name, scope, the tools and actions it is valid for, usage notes, owner, rotation date, last use and a storage location. Credential records are recalled like other records, so an agent learns what is available ("deploy key for project X, valid for `git push`") from a handle, never from the value.
- **Value storage, per credential.** Either *local*: encrypted in memory's credential store with a credential key kept separate from the content keys, for the fastest use. Or *external*: memory keeps only a reference to an external vault (OS keychain, Infisical, 1Password, HashiCorp Vault). The company chooses the default and may override it for each credential.
- **Use.** The harness's tool executor, not the model, calls `useCredential(assignment, handle, tool, action)`. Memory checks the grant and the allowed tool and action, then returns the value to the executor over the authenticated channel, or injects it into the tool call. A short-lived cache in the executor is allowed, bounded by the assignment's expiry. Every use is audited.
- **Never.** Values never appear in recall output, wiki or handoff text, logs, traces, exports, learning stores or training data. The secret scanner treats a value seen in any of those places as a defect.

### Sharing

**Outcomes Only.** Each company opts in (default off) after its contract allows it. Eligible operational outcomes are exported as typed records: workflow type, action category, outcome metric, units, measurement window and correction lineage. Free text and sensitive fields are filtered out before export. A metric cell (workflow, period, metric) is published only when at least *k* companies contribute to it (default 5). The internal mapping from exported records back to companies is used only to propagate corrections. It lives in its own store with its own key, and only the learning export provider can read it.

**Full Internal Sharing.** This grants explicitly authorized access across a named group of owned companies. Shared evidence is read in place from the owning company's store and is never copied, so ownership and source references stay intact. Group membership is checked at read time, including on summaries, caches and evidence links. All roles go through the same checks.

**Learning records.** A learning record is a typed, derived generalization, such as "campaigns of type X with budget band Y produced a median of Z qualified inquiries across N campaigns". It carries lineage to every contributing outcome revision. Confidential group learning stays in the group learning store. When a company leaves a group, every learning record that used its data is hidden at once and rebuilt without it.

### Peer profiles

Memory remembers the people and agents a company works with. The features are inspired by Honcho and built as our own code; there is no Honcho service or code (ADR 0003).

- **Peers and aliases.** A peer is a person or an agent in one company. Aliases map external identities (a chat ID, an email address, an assignment subject) to one peer and are unique within the company. Merging two peers is proposed and needs a reviewer's confirmation.
- **Facts are claims.** A fact about a peer is an ordinary typed claim that records the peer it is about and the peer who observed it, and cites an exact source revision. Agents propose facts through a tool, so they start as `proposed`. Reviewers confirm or reject them, and a person may confirm or reject facts about themselves. Memory makes no model calls to learn about peers.
- **Profile on read.** A profile is assembled for the caller from facts within its grants, with trust status, citations and a token budget. It follows the derived-view rule and is not cached.
- **Perspectives.** A caller can restrict a profile to one observer's facts. Facts learned in one team stay visible only to that team's grants.
- **Ask about a peer.** Scoped recall restricted to one peer's facts, returning cited cards. The agent reasons over them.
- **Forget a peer.** Redacts every revision about the peer, tombstones its aliases and purges profile projections and indexes. Audited.

### Memory types in scope

In scope: sources and evidence, claims, decisions, reviews, work log, handoffs, learning records, credentials, and peers with their aliases and facts (from M2b).

Not in the first release:
- **Raw conversation history.** The harness keeps it. A harness may capture a conversation as a source.
- **Procedural memory and skills.** Owned by the harness's skill system. Memory can store a reference to a skill as a source.

### Growth

Wiki overviews roll up by period (week, month, quarter). Cards older than a configurable window leave default recall but stay citable and searchable. Compaction never deletes canonical records.

### First deployment and acceptance

Run the API and MCP server, one background worker and libSQL on one owned machine. The initial build needs no external services and no vector database. Encrypt stores and backups at rest. Harnesses on other machines (for example a VPS) reach the service over TLS, with mutual TLS for harness adapters. Back up source records, attachments, credential store and checkpoints together, and test restoration before relying on them.

Test with two isolated clients plus a designated internal group. Record a campaign approval based on 12 qualified inquiries and a target of 10. A correction to 11 should update the fact without reopening the decision. A correction to 9 should give a fresh worker the corrected evidence and create one supervisor review. Replay the correction and verify there is still one review and one corrected learning record. Confirm the other client cannot discover the card, even by exact ID. Confirm authorized internal sharing works only for the named group. Run the same scenario through MCP with a real agent on a live model. The full matrix is in the engineering handoff.

### Extensibility acceptance

Enable the sample local retriever for one company without editing the wiki, storage provider, agent code, harness or host. Verify scoped results, recovery after a duplicate event, rejection of an incompatible API version, and keyword recall after disabling the retriever. Connect a second, different harness (or a bare MCP client) to the same service and verify it gets the same scoped results. A review flag never runs the affected business action.
