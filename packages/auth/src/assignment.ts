import { randomUUID } from 'node:crypto';
import { Biscuit, BlockBuilder, authorizer } from '@biscuit-auth/biscuit-wasm';
import { assignmentSchema, idSchema, operationSchema, scopeSchema, MemoryError } from '@nmm/contracts';
import type { Assignment, Scope } from '@nmm/contracts';
import { normalizePublicKey, privateKey, publicKey } from './keys.js';
import type { IssuerRegistry, RevocationStore, ClockStore } from './stores.js';

export type Operation = Assignment['operations'][number];
export interface NarrowOptions {
  project?: string;
  operations?: readonly Operation[];
  expiresAt?: string;
  tokenBudget?: number;
}
type Grant = { scope: Scope; operation: Operation };
type Envelope = { issuerId: string; key: string; body: string };
const maxLength = 16384;
const maxBlocks = 16;
const limits = { max_facts: 1000, max_iterations: 100, max_time_micro: 100000 };
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid assignment');
}
function encode(value: unknown) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
function scopeTerms(scope: Scope): string[] {
  return [scope.companyId, scope.level === 'company' ? '' : scope.teamId, scope.level === 'project' ? scope.projectId : ''];
}
function sameScope(a: Scope, b: Scope) {
  return scopeTerms(a).every((value, index) => value === scopeTerms(b)[index]);
}
function grants(a: Assignment): Grant[] {
  const scope: Scope = { level: 'project', companyId: a.companyId, teamId: a.teamId, projectId: a.projectId };
  const result = a.operations.map(operation => ({ scope, operation }));
  const reads: Grant[] = a.operations.includes('read')
    ? (a.readScopes ?? []).map(scope => ({ scope, operation: 'read' })) : [];
  return [...result, ...reads];
}
function parsed(value: unknown): Assignment {
  const a = assignmentSchema.parse(value);
  requireValid(Number.isSafeInteger(a.tokenBudget) && Number.isSafeInteger(Date.parse(a.expiresAt)));
  requireValid(new Set(a.operations).size === a.operations.length);
  requireValid((a.readScopes ?? []).every(scope => scope.companyId === a.companyId));
  return a;
}
function terms(grant: Grant) {
  return [...scopeTerms(grant.scope), grant.operation].map(value => JSON.stringify(value)).join(', ');
}
function blockCode(a: Assignment, root: boolean): string {
  const available = grants(a);
  const lines = [
    (root ? 'assignment_v1' : 'restriction_v1') + '("' + encode(a) + '");',
    'check if time($now), $now < ' + Date.parse(a.expiresAt) + ';',
  ];
  if (root) lines.push(...available.map(grant => 'grant(' + terms(grant) + ');'));
  else lines.push(available.length
    ? 'check if ' + available.map(grant => 'request(' + terms(grant) + ')').join(' or ') + ';'
    : 'check if deny_all(true);');
  return lines.join('\n');
}
function readBlock(token: Biscuit, index: number): Assignment {
  const root = index === 0;
  const source = token.getBlockSource(index);
  const match = source.match(root ? /^assignment_v1\("([A-Za-z0-9_-]+)"\);/ : /^restriction_v1\("([A-Za-z0-9_-]+)"\);/);
  requireValid(match?.[1]);
  const a = parsed(JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')));
  const builder = new BlockBuilder();
  try {
    builder.addCode(blockCode(a, root));
    requireValid(builder.toString() === source);
    return a;
  } finally { builder.free(); }
}
function envelope(value: string): Envelope {
  requireValid(typeof value === 'string' && value.length <= maxLength);
  const parts = value.split('.');
  requireValid(parts.length === 4 && parts[0] === 'nmm1' && parts[1] && parts[2] && parts[3]);
  const [, issuerId, key, body] = parts as [string,string,string,string];
  requireValid(idSchema.parse(issuerId) === issuerId && /^[a-f0-9]{64}$/.test(key) && /^[A-Za-z0-9_-]+={0,2}$/.test(body));
  return { issuerId, key, body };
}
function serialize(e: Envelope): string {
  const value = ['nmm1', e.issuerId, e.key, e.body].join('.');
  requireValid(value.length <= maxLength);
  return value;
}
function open(e: Envelope, key: string): Biscuit {
  const pub = publicKey(key);
  try { return Biscuit.fromBase64(e.body, pub); }
  finally { pub.free(); }
}
function isSubset(child: Assignment, parent: Assignment): boolean {
  return child.id !== parent.id && child.parentAssignmentId === parent.id &&
    child.issuerId === parent.issuerId && child.subject === parent.subject &&
    child.companyId === parent.companyId && child.role === parent.role &&
    child.tokenBudget <= parent.tokenBudget && Date.parse(child.expiresAt) <= Date.parse(parent.expiresAt) &&
    child.operations.every(op => parent.operations.includes(op)) &&
    grants(child).every(grant => grants(parent).some(p => p.operation === grant.operation && sameScope(p.scope, grant.scope))) &&
    (child.readScopes ?? []).every(scope => (parent.readScopes ?? []).some(p => sameScope(p, scope)));
}
function lineage(token: Biscuit, e: Envelope): Assignment[] {
  requireValid(token.countBlocks() > 0 && token.countBlocks() <= maxBlocks);
  const root = readBlock(token, 0);
  requireValid(root.issuerId === e.issuerId && root.parentAssignmentId === undefined);
  const chain = [root];
  for (let index = 1; index < token.countBlocks(); index++) {
    const child = readBlock(token, index);
    requireValid(isSubset(child, chain[chain.length - 1]!) && !chain.some(a => a.id === child.id));
    chain.push(child);
  }
  return chain;
}

export function issueAssignment(assignment: Assignment, keys: { publicKey: string; privateKey: string }): string {
  const a = parsed(assignment);
  requireValid(a.parentAssignmentId === undefined);
  const key = normalizePublicKey(keys.publicKey);
  const secret = privateKey(keys.privateKey);
  let builder: ReturnType<typeof Biscuit.builder> | undefined = Biscuit.builder();
  try {
    builder.addCode(blockCode(a, true));
    const ready = builder;
    builder = undefined;
    const token = ready.build(secret);
    try {
      const e = { issuerId: a.issuerId, key, body: token.toBase64() };
      // Detect a mismatched local keypair before returning a token.
      const verified = open(e, key);
      verified.free();
      return serialize(e);
    } finally { token.free(); }
  } finally { builder?.free(); secret.free(); }
}

/** Offline attenuation only requires the bearer token. Embedded public key is untrusted by verify. */
export function narrow(value: string, options: NarrowOptions): string {
  const e = envelope(value);
  const token = open(e, e.key);
  try {
    const chain = lineage(token, e);
    requireValid(chain.length < maxBlocks);
    const parent = chain[chain.length - 1]!;
    const child: Assignment = {
      ...parent, id: randomUUID(), parentAssignmentId: parent.id,
      operations: [...(options.operations ?? parent.operations)],
      tokenBudget: options.tokenBudget ?? parent.tokenBudget,
      expiresAt: options.expiresAt ?? parent.expiresAt,
    };
    if (options.project !== undefined) {
      const project = idSchema.parse(options.project);
      if (project !== parent.projectId) {
        const candidates = (parent.readScopes ?? []).filter(scope => scope.level === 'project' && scope.projectId === project);
        requireValid(candidates.length === 1);
        const target = candidates[0]!;
        requireValid(target.level === 'project');
        child.teamId = target.teamId;
        child.projectId = project;
      }
      delete child.readScopes;
    }
    const normalized = parsed(child);
    requireValid(isSubset(normalized, parent));
    const builder = new BlockBuilder();
    try {
      builder.addCode(blockCode(normalized, false));
      const derived = token.appendBlock(builder);
      try { return serialize({ ...e, body: derived.toBase64() }); }
      finally { derived.free(); }
    } finally { builder.free(); }
  } finally { token.free(); }
}

/** A verified assignment together with the scope it was verified against. */
export type VerifiedAssignment = Readonly<{ assignment: Assignment; scope: Scope }>;

export type AuditReason = 'allowed' | 'invalid_request' | 'clock_rollback' | 'clock_unavailable' |
  'invalid_token' | 'issuer_unregistered' | 'issuer_revoked' | 'issuer_key_mismatch' |
  'issuer_company_denied' | 'revoked' | 'expired' | 'scope_or_operation_denied' | 'storage_unavailable';
export type VerificationAudit = Readonly<{ reason: AuditReason; allowed: boolean }>;
export interface VerifierOptions {
  clock?: () => number;
  rollbackToleranceMs?: number;
  audit?: (event: VerificationAudit) => void;
}
export class AssignmentVerifier {
  private readonly clock: () => number;
  private readonly tolerance: number;
  constructor(private readonly issuers: IssuerRegistry, private readonly revocations: RevocationStore,
    private readonly clockStore: ClockStore, private readonly options: VerifierOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.tolerance = options.rollbackToleranceMs ?? 5000;
    requireValid(Number.isSafeInteger(this.tolerance) && this.tolerance >= 0);
  }

  /** Verify the token for an operation on exactly the named scope. */
  async verify(value: string, operation: Operation, scope: Scope): Promise<Assignment> {
    return (await this.check(value, operation, scope, true)).assignment;
  }

  /**
   * Verify the token for an operation on the verified token's own project scope, which is returned.
   * No scope is taken from the caller or read from the token before its signature, issuer, revocation and
   * expiry checks have passed.
   */
  async verifyOwnScope(value: string, operation: Operation): Promise<VerifiedAssignment> {
    return this.check(value, operation, undefined, false);
  }

  private async check(value: string, operation: Operation, scope: Scope | undefined, scoped: boolean): Promise<VerifiedAssignment> {
    let reason: AuditReason = 'clock_unavailable';
    let token: Biscuit | undefined;
    try {
      const now = this.clockStore.observe(this.clock(), this.tolerance);
      reason = 'clock_rollback';
      requireValid(now !== undefined);
      reason = 'invalid_request';
      // A scoped request whose scope does not parse is an invalid request, never an own-scope request.
      requireValid(!scoped || scope !== undefined);
      const requestedScope = scope === undefined ? undefined : scopeSchema.parse(scope);
      const requestedOperation = operationSchema.parse(operation);
      reason = 'invalid_token';
      const e = envelope(value);
      reason = 'storage_unavailable';
      const issuer = this.issuers.get(e.issuerId);
      reason = 'issuer_unregistered';
      requireValid(issuer);
      reason = 'issuer_revoked';
      requireValid(issuer.status === 'active');
      reason = 'issuer_key_mismatch';
      requireValid(issuer.id === e.issuerId && issuer.publicKey === e.key);
      reason = 'invalid_token';
      // Verify directly with the registered key; the panic-prone WASM key callback is never used.
      token = open(e, issuer.publicKey);
      const chain = lineage(token, e);
      const a = chain[chain.length - 1]!;
      reason = 'issuer_company_denied';
      requireValid(issuer.companyIds.includes(a.companyId));
      reason = 'storage_unavailable';
      const ids: string[] = [...chain.map(a => a.id), ...token.getRevocationIdentifiers()];
      const revoked = this.revocations.hasAny(ids);
      reason = 'revoked';
      requireValid(!revoked);
      reason = 'expired';
      requireValid(now < Date.parse(a.expiresAt));
      reason = 'scope_or_operation_denied';
      // Without a requested scope, use the project scope of the token that has just been verified.
      const target: Scope = requestedScope ?? { level: 'project', companyId: a.companyId, teamId: a.teamId, projectId: a.projectId };
      requireValid(grants(a).some(g => g.operation === requestedOperation && sameScope(g.scope, target)));
      const [company, team, project] = scopeTerms(target);
      const authBuilder = authorizer`
        request(${company}, ${team}, ${project}, ${requestedOperation});
        time(${now});
        allow if request($c, $t, $p, $op), grant($c, $t, $p, $op) trusting authority;
      `;
      const auth = authBuilder.buildAuthenticated(token);
      try { auth.authorizeWithLimits(limits); }
      finally { auth.free(); }
      reason = 'allowed';
      return { assignment: a, scope: target };
    } catch {
      throw new MemoryError('NOT_FOUND');
    } finally {
      token?.free();
      // Internal sink receives a fixed enum only. Audit failure cannot change a denial into an allow.
      try { this.options.audit?.({ reason, allowed: reason === 'allowed' }); } catch { /* sink isolation */ }
    }
  }
}
