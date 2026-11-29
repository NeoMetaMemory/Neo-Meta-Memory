import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { assignmentSchema, idSchema, operationSchema, scopeSchema } from '@nmm/contracts';
// Biscuit 0.6.0 emits a startup log on stdout. Keep CLI stdout machine-readable.
const originalLog = console.log;
let auth: typeof import('@nmm/auth');
try {
  console.log = (...args: unknown[]) => {
    if (args.length === 1 && args[0] === 'biscuit-wasm loading') return;
    originalLog(...args);
  };
  auth = await import('@nmm/auth');
} finally { console.log = originalLog; }
const { AssignmentVerifier, generateIssuerKey, issueAssignment, JsonClockStore, JsonIssuerRegistry, JsonRevocationStore, narrow } = auth;
import type { NarrowOptions } from '@nmm/auth';

type OwnerKey = ReturnType<typeof generateIssuerKey> & { id: string };
function required(value: string | undefined): string {
  if (!value) throw new Error('Missing required argument');
  return value;
}
function nonnegative(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid integer');
  return Number(value);
}
function expiry(value: string): string {
  const match = /^(\d+)(s|m|h|d)?$/.exec(value);
  if (!match?.[1]) throw new Error('Invalid TTL');
  const units: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const duration = nonnegative(match[1]) * units[match[2] ?? 's']!;
  if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error('Invalid TTL');
  return new Date(Date.now() + duration).toISOString();
}
// Absolute System32 paths: shells such as Git Bash put GNU whoami ahead of the Windows tool on PATH.
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
function protectDirectory(directory: string) {
  if (process.platform !== 'win32') return;
  const user = execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = user.match(/S-1-[0-9-]+/)?.[0];
  if (!sid) throw new Error('Cannot determine owner SID');
  // New directory only: grant the current user first, then remove inherited access.
  execFileSync(join(system32, 'icacls.exe'), [directory, '/grant:r', '*' + sid + ':(OI)(CI)F', '/inheritance:r'], { stdio: 'pipe', windowsHide: true });
}
function owner(directory: string): OwnerKey {
  const value = JSON.parse(readFileSync(join(directory, 'owner', 'issuer.json'), 'utf8')) as OwnerKey;
  idSchema.parse(value.id);
  return value;
}
function bearer(value: string | undefined): string {
  return value ?? readFileSync(0, 'utf8').trim();
}
const string = { type: 'string' } as const;
const globalOptions = { 'data-dir': string };
async function main() {
  const [group, command, ...args] = process.argv.slice(2);
  const action = group + ' ' + command;
  const options: Record<string, typeof string> = {
    'issuer init': {},
    'issuer register': { id: string, 'public-key': string, company: string },
    'issuer revoke': { id: string },
    'assignment issue': { company: string, team: string, project: string, role: string, ops: string, budget: string, ttl: string, subject: string },
    'assignment narrow': { token: string, project: string, ops: string, budget: string, 'expires-at': string, ttl: string },
    'assignment verify': { token: string, op: string, company: string, team: string, project: string },
    'assignment revoke': { id: string },
  }[action] as Record<string, typeof string>;
  if (!options) throw new Error('Unknown command');
  const config: Record<string, typeof string> = { ...globalOptions, ...options };
  const { values } = parseArgs({ args, options: config, strict: true, allowPositionals: false });
  const directory = resolve(values['data-dir'] ?? process.env.NMM_DATA_DIR ?? join(homedir(), '.nmm'));
  if (action === 'issuer init') {
    const created = mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (created !== undefined) protectDirectory(directory);
    const keyDir = join(directory, 'owner');
    mkdirSync(keyDir, { mode: 0o700 });
    protectDirectory(keyDir);
    const keys = { id: randomUUID(), ...generateIssuerKey() };
    writeFileSync(join(keyDir, 'issuer.json'), JSON.stringify(keys) + '\n', { mode: 0o600, flag: 'wx' });
    console.log(keys.publicKey);
    return;
  }
  if (action === 'assignment narrow') {
    const restrictions: NarrowOptions = {};
    if (values.project !== undefined) restrictions.project = values.project;
    if (values.ops !== undefined) restrictions.operations = values.ops.split(',').map(op => operationSchema.parse(op));
    if (values.budget !== undefined) restrictions.tokenBudget = nonnegative(values.budget);
    if (values['expires-at'] !== undefined && values.ttl !== undefined) throw new Error('Choose expiry or TTL');
    if (values['expires-at'] !== undefined) restrictions.expiresAt = values['expires-at'];
    if (values.ttl !== undefined) restrictions.expiresAt = expiry(values.ttl);
    console.log(narrow(bearer(values.token), restrictions));
    return;
  }
  const registry = new JsonIssuerRegistry(directory);
  if (action === 'issuer register') {
    const local = values['public-key'] === undefined ? owner(directory) : undefined;
    const id = values.id ?? local?.id ?? randomUUID();
    if (local && idSchema.parse(id) !== local.id) throw new Error('Local issuer ID mismatch');
    registry.register({ id, publicKey: values['public-key'] ?? local!.publicKey,
      companyIds: required(values.company).split(',').map(id => idSchema.parse(id)), status: 'active' });
    console.log(idSchema.parse(id));
  } else if (action === 'issuer revoke') {
    registry.revoke(required(values.id));
    console.log('Revoked');
  } else if (action === 'assignment issue') {
    const keys = owner(directory);
    const a = assignmentSchema.parse({
      id: randomUUID(), issuerId: keys.id, subject: values.subject ?? 'local-owner',
      companyId: required(values.company), teamId: required(values.team), projectId: required(values.project),
      role: required(values.role), operations: required(values.ops).split(','), tokenBudget: nonnegative(required(values.budget)),
      expiresAt: expiry(required(values.ttl)),
    });
    const registered = registry.get(keys.id);
    if (registered?.status !== 'active' || registered.publicKey !== keys.publicKey || !registered.companyIds.includes(a.companyId)) {
      throw new Error('Issuer not permitted');
    }
    console.log(issueAssignment(a, keys));
  } else if (action === 'assignment revoke') {
    new JsonRevocationStore(directory).revoke(required(values.id));
    console.log('Revoked');
  } else if (action === 'assignment verify') {
    const scope = scopeSchema.parse(values.project !== undefined
      ? { level: 'project', companyId: required(values.company), teamId: required(values.team), projectId: values.project }
      : values.team !== undefined ? { level: 'team', companyId: required(values.company), teamId: values.team }
        : { level: 'company', companyId: required(values.company) });
    const verifier = new AssignmentVerifier(registry, new JsonRevocationStore(directory), new JsonClockStore(directory));
    const result = await verifier.verify(bearer(values.token), operationSchema.parse(required(values.op)), scope);
    console.log(JSON.stringify(result));
  }
}
main().catch(() => {
  // Never echo raw input, bearer tokens, private keys, or internal denial reasons.
  console.error('Not found or invalid command. See apps/cli/README.md.');
  process.exitCode = 1;
});
