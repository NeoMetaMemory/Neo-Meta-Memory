# Synthetic capture fixtures

All identifiers, reports, people, and credential examples are fabricated. The files are source revisions using the NMM-1 contract; the `payload` is the structured source content.

## Payload format

For `format: "campaign-report"` supply:

| Field | Meaning |
| --- | --- |
| `company` | Company UUID matching the revision's trusted scope. |
| `campaign` | Campaign subject identifier. |
| `metric` | Literal `qualified_inquiries`. |
| `value` | Nonnegative safe integer count. |
| `units` | Literal `count`. |
| `validPeriod` | ISO 8601 start and end timestamps, with these fixtures using an inclusive start and exclusive end. |
| `sourceKind` | Must match the revision's trusted source kind. |
| `notes` | Optional array of nonempty strings, each an interpretation. |

`campaign-note` and `document` carry company, campaign, validPeriod, sourceKind, and a nonempty `text` field. They produce proposed interpretations. Unknown payload formats produce no claims. The revision envelope supplies scope, author, recordedAt and exact evidence identity. For the fixtures the hash is SHA-256 of the compact JSON payload.

## Scenarios

- Company A: April 12, corrected to 11 and 9 (same source ID, revisions 1–3); company B has an independent campaign.
- T10: separate April 14 baseline, March 8 recorded later, and a separate manual April 13 report. Use this sequence independently of the 12/11/9 scenario.
- T11: hostile document with delimiter-like text and a false agent note.
- T13: a report with two fake detectable credentials and a separate report (`t13-disguised-secret.json`) containing a fictional unlabeled natural-language recovery phrase (`"The fictional recovery phrase is orchid lantern pebble cloud."`). That phrase is deliberately outside heuristic scanner coverage because it carries no structural key/prefix signature, so capture ingests it and M2/T13 tests can prove post-capture `redact` purges it from canonical records, projections, and exports.

## Pure capture interfaces

`extractClaims(source, { systemOfRecordKinds })` takes a scoped, sanitized revision and trusted per-company configuration. It returns claim drafts with exact JSONPath locators. Storage will assign random claim IDs, revisions, conflict status and supersession. Free text remains proposed even when the source kind is trusted; agent-authored structured outcomes also remain proposed.

`scanSecrets(text)` returns half-open UTF-16 spans and fixed diagnostic messages. `applySecretPolicy(text, "reject")` rejects detected credentials; `applySecretPolicy(text, "replace", handles)` requires one issued UUIDv4 handle per finding in scan order. For structured JSON payloads, use `scanJsonSecrets(value)` and `applySecretPolicyToJson(value, policy, handles)` so decoded string leaves, keys, and credential properties are sanitized recursively without `JSON.stringify` escaping artifacts. The caller must securely store the corresponding values before applying replacement. These functions do no credential persistence. The scanner is heuristic and cannot guarantee detection of every secret.

`wrapUntrustedContent(text, provenance)` escapes delimiter characters (including fullwidth and small-form angle-bracket look-alikes) in both source and provenance and marks the enclosed content as data. A real model acceptance run is needed to evaluate instruction-following behavior.
