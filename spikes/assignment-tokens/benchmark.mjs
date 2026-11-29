import { performance } from 'node:perf_hooks';
import { cpus } from 'node:os';
import { narrow, AssignmentVerifier } from './assignment.mjs';
import { fixture } from './fixture.mjs';

const f = fixture();
const verifier = new AssignmentVerifier(f.issuers, f.revoked);
const child = narrow(f.root, f.publicKey, f.restriction);
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0].model }));
for (const [label, token] of [['root', f.root], ['narrowed', child]]) {
  for (let i = 0; i < 100; i++) verifier.verify(token, 'read', f.scope);
  const samples = [];
  for (let i = 0; i < 1000; i++) {
    const start = performance.now();
    verifier.verify(token, 'read', f.scope);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ label, runs: samples.length, p50Ms: samples[499], p95Ms: samples[949], binaryBytes: Buffer.from(token, 'base64url').length, base64Bytes: Buffer.byteLength(token) }));
}
