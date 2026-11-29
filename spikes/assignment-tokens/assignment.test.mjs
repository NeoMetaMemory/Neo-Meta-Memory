import assert from 'node:assert/strict';
import test from 'node:test';
import { Biscuit, KeyPair, SignatureAlgorithm, block, authorizer } from '@biscuit-auth/biscuit-wasm';
import { AssignmentVerifier, mint, narrow, operations, NotPermitted } from './assignment.mjs';
import { fixture } from './fixture.mjs';

function denied(fn) {
  assert.throws(fn, { name: 'Error', code: 'NOT_PERMITTED', message: 'not permitted' });
}

test('issuer signs all assignment fields and each explicit operation', () => {
  const f = fixture();
  for (const op of operations) {
    const { revocationIds, ...assignment } = f.verifier.verify(f.root, op, f.scope);
    assert.deepEqual(assignment, f.assignment);
    assert.equal(revocationIds.length, 1);
  }
  assert.equal(f.verifier.verify(f.root, 'capture', f.otherProject).issuer, 'issuer-a');
  denied(() => f.verifier.verify(f.root, 'admin', f.otherProject));
});

test('offline holder narrows scope, operations and expiry without a signing key', () => {
  const f = fixture();
  const child = narrow(f.root, f.publicKey, f.restriction);
  const decoded = f.verifier.verify(child, 'read', f.scope);
  assert.deepEqual(decoded.grants, [{ scope: f.scope, operations: ['read'] }]);
  assert.equal(decoded.expiry, f.restriction.expiry);
  assert.equal(decoded.tokenBudget, f.assignment.tokenBudget);
  assert.equal(decoded.revocationIds.length, 2);
  denied(() => f.verifier.verify(child, 'read', f.otherProject));
  denied(() => f.verifier.verify(child, 'capture', f.scope));
  denied(() => f.verifier.verify(child, 'read', { ...f.scope, company: 'company-b' }));
  denied(() => f.verifier.verify(child, 'read', { ...f.scope, team: 'team-b' }));
  denied(() => f.verifier.verify(child, 'read', { ...f.scope, project: null }));
  denied(() => f.verifier.verify(child, 'read', { ...f.scope, team: null, project: null }));
});

test('root and narrower expiry are checked on every call, including equality', () => {
  const f = fixture();
  denied(() => f.verifier.verify(f.issue({ expiry: f.now }), 'read', f.scope));
  denied(() => f.verifier.verify(f.issue({ expiry: f.now - 1 }), 'read', f.scope));
  const child = narrow(f.root, f.publicKey, f.restriction);
  let now = f.now;
  const verifier = new AssignmentVerifier(f.issuers, f.revoked, () => now);
  verifier.verify(child, 'read', f.scope);
  now = f.restriction.expiry;
  denied(() => verifier.verify(child, 'read', f.scope));
  verifier.verify(f.root, 'read', f.scope);
  now = f.assignment.expiry;
  denied(() => verifier.verify(f.root, 'read', f.scope));
});

test('revocation is immediate, applies to descendants, and a child revocation preserves its parent', () => {
  const f = fixture();
  const child = narrow(f.root, f.publicKey, f.restriction);
  const grandchild = narrow(child, f.publicKey, { ...f.restriction, expiry: f.now + 100 });
  const rootIds = f.verifier.verify(f.root, 'read', f.scope).revocationIds;
  const childIds = f.verifier.verify(child, 'read', f.scope).revocationIds;
  assert.equal(childIds[0], rootIds[0]);
  f.verifier.verify(grandchild, 'read', f.scope);
  f.revoked.add(childIds[1]);
  denied(() => f.verifier.verify(child, 'read', f.scope));
  denied(() => f.verifier.verify(grandchild, 'read', f.scope));
  f.verifier.verify(f.root, 'read', f.scope);
  const sibling = narrow(f.root, f.publicKey, { ...f.restriction, expiry: f.now + 200 });
  f.verifier.verify(sibling, 'read', f.scope);
  f.revoked.add(rootIds[0]);
  denied(() => f.verifier.verify(f.root, 'read', f.scope));
  denied(() => f.verifier.verify(sibling, 'read', f.scope));
});

test('unregistered, disabled, mismatched issuer and unauthorized company fail closed', () => {
  const f = fixture();
  denied(() => f.verifier.verify(mint(99, f.privateKey, f.assignment), 'read', f.scope));
  denied(() => f.verifier.verify(f.issue({ issuer: 'issuer-b' }), 'read', f.scope));
  const foreign = { ...f.scope, company: 'company-b' };
  const token = f.issue({ company: foreign.company, grants: [{ scope: foreign, operations: ['read'] }] });
  denied(() => f.verifier.verify(token, 'read', foreign));
  f.verifier.verify(f.root, 'read', f.scope);
  f.issuers.get(1).active = false;
  denied(() => f.verifier.verify(f.root, 'read', f.scope));
  f.issuers.get(1).active = true;
  f.verifier.verify(f.root, 'read', f.scope);
  f.issuers.clear();
  denied(() => f.verifier.verify(f.root, 'read', f.scope));
});

