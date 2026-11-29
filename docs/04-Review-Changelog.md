# Review changelog: v0.2 to v0.4
29 November 2026. Records what the review of build pack v0.2 found and where each fix landed. The v0.3 to v0.4 section (30 November 2026) records later owner decisions.

## Owner decisions applied
| Decision | Effect |
|---|---|
| Memory plugs into any harness, not only NeoMetaHarness, and does not wait for any harness to be built. | Memory is a standalone service with its own plugin host. MCP server and HTTP API are the public surfaces. Harness adapters are optional. A local issuer replaces "use the parent harness's auth". NeoMetaHarness is the first reference harness. (Architecture: Integration surfaces, Identity; PRD R8; T14.) |
| Credentials live in memory for faster recall and action, with a hybrid model. | The credential record is recalled like other memory. Each value is stored locally (encrypted, separate key) or in an external vault. Only the tool executor receives values, through `useCredential`. (Architecture: Credentials; PRD R7; T15.) |

## Review findings and fixes
| # | Finding in v0.2 | Fix in v0.3 |
|---|---|---|
| 1 | No redaction, deletion or erasure path. | `redact` tombstones, per-company keys, crypto-shred purge that also covers backups, secret scanner at capture. R11, T13. |
| 2 | No defense against memory poisoning or prompt injection. | Provenance on every record, `proposed`/`confirmed`/`rejected` trust status, delimited untrusted-content rendering, `confirmClaim`. R12, T11. |
| 3 | "Newest valid evidence" was ambiguous. | Valid period and recorded time as separate axes, late-arrival rule, `conflicted` flag with per-company source precedence. T10. |
| 4 | PRD jobs had no API operations. | Added `recordWork`, `listReviews`, `updateReview`, `confirmClaim`, `redact`, `purgeCompany`, grant and group admin, `useCredential`. |
| 5 | Review lifecycle undefined. | States open, acknowledged, resolved, superseded. One open review per decision and condition, with appended entries. Escalation and owner reassignment. Notification provider plus pull queue. T12. |
| 6 | Condition format undefined. | Structured condition schema. Rule for unit and period mismatches. Owner writes or confirms it. |
| 7 | Tests could pass against fakes only, as in v1. | Real-agent gate (T14) at every milestone from M1, with the transcript kept. |
| 8 | Two plugin systems before one product. | One plugin system (memory's own). First-party providers run in-process until M4. The first ticket covers M0 and M1 together. |
| 9 | Depended on an unbuilt harness. | Resolved by the owner decision above. MCP moved from "after the pilot" into M1. |
| 10 | Permission model was read-only and vague. | Separate read and write operations, scope levels, narrowest-scope rule for derived views, signed expiring narrowable assignments, break-glass with audit. T9. |
| 11 | Group sharing storage contradicted itself. | Evidence is read in place. Only learning records live in the group store. Leaving a group hides and rebuilds them. "Learning record" is defined. |
| 12 | Outcomes Only had no consent or anonymity. | Per-company opt-in (default off), minimum contributor count *k*, separate keyed store for the re-identification mapping. T4. |
| 13 | Credentials placement. | Resolved by the owner decision above (hybrid). |
| 14 | Existence hiding had side channels. | Random IDs, identical not-found and not-permitted responses, counts exclude foreign items, timing check in T1. |
| 15 | Memory types in and out of scope were not stated. | Section added. Profiles (Honcho adapter candidate), conversation archives and skills are out of the first release. |
| 16 | No growth or compaction plan. | Period roll-ups, archive window, canonical records never deleted. |
| 17 | Missing non-functional requirements. | Encryption at rest and in backups, TLS and mTLS for remote harnesses, schema migrations, pilot scale figures. |
| 18 | Missing PRD sections. | Problem, non-goals, top supervisor and harness integrator personas, glossary, risks, open questions. |
| 19 | First ticket did not match M0. | The first ticket now covers M0 and the M1 slice together. |
| 20 | Claim types were described three ways. | One list: action, outcome, interpretation. |
| 21 | R5 promised alternatives and open questions, but T2 did not check them. | T2 now checks the alternative, open questions and owner. |
| 22 | Sharing policy and learning export were merged in one row. | They are separate rows in the provider table. |

## v0.3 to v0.4: owner decisions, 30 November 2026
| Decision | Effect |
|---|---|
| Build features, not apps: never plug in another product as-is; rebuild only the features we need as our own code. | Peer profiles are first-party, inspired by Honcho, with no Honcho adapter, service or code. This replaces "Honcho adapter candidate" in the v0.3 architecture, PRD and row 15 above. (ADR 0003.) |
| Peer profiles come after M2. | New milestone M2b between M2 and M3, because profiles hold personal data and need M2's redaction and durable events. (Roadmap; PRD R13; T16.) |
| Only agents and people write facts about peers. | Agents propose facts through a tool; reviewers or the person confirm them. Memory makes no model calls; a built-in deriver is out of scope. (Architecture: Peer profiles; PRD non-goals.) |
| Memory is standalone and assumes no harness. | Removed "NeoMetaHarness is the first reference harness" from the architecture and PRD, and the named NeoMetaHarness adapter from M4. Any harness connects like any other client. |

## Defaults chosen in v0.3 that need owner confirmation
- Minimum contributor count *k* = 5 for Outcomes Only cells.
- Escalation order: owner, then team supervisor, then top supervisor.
- Agent-written claims start as `proposed`. Deterministic extraction from a system-of-record source may auto-confirm.
- Outcomes Only defaults to off for every company.
- Pilot scale: 20 companies, 10,000 source revisions and 20 GB of attachments per company, 10 concurrent agents.
- Assignment token format is still open (Biscuit, macaroons or JWT with an attenuation claim).
