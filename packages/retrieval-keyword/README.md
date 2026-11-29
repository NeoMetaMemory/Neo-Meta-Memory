# Keyword retrieval and recall rendering (NMM-7a)

The retrieval package depends only on contracts. Its pure scorer accepts cards and claims plus exact source revisions, query metadata, and a trusted host-provided read-scope predicate. It checks record, contributing and evidence scopes before scoring. It drops redacted records and evidence with missing or mismatched revisions. Tokenization preserves Unicode letters, combining marks (`\p{M}`), and numbers so scripts such as Devanagari (`कार` vs `कीर`) stay distinct. Keyword overlap, topics, project and period contribute fixed weights; equal scores retain input order. The storage caller is responsible for supplying complete provenance and selecting the appropriate revision as of the requested time.

`rankKeywords` produces a scope-filtered ranked snapshot branded at runtime via a module-private token and `WeakSet` (`isScopeFilteredRankedMatches`). `renderRecall` rejects unbranded inputs (including forged prototypes or direct constructor bypasses in JavaScript) and requires explicit tokenizer and source-wrapper dependencies. The composition entry point `renderMemoryRecall` in `apps/recall` wires the existing capture wrapper and `js-tiktoken` (`1.0.21`). This keeps provider-to-provider imports out of the retrieval package and makes the renderer reusable without storage. The host must supply a verified scope authorizer; this in-process type boundary is not an authentication mechanism.

## Authoritative metadata vs untrusted source blocks

For claims, `renderRecall` selects the evidence entry matching `claim.evidence` (including its `locator`) even when supplemental evidence is prepended. Authoritative claim/card metadata (`trustStatus`, `conflicted`, `metric`, `units`, `period`, `revision`, `evidenceRevision`) is emitted on a `@nmm-meta ` line outside `<untrusted-source>`, while the claim value or card summary sits inside `<untrusted-source>`. Citation syntax (`[digits]`) is reserved for renderer-generated references: `[digits]` sequences (including fullwidth `［digits］`), XML delimiters, and `@nmm-meta` prefixes are escaped (`&#91;...&#93;`, `&#64;nmm-meta`) in all provider-supplied fields and inside `wrapUntrustedContent`.

## Budget modes

`RecallOptions.budgetMode` supports two modes (default `'context'`):

- **`'context'` (default):** Counts tokens only on the rendered `context` string (times `safetyFactor`, default `1.10`, rounded up). Structured `references` and `omittedRefs` are outside the text budget.
- **`'full_response'`:** Counts tokens on the full serialized JSON response envelope (`context`, `references`, `omittedRefs`, `matchedCount`, `renderedCount`) times `safetyFactor`, for MCP tool responses (`memory_recall`) whose total wire payload must fit the caller's budget. If even an empty envelope with `omittedRefs` exceeds `tokenBudget`, `context` stays empty (`renderedCount = 0`) and `tokensUsed` reports the envelope size.

References map numeric labels to exact source revision and locator. Omitted refs include skipped summaries and unavailable or over-budget source details, so a ref may occur in both the mapping and omissions. All counts are derived from authorized ranked matches. Source text that fails secret scanning aborts rendering.