test('wrong signing key, malformed token and modified signature are denied', () => {
  const f = fixture();
  const stranger = new KeyPair(SignatureAlgorithm.Ed25519);
  const wrongKey = stranger.getPrivateKey();
  denied(() => f.verifier.verify(mint(1, wrongKey, f.assignment), 'read', f.scope));
  wrongKey.free();
  stranger.free();
  denied(() => f.verifier.verify('invalid', 'read', f.scope));
  const bytes = Buffer.from(f.root, 'base64url');
  bytes[Math.floor(bytes.length / 2)] ^= 1;
  denied(() => f.verifier.verify(bytes.toString('base64url'), 'read', f.scope));
});

test('append-only child cannot widen project, operations, or expiry even within a parent grant', () => {
  const f = fixture();
  const child = narrow(f.root, f.publicKey, f.restriction);
  const attempts = [
    { ...f.restriction, scope: f.otherProject },
    { ...f.restriction, operations: ['read', 'capture'] },
    { ...f.restriction, expiry: f.restriction.expiry + 1 },
  ];
  for (const restriction of attempts) {
    const widened = narrow(child, f.publicKey, restriction);
    denied(() => f.verifier.verify(widened, 'read', f.scope));
    denied(() => f.verifier.verify(widened, 'read', restriction.scope));
  }
  const grandchild = narrow(child, f.publicKey, { ...f.restriction, expiry: f.now + 30 });
  assert.equal(f.verifier.verify(grandchild, 'read', f.scope).expiry, f.now + 30);
});

test('read-only issuer grant cannot write or manufacture a write grant', () => {
  const f = fixture();
  const readOnly = f.issue({ grants: [{ scope: f.scope, operations: ['read'] }] });
  f.verifier.verify(readOnly, 'read', f.scope);
  for (const op of operations.filter(op => op !== 'read')) {
    denied(() => f.verifier.verify(readOnly, op, f.scope));
  }
  const widened = narrow(readOnly, f.publicKey, { ...f.restriction, operations: ['capture'] });
  denied(() => f.verifier.verify(widened, 'capture', f.scope));
  const token = Biscuit.fromBase64(readOnly, f.publicKey);
  const forgedBlock = block`grant("company-a", "team-a", "project-a", "capture");`;
  const forged = token.appendBlock(forgedBlock);
  denied(() => f.verifier.verify(forged.toBase64(), 'capture', f.scope));
  denied(() => f.verifier.verify(forged.toBase64(), 'read', f.scope));
  forged.free(); forgedBlock.free(); token.free();
});

test('company and team reads require explicit grants; project grant alone is insufficient', () => {
  const f = fixture();
  const companyScope = { company: f.scope.company, team: null, project: null };
  const teamScope = { ...f.scope, project: null };
  denied(() => f.verifier.verify(f.root, 'read', companyScope));
  denied(() => f.verifier.verify(f.root, 'read', teamScope));
  const token = f.issue({ grants: [...f.assignment.grants, { scope: companyScope, operations: ['read'] }, { scope: teamScope, operations: ['read'] }] });
  f.verifier.verify(token, 'read', companyScope);
  f.verifier.verify(token, 'read', teamScope);
  denied(() => f.verifier.verify(token, 'capture', companyScope));
  denied(() => f.verifier.verify(token, 'capture', teamScope));
});



test('Biscuit itself enforces the signed authority and appended checks', () => {
  const f = fixture();
  const child = Biscuit.fromBase64(narrow(f.root, f.publicKey, f.restriction), f.publicKey);
  const authorize = (scope, operation, now) => {
    const a = authorizer`
      request(${scope.company}, ${scope.team}, ${scope.project}, ${operation});
      time(${now});
      allow if request($c, $t, $p, $op), grant($c, $t, $p, $op) trusting authority;
    `.buildAuthenticated(child);
    try { return a.authorizeWithLimits({ max_facts: 1000, max_iterations: 100, max_time_micro: 100000 }); }
    finally { a.free(); }
  };
  try {
    assert.equal(authorize(f.scope, 'read', f.now), 0);
    assert.throws(() => authorize(f.otherProject, 'read', f.now), error => !!error.FailedLogic);
    assert.throws(() => authorize(f.scope, 'capture', f.now), error => !!error.FailedLogic);
    assert.throws(() => authorize(f.scope, 'read', f.restriction.expiry), error => !!error.FailedLogic);
  } finally { child.free(); }
});
