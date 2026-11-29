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

The issuer registry, revocation list and clock store have in-memory and JSON implementations. Use the persistent clock store for service deployments. The clock's high-water mark is observed on every verification. A rollback exceeding 5,000 ms (configurable) denies access with the internal clock_rollback reason. Within tolerance the verifier uses the high-water mark for expiry.

## Wire format and scope

The versioned bearer envelope contains a registry UUID, public key in canonical lowercase Ed25519 hex, and a Biscuit body. The public key enables offline attenuation. On verification the registered key must match the envelope and authenticate the signed authority block, whose issuer UUID must match the selected registry entry. Numeric Biscuit root-key hints are unused, and no root-key provider callback is invoked. The production envelope is intentionally versioned separately from the spike.

The authority block contains signed Assignment metadata, native grant facts and expiry checks. Attenuation blocks contain a signed-chain restriction with a fresh assignment UUID, immediate parent UUID and native scope/operation/expiry checks. Only canonical blocks with the documented vocabulary are accepted. Additional Datalog facts or rules are rejected. Every attenuation step must preserve issuer, subject, company and role and reduce or retain the actual grant set, expiry and budget.

The primary project permits explicitly listed operations. Additional readScopes are exact read-only scopes within the same company, and require the read operation. Selecting a project in narrow() drops all other read scopes. Selecting another explicitly read-granted project requires the resulting operations to be a subset of that project's existing rights. No implicit company or team access is granted. Delegation retains the original subject.

A UUID or a Biscuit block revocation identifier may be revoked. Each verification checks every ancestor assignment UUID and every Biscuit revocation identifier, so revocation of a parent denies its descendants on their next verification. Issuer revocation also applies on the next verification. The signed token budget is a per-response ceiling; cumulative budget accounting is outside this package.

## Local persistence

The JSON files (issuers.json, revocations.json, clock.json) are initialized in an owner-controlled data directory. Each mutation uses an exclusive lock, flushed temporary file and atomic rename. Reads validate state and do not cache permissions. Storage errors and lock contention fail closed. After a process crash a stale lock can require owner intervention; stop all writers and verify state before removing it. The local owner and filesystem are trusted. Deletion, tampering or restoration of an older state directory is outside the rollback protection; preserve the registry, revocations and clock together when backing up. NMM-5 will supply storage-backed implementations. Authorization plus a subsequent storage write is not an atomic transaction in this package.

Node 22 requires `--experimental-wasm-modules` for Biscuit 0.6.0. The CLI launcher supplies it. Keep the flag when running a host that imports the package. The pinned WASM parser accepts some noncanonical and small-order key encodings; registration also rejects those encodings before parsing. Signature verification and attenuation are entirely delegated to Biscuit.

## Verification

On Windows with Node 22.23.2 and pnpm 12.9.1:

- `pnpm.cmd install` passed.
- `pnpm.cmd check` passed, including 44 existing Vitest tests, 10 auth regression tests and the CLI smoke test.
- `node --experimental-wasm-modules --test packages/auth/test/assignment.test.mjs` passed 10/10.
- `node --test apps/cli/test/cli.test.mjs` passed 1/1 with issuer init/register, assignment issue/narrow/verify/revoke, write denial, revocation denial, parent still authorized and Windows ACL inspection.

The tests cover T9, scope/operation/expiry/budget widening, canonical block forgery, issuer UUID substitution and uniqueness, malformed keys, persisted clock rollback, and revocation lineage. No contract changes were required. Host integration, storage transactions, Linux acceptance and T1 timing equivalence remain outside NMM-4.
