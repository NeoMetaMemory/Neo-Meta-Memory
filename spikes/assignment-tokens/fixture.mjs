import { KeyPair, SignatureAlgorithm } from '@biscuit-auth/biscuit-wasm';
import { AssignmentVerifier, mint, operations } from './assignment.mjs';

export function fixture() {
  const now = Math.floor(Date.now() / 1000);
  const key = new KeyPair(SignatureAlgorithm.Ed25519);
  const publicKey = key.getPublicKey();
  const publicBytes = new Uint8Array(32);
  publicKey.toBytes(publicBytes);
  const privateKey = key.getPrivateKey();
  const scope = { company: 'company-a', team: 'team-a', project: 'project-a' };
  const otherProject = { ...scope, project: 'project-b' };
  const assignment = {
    issuer: 'issuer-a', subject: 'worker-a', company: scope.company, team: scope.team,
    role: 'supervisor', tokenBudget: 4096, expiry: now + 3600,
    grants: [{ scope, operations: [...operations] }, { scope: otherProject, operations: ['read', 'capture'] }],
  };
  const issuers = new Map([[1, { id: assignment.issuer, publicKey: publicBytes, companies: new Set([scope.company]), active: true }]]);
  const revoked = new Set();
  const verifier = new AssignmentVerifier(issuers, revoked, () => now);
  const issue = (overrides = {}) => mint(1, privateKey, { ...assignment, ...overrides });
  const root = issue();
  const restriction = { scope, operations: ['read'], expiry: now + 600 };
  return { key, publicKey, privateKey, scope, otherProject, assignment, issuers, revoked, verifier, issue, root, restriction, now };
}
