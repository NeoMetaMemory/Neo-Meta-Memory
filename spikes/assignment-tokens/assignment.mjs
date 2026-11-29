import { Biscuit, BlockBuilder, PublicKey, SignatureAlgorithm, authorizer } from '@biscuit-auth/biscuit-wasm';

export const operations = ['read', 'capture', 'record_work', 'correct', 'decide', 'review', 'redact', 'use_credential', 'admin'];
const limits = { max_facts: 1000, max_iterations: 100, max_time_micro: 100000 };
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^a-zA-Z0-9_-]/.test(value);
const validExpiry = value => Number.isSafeInteger(value) && value > 0;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const scopeTerms = scope => [scope.company, scope.team ?? '', scope.project ?? ''];
const sameScope = (a, b) => scopeTerms(a).every((value, index) => value === scopeTerms(b)[index]);
const terms = values => values.map(value => JSON.stringify(value)).join(', ');
const requireValid = condition => { if (!condition) throw new Error('Invalid assignment'); };
const validOperations = values => Array.isArray(values) && values.length > 0 && new Set(values).size === values.length && values.every(value => operations.includes(value));

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validateScope(scope) {
  requireValid(exactFields(scope, ['company', 'team', 'project']));
  requireValid(scope && validId(scope.company) && (scope.team === null || validId(scope.team)) &&
    (scope.project === null || (validId(scope.project) && scope.team !== null)));
}

function rootCode(assignment) {
  requireValid(exactFields(assignment, ['issuer', 'subject', 'company', 'team', 'role', 'tokenBudget', 'expiry', 'grants']));
  requireValid([assignment.issuer, assignment.subject, assignment.company, assignment.team, assignment.role].every(validId));
  requireValid(Number.isSafeInteger(assignment.tokenBudget) && assignment.tokenBudget > 0 && validExpiry(assignment.expiry));
  requireValid(Array.isArray(assignment.grants) && assignment.grants.length > 0);
  const facts = [];
  for (const grant of assignment.grants) {
    requireValid(exactFields(grant, ['scope', 'operations']));
    validateScope(grant.scope);
    requireValid(grant.scope.company === assignment.company && (grant.scope.team === null || grant.scope.team === assignment.team));
    requireValid(validOperations(grant.operations));
    for (const operation of grant.operations) facts.push(`grant(${terms([...scopeTerms(grant.scope), operation])});`);
  }
  return [`assignment_v1("${encode(assignment)}");`, ...facts, `check if time($now), $now < ${assignment.expiry};`].join('\n');
}

function restrictionCode(restriction) {
  requireValid(exactFields(restriction, ['scope', 'operations', 'expiry']));
  validateScope(restriction.scope);
  requireValid(restriction.scope.project !== null && validOperations(restriction.operations) && validExpiry(restriction.expiry));
  return [
    `restriction_v1("${encode(restriction)}");`,
    `check if request(${terms(scopeTerms(restriction.scope))}, $op), [${terms(restriction.operations)}].contains($op);`,
    `check if time($now), $now < ${restriction.expiry};`,
  ].join('\n');
}

function readBlock(token, index, name, code) {
  const source = token.getBlockSource(index);
  const match = source.match(new RegExp(`^${name}\\("([A-Za-z0-9_-]+)"\\);`));
  requireValid(match);
  const value = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
  // Accept only the documented block vocabulary, including its native checks.
  // This prevents an appended fact/rule from becoming trusted metadata or ambient input.
  const builder = new BlockBuilder();
  try {
    builder.addCode(code(value));
    requireValid(builder.toString() === source);
    return value;
  } finally { builder?.free(); }
}

export function mint(keyId, privateKey, assignment) {
  let builder = Biscuit.builder();
  try {
    builder.setRootKeyId(keyId);
    builder.addCode(rootCode(assignment));
    const ready = builder;
    builder = undefined;
    const token = ready.build(privateKey);
    try { return token.toBase64(); } finally { token.free(); }
  } finally { builder?.free(); }
}

// The holder needs only the bearer token and the public key. No issuer signing key.
export function narrow(encoded, publicKey, restriction) {
  const parent = Biscuit.fromBase64(encoded, publicKey);
  const builder = new BlockBuilder();
  try {
    builder.addCode(restrictionCode(restriction));
    const child = parent.appendBlock(builder);
    try { return child.toBase64(); } finally { child.free(); }
  } finally { builder.free(); parent.free(); }
}

export class NotPermitted extends Error {
  constructor() { super('not permitted'); this.code = 'NOT_PERMITTED'; }
}

export class AssignmentVerifier {
  constructor(issuers, revoked, clock = () => Math.floor(Date.now() / 1000)) {
    this.issuers = issuers;
    this.revoked = revoked;
    this.clock = clock;
  }

  verify(encoded, requestedOperation, requestedScope) {
    let token;
    let authBuilder;
    let auth;
    try {
      requireValid(typeof encoded === 'string' && encoded.length <= 16384 && operations.includes(requestedOperation));
      validateScope(requestedScope);
      // v0.6.0 panics if its key provider throws or returns no PublicKey.
      // Supply a registered fallback key, then explicitly deny an unknown or disabled ID
      // even if the fallback happens to verify the signature.
      const fallback = this.issuers.values().next().value;
      requireValid(fallback);
      let issuer;
      token = Biscuit.fromBase64WithProvider(encoded, keyId => {
        issuer = this.issuers.get(keyId);
        return PublicKey.fromBytes((issuer?.active ? issuer : fallback).publicKey, SignatureAlgorithm.Ed25519);
      });
      requireValid(issuer?.active && token.countBlocks() <= 16);
      const revocationIds = token.getRevocationIdentifiers();
      requireValid(!revocationIds.some(id => this.revoked.has(id)));
      const assignment = readBlock(token, 0, 'assignment_v1', rootCode);
      requireValid(issuer.id === assignment.issuer && issuer.companies.has(assignment.company));
      let { grants, expiry } = assignment;
      for (let index = 1; index < token.countBlocks(); index++) {
        const restriction = readBlock(token, index, 'restriction_v1', restrictionCode);
        requireValid(restriction.expiry <= expiry && restriction.operations.every(operation =>
          grants.some(grant => sameScope(grant.scope, restriction.scope) && grant.operations.includes(operation))));
        grants = [{ scope: restriction.scope, operations: restriction.operations }];
        expiry = restriction.expiry;
      }
      const now = this.clock();
      requireValid(Number.isSafeInteger(now) && now < expiry && grants.some(grant => sameScope(grant.scope, requestedScope) && grant.operations.includes(requestedOperation)));
      authBuilder = authorizer`
        request(${requestedScope.company}, ${requestedScope.team ?? ''}, ${requestedScope.project ?? ''}, ${requestedOperation});
        time(${now});
        allow if request($c, $t, $p, $op), grant($c, $t, $p, $op) trusting authority;
      `;
      const ready = authBuilder;
      authBuilder = undefined;
      auth = ready.buildAuthenticated(token);
      auth.authorizeWithLimits(limits);
      return { ...assignment, grants, expiry, revocationIds };
    } catch {
      throw new NotPermitted();
    } finally {
      auth?.free();
      authBuilder?.free();
      token?.free();
    }
  }
}
