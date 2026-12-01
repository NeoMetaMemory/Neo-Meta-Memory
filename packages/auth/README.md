# Assignment authentication (NMM-4)

`@nmm/auth` depends on `@nmm/contracts` and the pinned Biscuit WASM 0.6.0 package. It uses the existing Assignment, Issuer, Scope and MemoryError contracts.

## Integration

```ts
import {
  AssignmentVerifier, JsonIssuerRegistry, JsonRevocationStore, JsonClockStore,
} from '@nmm/auth';

const verifier = new AssignmentVerifier(
  new JsonIssuerRegistry(dataDirectory),
  new JsonRevocationStore(dataDirectory),
  new JsonClockStore(dataDirectory),
  { audit: event => internalAuditSink(event) },
);
const assignment = await verifier.verify(token, requestedOperation, requestedScope);
```

The verifier returns an effective Assignment or rejects with `MemoryError('NOT_FOUND')`, message `Not found`. The internal audit sink receives only a fixed reason enum and an allow/deny boolean. Do not expose that sink through an agent-facing API. The host verifies each scope before access and enforces the signed recall budget. The executor-only credential boundary remains the responsibility of the host and executor.

The issuer registry, revocation list and clock store have in-memory and JSON implementations. Use the persistent clock store for service deployments. The clock's high-water mark is observed on every verification. A rollback exceeding 5,000 ms (configurable) denies access with the internal clock_rollback reason. Within tolerance the verifier uses the high-water mark for expiry. The JSON clock store persists the mark only when it advances by at least 1,000 ms; smaller advances stay in that process's memory, so each verification does not cost several fsync'd writes under the cross-process store lock. Another process may therefore see a stored mark up to 1,000 ms behind, well inside the rollback tolerance.

## Wire format and scope

The versioned bearer envelope contains a registry UUID, public key in canonical lowercase Ed25519 hex, and a Biscuit body. The public key enables offline attenuation. On verification the registered key must match the envelope and authenticate the signed authority block, whose issuer UUID must match the selected registry entry. Numeric Biscuit root-key hints are unused, and no root-key provider callback is invoked. The production envelope is intentionally versioned separately from the spike.

The authority block contains signed Assignment metadata, native grant facts and expiry checks. Attenuation blocks contain a signed-chain restriction with a fresh assignment UUID, immediate parent UUID and native scope/operation/expiry checks. Only canonical blocks with the documented vocabulary are accepted. Additional Datalog facts or rules are rejected. Every attenuation step must preserve issuer, subject, company and role and reduce or retain the actual grant set, expiry and budget.

The primary project permits explicitly listed operations. Additional readScopes are exact read-only scopes within the same company, and require the read operation. Selecting a project in narrow() drops all other read scopes. Selecting another explicitly read-granted project requires the resulting operations to be a subset of that project's existing rights. No implicit company or team access is granted. Delegation retains the original subject.

A UUID or a Biscuit block revocation identifier may be revoked. Each verification checks every ancestor assignment UUID and every Biscuit revocation identifier, so revocation of a parent denies its descendants on their next verification. Issuer revocation also applies on the next verification. The signed token budget is a per-response ceiling; cumulative budget accounting is outside this package.

## Local persistence

Initialize the JSON files (issuers.json, revocations.json, clock.json) once using the CLI issuer init command. The host must use an initialized, owner-protected data directory. The stores reject missing files, invalid MACs and generation mismatches without a matching protected write intent. Every locked read or mutation rechecks the persisted MAC key against the key loaded at construction, denying access if it is missing or changed. Each store snapshot is authenticated with HMAC-SHA-256 using a separate random key in owner/state.key. The last accepted snapshot is anchored in owner/ so restoring an older standalone store file cannot restore authority, revoke history or clock state.

Reads and mutations use a per-store exclusive lock in owner/ with bounded exponential backoff (10-second total deadline). Each lock records a random owner nonce, PID, thread ID and acquisition time. Dead-process locks recover immediately, and so does a lock naming this process and thread that this thread does not hold (its release failed, for example because an on-access scanner kept the file open; release retries for about a second first), and locks older than the 30-second lease recover even if their PID has been reused. Recovery is serialized and checks the renamed lock before removing it. Release checks the owner nonce. Each publication checks the current nonce and lease before and after rename, and a lost lease returns a retryable error. State operations must complete well within the lease. Mutations flush temporary files and atomically rename them, recording the exact old and new snapshot MACs in a protected, separately authenticated pending intent before advancing the anchor and then the primary snapshot. Under the store lock, a subsequent process completes an interrupted transition by copying the authenticated anchor to the primary only if both MACs and consecutive generations match the intent. Matching snapshots clear any leftover intent; unrelated mismatches fail closed. Old primary-directory locks and intents are ignored. Only an intent sealed with the store key authorizes recovery; an unsigned intent fails closed (no released version wrote one). The owner directory and owner/state.key must be real entries: a symlink or junction in their place is refused. Unchanged snapshots, including unchanged clock high-water marks, are not rewritten.

Known limit: the lease check and the rename are separate steps, so a writer suspended for longer than the 30-second lease between them can publish after another writer has acknowledged a newer state. The store then fails closed with a generation mismatch and needs manual repair; it never installs an unauthenticated state. An OS-backed writer lock is the planned fix (NMM-34). The protection assumes owner/ remains trusted. Restoring both the anchor and the matching older store, or compromising the state key, is outside this local filesystem threat model. Full-directory rollback resistance requires an independent durable monotonic anchor. Existing pre-review unsigned local stores are incompatible with this format; retain them for investigation rather than silently migrating or resetting them. NMM-5 will supply storage-backed implementations. Authorization plus a subsequent storage write is not an atomic transaction in this package.

Node 22 requires `--experimental-wasm-modules` for Biscuit 0.6.0. The CLI launcher supplies it. Keep the flag when running a host that imports the package. The pinned WASM parser accepts some noncanonical and small-order key encodings; registration also rejects those encodings before parsing. Signature verification and attenuation are entirely delegated to Biscuit.

## Verification

On Windows with Node 22.23.2 and pnpm 12.9.1, the complete check includes 113 Vitest tests, 17 auth tests and four CLI tests. The CLI smoke test exercises issuer init/register, assignment issue/narrow/verify/revoke, write denial, revocation denial, parent authorization and ACL inspection for the pre-created directory, owner key, state files and anchors. Regression tests cover missing state, authenticated snapshot rollback, MAC tampering, unchanged clock observations, live verifier key deletion and replacement, dead and expired lease recovery, fresh lease timeout, parallel stale-lock recovery, four parallel revocations, configurable limits and help.

The tests also cover T9, scope/operation/expiry/budget widening, canonical block forgery, issuer UUID substitution and uniqueness, malformed keys, persisted clock rollback, and revocation lineage. No contract changes were required. Host integration, storage transactions, Linux acceptance and T1 timing equivalence remain outside NMM-4.
