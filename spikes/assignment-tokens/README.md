# NMM-2: Assignment token spike

## Result

Biscuit is viable for the M0 assignment-token contract on Windows with Node 22. The spike uses the unmodified `@biscuit-auth/biscuit-wasm` 0.6.0 package for Ed25519 signing, signature-chain verification, offline attenuation, Datalog authorization and revocation identifiers. All 10 `node:test` tests pass, covering the assignment checks in T9. This is a standalone experiment for NMM-4 review.

## Reproduce

From this directory, on Node 22:

```powershell
pnpm.cmd install --ignore-workspace --frozen-lockfile
pnpm.cmd test
pnpm.cmd bench
```

On shells without the Windows PowerShell execution-policy restriction, use `pnpm` instead of `pnpm.cmd`. The package and lockfile pin 0.6.0. Both scripts supply `--experimental-wasm-modules`, required by the upstream ESM package on Node 22.

## Findings

- Issuer key generation, minting and verifying work with native Biscuit APIs. The verifier receives registered Ed25519 public-key bytes, issuer identifiers, company allowlists, active flags and a revocation set. Issuer private keys exist only in the issuer/fixture. A numeric root key ID selects the registry entry; the signed issuer name must match that entry.
- The authority block signs issuer, subject, company, team, role, budget, expiry and explicit scope/operation grants. Project, team and company-level scopes are exact tuples, with `null` for absent levels. A company or team read needs an explicit grant. The nine operation names come from architecture v0.3. The role is metadata; operations determine authority.
- A holder calls `appendBlock` with the serialized token and public key offline. Each restriction selects one existing project, a nonempty subset of its operations and an expiry no later than the parent. The verifier returns the effective grants and expiry after validating every block. Repeated narrowing works. The issuer, subject, company, role and budget remain signed by the original authority.
- The spike uses a deliberately small, versioned Datalog vocabulary (`assignment_v1`, `grant`, `restriction_v1`, and checks against verifier-supplied `request`/`time`). The metadata is base64url JSON in signed facts. Every block must match the canonical library rendering of its validated metadata and checks. The application rejects any widening, unknown block shape, or added facts/rules. Native Biscuit authorization independently checks the signed grants and every block's expiry and request caveat. This restricts interoperability with arbitrary third-party Biscuit caveats; the production auth package should explicitly version and review the wire format.
- Each request checks all library-generated revocation IDs against the live set. Revoking an ancestor invalidates every descendant on the next call. Revoking a child leaves its parent and sibling usable. Disabling an issuer or removing its company permission also takes effect on the next call. Every failure returns the same `NOT_PERMITTED` error (`not permitted`). The scope must be supplied from the actual target record/operation by the trusted service.
- The 16,384-character input cap, 16-block cap, 1,000 Datalog facts, 100 iterations and 100 ms Datalog time limit are spike choices. The verifier treats limit failures as denials. No results or authorization decisions are cached.

## T9 evidence

`assignment.test.mjs` verifies successful mint/decode, each of the nine operations, offline narrowing, expiry (including the exact deadline), immediate revocation of root and child, issuer registration and status, issuer/company authorization, invalid signature and modified bytes, attempted project/operation/expiry widening, read-only write denial, malicious appended grant facts, exact company/team/project scope isolation and direct native Datalog denial of narrowed requests. Synthetic issuer keys are generated in memory for each fixture.

## Measurements

Measured November 29, 2026, on Windows x64, Node v22.23.2, pnpm 12.9.1, AMD Ryzen 5 3600 6-Core Processor. Each row is 100 warm-up calls followed by 1,000 successful serial calls to the complete verifier, with the real clock, fresh signature validation, block decoding, native authorization and in-memory issuer/revocation lookup. `performance.now()` elapsed time in milliseconds, nearest-rank percentiles. No HTTP, disk or network I/O. The root has two project grants (nine operations on project A, two on project B); the child restricts to read on project A and a shorter expiry.

