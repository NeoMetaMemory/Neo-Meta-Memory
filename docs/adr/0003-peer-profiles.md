# ADR 0003: Peer profiles, built first-party
Status: accepted (owner, 30 November 2026)

## Context
Agents need to remember the people and agents they work with: who someone is across channels, what they prefer and what has been learned about them. Honcho (Plastic Labs) has good ideas for this: peers, a background deriver that learns about peers from conversations, peer representations, perspectives (what one peer knows about another) and a "dialectic" endpoint for asking about a peer.

Architecture v0.3 left profiles out of the first release and named a Honcho adapter as a candidate. The owner's product rule is to build features, not plug in apps: we take only the features we need and build them as our own code, on our own contracts, storage and security model. So there is no Honcho adapter, service, SDK or code, and no Honcho API compatibility.

## Decision
1. **Peers and aliases are core records.** A peer is a person or an agent in one company, with a random ID, a kind (`person` or `agent`), a display name and the scope it was created in. An alias maps an external identity (for example `telegram:<id>`, `email:<address>` or an assignment subject) to one peer and is unique within the company. A merge of two peers is proposed and needs a reviewer's confirmation. Merges keep both IDs resolvable.
2. **Facts about a peer are ordinary claims.** They are typed (usually `interpretation`, or `action` and `outcome` for observed events), record the peer they are about and the peer who observed them, and cite an exact source revision. They follow the existing rules: provenance, two time axes, corrections as new revisions, conflicts, untrusted-content rendering.
3. **Only agents and people write facts. Memory makes no model calls.** The connected agent proposes a fact through a tool, the same as any agent-written claim, and it starts as `proposed`. Holders of `review` confirm or reject it, and a person whose assignment subject is an alias of the peer may confirm or reject facts about themselves. A built-in deriver that reads conversations with an LLM is out of scope; if it is ever added, it is a separate optional provider behind a model-provider interface.
4. **Profiles are built when read and never stored across scopes.** `peerProfile` returns the peer's aliases visible to the caller and its facts within the caller's grants, with trust status and citations, inside the token budget, listing what it left out. It follows the narrowest-scope rule for derived views and is not cached.
5. **Perspectives are filters, not copies.** A caller can ask for the facts one observer recorded about a peer. Scope rules apply on top: facts learned in team A are visible only with team A read grants.
6. **Asking about a peer is recall, not a model answer.** `askAboutPeer` runs scoped retrieval restricted to that peer's facts and returns cited cards. The agent does the reasoning.
7. **Forgetting a peer is redaction.** `forgetPeer` redacts every revision about the peer that the caller may redact, tombstones its aliases and purges profile projections and indexes, through the M2 redaction path. It is audited.
8. **Packaging.** Peer and alias contracts, storage and the write operations are core (contracts, storage provider, host). The read features (profile, perspectives, ask) live in an optional first-party provider, `packages/peer-profile`. Disabling it removes those reads and leaves recall, decisions, handoff and peer records intact.
9. **Operations.** No new permission operation. Reading a profile needs `read`. Creating peers and aliases and proposing facts need `capture`. Correcting needs `correct`. Confirming, rejecting and merging need `review`. Forgetting needs `redact`.
10. **Milestone.** Peer profiles are milestone M2b, built after M2 because they hold personal data and depend on M2's redaction and durable event processing. M2b closes with T16 and a T14-style real-agent run.

## Left out deliberately
Honcho's server, API and SDKs; model calls inside memory (deriver, dialectic answers, summaries); storage of raw sessions and messages (the harness keeps them and may capture a conversation as a source); semantic embeddings for peers (a later retrieval provider can add them); peers shared across companies (sharing follows the existing Sharing rules).

## Consequences
- Contracts gain `Peer`, `PeerAlias` and the peer fields on claims; storage gains peer and alias tables in each company store, as a versioned schema migration.
- MCP tools (proposed names): `memory_peer_resolve`, `memory_peer_observe`, `memory_peer_profile`, `memory_peer_ask`, `memory_peer_merge`. Confirming facts uses `confirmClaim`, and `forgetPeer` is not an MCP tool (like `redact`).
- Profiles add personal data to every company store, so T1, T5 and T13 coverage extends to peers.