| Token | p50 (ms) | p95 (ms) | Binary bytes | Base64 bytes |
|---|---:|---:|---:|---:|
| Root | 0.527 | 0.710 | 1,219 | 1,628 |
| Narrowed | 0.968 | 2.039 | 1,626 | 2,168 |

These are local measurements, not a production latency target. Token size depends on IDs, grant count and block depth.

## Windows/WASM issues

- PowerShell blocked `pnpm.ps1` with `PSSecurityException`. The standard `pnpm.cmd` entry point worked without changing system policy.
- Node emits an experimental WebAssembly import warning even on successful execution.
- The initial authorizer probe returned `{ RunLimit: 'Timeout' }`. The documented TypeScript limits argument is `any`; inspection of upstream `src/authorizer.rs` at npm gitHead `69c8b2a595b75d30dfee313c90d9407a77c2eb11` showed the actual property `max_time_micro`. Using `100000` made the cold probe and tests pass. Generic `max_time` and camelCase variants did not.
- The WASM bindings consume `BiscuitBuilder.build` and `AuthorizerBuilder.buildAuthenticated`. Freeing a consumed builder caused `null pointer passed to rust` in the initial smoke run. The spike frees only owned wrappers and clears the consumed builder reference.
- `fromBase64WithProvider` panics if its callback throws or returns a non-key (upstream `src/lib.rs`, `KeyProvider::choose` unwraps both results). The initial rejection tests caught the failure but emitted panic traces. The final implementation supplies a registered fallback public key for unknown/disabled IDs and then denies the request explicitly even if the signature verifies with that fallback. An empty registry is rejected before WASM. The rerun produces ordinary test output with only the experimental import warning. Production registration must validate public keys before admitting them so a malformed configuration cannot throw inside the callback. Consider a validated key-ID envelope plus `fromBase64` if a future version cannot safely handle missing keys. No custom cryptography is required.

## Proposed auth interface

```ts
export type Operation =
  | 'read' | 'capture' | 'record_work' | 'correct' | 'decide'
  | 'review' | 'redact' | 'use_credential' | 'admin';

export interface Scope {
  company: string;
  team: string | null;
  project: string | null;
}

export interface DecodedAssignment {
  issuer: string;
  subject: string;
  company: string;
  team: string;
  role: string;
  grants: ReadonlyArray<{ scope: Scope; operations: ReadonlyArray<Operation> }>;
  tokenBudget: number;
  expiry: number; // Unix seconds; exclusive
  revocationIds: ReadonlyArray<string>; // root through most recent block
}

export interface AssignmentVerifier {
  verify(token: string, requestedOperation: Operation, requestedScope: Scope): Promise<DecodedAssignment>;
}
// On any failure, reject with a single NOT_PERMITTED error.
```

The spike implementation is synchronous because its registry and revocation list are in memory. The proposed asynchronous interface permits a durable registry without changing consumers. The host must verify each requested resource scope before access, and enforce the signed token budget when rendering recall. The budget is a ceiling, not an accounting mechanism.

## Open questions for NMM-4

- A derived token is a bearer capability retaining the original signed subject. Define how a sub-worker's authenticated identity and delegation lineage enter audit records without allowing the holder to rewrite the original subject. Bind bearer transport to authenticated executors as appropriate.
- Specify persistent issuer registration, unique numeric key IDs and issuer names, rotation/retirement, validation of keys, revocation ID persistence, revocation consistency with writes, and handling of backups. Revocation here is demonstrated with an in-memory set; the service must read current state on each call.
- Decide whether delegated budgets may also be narrowed and how concurrent recall requests account for a cumulative budget if needed. Define group grants and break-glass separately from the exact company/team/project grants demonstrated here.
- Review the strict block vocabulary and source-printer comparison before making it a public contract. Test dependency upgrades, hostile input limits and Linux independently. T1 timing equivalence and durable authorization/transaction boundaries remain service-level acceptance work.
