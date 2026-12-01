import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MemoryError } from '@nmm/contracts';
import type {
  ActiveClaim, Claim, Event, Manifest, OperationContext, ProviderBindings, ProviderRole,
  RetrievalMatch, RetrievalQuery, Scope, SourceRevision, StorageProvider,
} from '@nmm/contracts';
import { evaluateCondition, reduceReviewLifecycle } from '@nmm/decision-review';
import { LibsqlStorage } from '@nmm/storage-libsql';
import { sha256 } from '../../storage-libsql/dist/database.js';
import { ProviderRegistry as HostRegistry } from '../src/index.js';

const scope: Scope = { level: 'project', companyId: randomUUID(), teamId: randomUUID(), projectId: randomUUID() };
const foreignScope: Scope = { ...scope, projectId: randomUUID() };
const context: OperationContext = {
  scope,
  assignment: {
    id: randomUUID(), issuerId: randomUUID(), subject: 'worker', companyId: scope.companyId,
    teamId: scope.teamId, projectId: scope.projectId, role: 'worker', operations: ['read'],
    tokenBudget: 100, expiresAt: '2027-01-01T00:00:00Z',
  },
};
const query = { task: 'campaign', tokenBudget: 100 };

class ProviderRegistry extends HostRegistry {
  constructor(reportDisableError?: (error: unknown, scope: Scope, id: string) => void) {
    super(Object.fromEntries(['storage', 'future', 'optional-storage', 'one', 'two', 'keyword', 'semantic',
      'failed', 'offline', 'credentials', 'policy', 'policy2', 'dependency', 'dependent', 'other'].map(id => [id, {
        packageName: '@nmm/' + id,
        approvedCapabilities: id === 'keyword' ? { retrieval: ['keyword'] }
          : id === 'semantic' ? { retrieval: ['semantic'] } : {},
      }])), undefined, reportDisableError);
  }
  override register(scope: Scope, input: Manifest, providers: ProviderBindings, packageName = '@nmm/' + input.id) {
    return super.register(scope, input, providers, packageName);
  }
}

function manifest(id: string, role: ProviderRole, required = true): Manifest {
  return {
    id, version: '0.1.0', hostApi: '^0.2.0', roles: [role], required: { [role]: required },
    dependencies: {}, capabilities: [], providedCapabilities: id === 'keyword' ? { retrieval: ['keyword'] } : {}, eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
  };
}
function sourceRevision(): SourceRevision {
  return {
    id: randomUUID(), scope, revision: 1, recordedAt: '2026-11-29T00:00:00Z',
    hash: 'hash', author: { kind: 'agent', subject: 'worker', assignmentId: context.assignment.id },
    sourceKind: 'report', payload: { inquiries: 12 },
  };
}
function storage(isAvailable = true): StorageProvider {
  return {
    isAvailable: () => isAvailable,
    capture: vi.fn(), findCaptureReceipt: vi.fn(), cite: vi.fn(async () => sourceRevision()), readClaimLineage: vi.fn(async () => []), correct: vi.fn(), recordWork: vi.fn(),
    recordDecision: vi.fn(), listReviews: vi.fn(), updateReview: vi.fn(), readDecisionForReview: vi.fn(), resolveReview: vi.fn(), confirmClaim: vi.fn(),
    queryClaims: vi.fn(async () => []), listSources: vi.fn(async () => []),
    readRevisionSequence: vi.fn(async () => 1), listDecisions: vi.fn(async () => []), listWorkLog: vi.fn(async () => []),
    readHandoffReviews: vi.fn(async () => []), createReview: vi.fn(), readReplayHistory: vi.fn(async () => []),
  };
}
function match(reason: string): RetrievalMatch {
  return { evidenceRef: { id: randomUUID(), revision: 1, locator: 'count' }, score: 1, reason };
}
function registerKeyword(registry: ProviderRegistry, matches = [match('keyword')]) {
  const retrieve = vi.fn(async () => matches);
  registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { retrieve } });
  return retrieve;
}

describe('provider registry', () => {
  it('accepts a compatible manifest and rejects incompatible versions', () => {
    const registry = new ProviderRegistry();
    expect(registry.register(scope, manifest('storage', 'storage'), { storage: storage() }).id).toBe('storage');
    expect(() => registry.register(scope, { ...manifest('future', 'retrieval'), hostApi: '^2.0.0' }, { retrieval: { retrieve: vi.fn() } }))
      .toThrow(/requires host API \^2\.0\.0; current host API is 0\.2\.0/);
  });

  it('rejects the previous breaking provider contract version', () => {
    const registry = new ProviderRegistry();
    expect(() => registry.register(scope, { ...manifest('storage', 'storage'), hostApi: '^0.1.0' }, { storage: storage() }))
      .toThrow(/requires host API \^0\.1\.0; current host API is 0\.2\.0/);
  });

  it('rejects malformed manifests and undeclared or missing role implementations', () => {
    const registry = new ProviderRegistry();
    const valid = manifest('storage', 'storage');
    expect(() => registry.register(scope, { ...valid, required: {} }, { storage: storage() })).toThrow(/Required flag missing/);
    expect(() => registry.register(scope, { ...valid, hostApi: 'nonsense' }, { storage: storage() })).toThrow(/Invalid version or host API range/);
    expect(() => registry.register(scope, valid, {})).toThrow(/Missing implementation/);
    expect(() => registry.register(scope, valid, { storage: {} as StorageProvider })).toThrow(/Missing method "capture"/);
    expect(() => registry.register(scope, valid, { storage: storage(), retrieval: { retrieve: vi.fn() } })).toThrow(/Undeclared provider role/);
  });

  it('rejects non-first-party providers', () => {
    const registry = new ProviderRegistry();
    expect(() => registry.register(scope, { ...manifest('external', 'retrieval'), firstParty: false }, { retrieval: { retrieve: vi.fn() } }))
      .toThrow(/must be first-party until M4/);
  });

  it('binds exactly one authoritative storage provider per scope', async () => {
    const registry = new ProviderRegistry();
    const first = storage();
    const second = storage();
    registry.register(scope, manifest('one', 'storage'), { storage: first });
    expect(() => registry.register(scope, manifest('two', 'storage'), { storage: second })).toThrow(/already has an authoritative storage/);
    registry.register(foreignScope, manifest('two', 'storage'), { storage: second });
    expect(await registry.runRequired(scope, 'storage', async provider => { await provider.cite(context, match('one').evidenceRef); return provider; })).not.toBe(first);
    expect(first.cite).toHaveBeenCalledOnce();
    await registry.runRequired(foreignScope, 'storage', async provider => provider.cite({ ...context, scope: foreignScope }, match('two').evidenceRef));
    expect(second.cite).toHaveBeenCalledOnce();
    registry.disable(scope, 'one');
    await expect(registry.runRequired(scope, 'storage', async provider => provider)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('prevents operations from running when required providers are missing or unavailable', async () => {
    const registry = new ProviderRegistry();
    const execute = vi.fn(async () => 'ok');
    await expect(registry.runOperation(scope, 'cite', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.register(scope, manifest('storage', 'storage'), { storage: storage(false) });
    await expect(registry.runOperation(scope, 'cite', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();
    registry.disable(scope, 'storage');
    registry.register(scope, manifest('storage', 'storage'), { storage: storage() });
    await expect(registry.runOperation(scope, 'capture', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();
    expect(await registry.runOperation(scope, 'cite', execute)).toBe('ok');
  });

  it('reports required provider execution failures without swallowing domain errors', async () => {
    const registry = new ProviderRegistry();
    registry.register(scope, manifest('storage', 'storage'), { storage: storage() });
    await expect(registry.runRequired(scope, 'storage', async () => { throw new Error('offline'); })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(registry.runRequired(scope, 'storage', async () => { throw new MemoryError('CONFLICT'); })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('merges several retrievers and drops only a failing optional retriever', async () => {
    const registry = new ProviderRegistry();
    const keyword = match('keyword');
    const semantic = match('semantic');
    const keywordRetrieve = registerKeyword(registry, [keyword]);
    const healthy = vi.fn(async () => [semantic]);
    const failed = vi.fn(async () => { throw new Error('offline'); });
    registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: { retrieve: healthy } });
    registry.register(scope, manifest('failed', 'retrieval', false), { retrieval: { retrieve: failed } });
    expect(await registry.retrieve(context, query)).toEqual([keyword, semantic]);
    expect(await registry.retrieve(context, query)).toEqual([keyword, semantic]);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(keywordRetrieve).toHaveBeenCalledTimes(2);
    registry.disable(scope, 'semantic');
    expect(await registry.retrieve(context, query)).toEqual([keyword]);
  });

  it('drops an unavailable optional retriever and keeps the baseline', async () => {
    const registry = new ProviderRegistry();
    const baseline = match('keyword');
    registerKeyword(registry, [baseline]);
    const isAvailable = vi.fn(() => false);
    const retrieve = vi.fn();
    registry.register(scope, manifest('offline', 'retrieval', false), { retrieval: { isAvailable, retrieve } });
    expect(await registry.retrieve(context, query)).toEqual([baseline]);
    expect(await registry.retrieve(context, query)).toEqual([baseline]);
    expect(isAvailable).toHaveBeenCalledTimes(1);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('requires baseline retrieval and stops on a required retrieval failure', async () => {
    const registry = new ProviderRegistry();
    registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: { retrieve: vi.fn(async () => []) } });
    await expect(registry.retrieve(context, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { retrieve: vi.fn(async () => { throw new Error('offline'); }) } });
    await expect(registry.retrieve(context, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('preflights conditionally required credentials for recall', async () => {
    const registry = new ProviderRegistry();
    registry.register(scope, manifest('storage', 'storage'), { storage: storage() });
    registerKeyword(registry);
    registry.configureScope(scope, { credentialsExist: true });
    registry.register(scope, manifest('credentials', 'credentials'), {
      credentials: { isAvailable: () => false, listRecords: vi.fn() },
    });
    const execute = vi.fn(async () => 'ok');
    await expect(registry.runOperation(scope, 'recall', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('review regressions', () => {
  it('requires host trust for both provider ID and loader package', () => {
    const registry = new HostRegistry({ trusted: '@nmm/trusted' });
    const binding = { retrieval: { retrieve: vi.fn() } };
    expect(() => registry.register(scope, manifest('impostor', 'retrieval'), binding, '@nmm/trusted')).toThrow(/first-party/);
    expect(() => registry.register(scope, manifest('trusted', 'retrieval'), binding, '@nmm/impostor')).toThrow(/first-party/);
    expect(registry.register(scope, manifest('trusted', 'retrieval'), binding, '@nmm/trusted').id).toBe('trusted');
  });

  it('normalizes UUID scope keys before registering, resolving and disabling', async () => {
    const registry = new ProviderRegistry();
    const upper = { ...scope, companyId: scope.companyId.toUpperCase(), teamId: scope.teamId.toUpperCase(), projectId: scope.projectId.toUpperCase() };
    const binding = storage();
    registry.register(upper, manifest('one', 'storage'), { storage: binding });
    expect(() => registry.register(scope, manifest('two', 'storage'), { storage: storage() })).toThrow(/authoritative storage/);
    await registry.runRequired(scope, 'storage', async provider => provider.cite(context, match('binding').evidenceRef));
    expect(binding.cite).toHaveBeenCalledOnce();
    registry.disable(upper, 'one');
    await expect(registry.runRequired(scope, 'storage', async provider => provider)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(() => registry.disable({ ...scope, companyId: 'invalid' }, 'one')).toThrow();
  });

  it('enforces dependency presence, version and enabled state and falls back after disable', async () => {
    const registry = new ProviderRegistry();
    const baseline = match('keyword');
    registerKeyword(registry, [baseline]);
    const dependency = manifest('dependency', 'notification', false);
    const dependent = { ...manifest('dependent', 'retrieval', false), dependencies: { dependency: '^0.1.0' } };
    const retrieval = { retrieve: vi.fn(async () => [match('dependent')]) };
    expect(() => registry.register(scope, dependent, { retrieval })).toThrow(/Dependency/);
    registry.register(foreignScope, dependency, { notification: { notifyReview: vi.fn() } });
    expect(() => registry.register(scope, dependent, { retrieval })).toThrow(/Dependency/);
    registry.register(scope, { ...dependency, version: '2.0.0' }, { notification: { notifyReview: vi.fn() } });
    expect(() => registry.register(scope, dependent, { retrieval })).toThrow(/Dependency/);
    registry.disable(scope, 'dependency');
    registry.register(scope, dependency, { notification: { notifyReview: vi.fn() } });
    registry.register(scope, dependent, { retrieval });
    expect(await registry.retrieve(context, query)).toHaveLength(2);
    registry.disable(scope, 'dependency');
    expect(await registry.retrieve(context, query)).toEqual([baseline]);
    await expect(registry.runRequired(scope, 'retrieval', async provider => provider, 'dependent')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(() => registry.register(scope, dependent, { retrieval })).toThrow(/Dependency/);
  });

  it('enforces host capabilities and conditional roles independently of provider required flags', async () => {
    const registry = new ProviderRegistry();
    const execute = vi.fn(async () => 'ok');
    registry.register(scope, manifest('storage', 'storage', false), { storage: storage() });
    registry.register(scope, manifest('semantic', 'retrieval', true), { retrieval: { retrieve: vi.fn(async () => []) } });
    await expect(registry.runOperation(scope, 'recall', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.register(scope, manifest('keyword', 'retrieval', false), { retrieval: { retrieve: vi.fn(async () => []) } });
    expect(await registry.runOperation(scope, 'recall', execute)).toBe('ok');
    registry.configureScope(scope, { credentialsExist: true });
    await expect(registry.runOperation(scope, 'recall', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.configureScope(scope, { sharingEnabled: true });
    await expect(registry.runOperation(scope, 'cite', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.register(scope, manifest('policy', 'sharingPolicy', false), { sharingPolicy: { authorizeExport: vi.fn(), authorizeGroupRead: vi.fn() } });
    expect(await registry.runOperation(scope, 'cite', execute)).toBe('ok');
    registry.configureScope(scope, { requiredCapabilities: { retrieval: ['semantic'] } });
    await expect(registry.runOperation(scope, 'recall', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    registry.disable(scope, 'semantic');
    registry.register(scope, { ...manifest('semantic', 'retrieval', false), providedCapabilities: { retrieval: ['semantic'] } }, { retrieval: { retrieve: vi.fn(async () => []) } });
    expect(await registry.runOperation(scope, 'recall', execute)).toBe('ok');
  });

  it('allows only one sharing policy per normalized scope', () => {
    const registry = new ProviderRegistry();
    const sharingPolicy = { authorizeExport: vi.fn(), authorizeGroupRead: vi.fn() };
    registry.register(scope, manifest('policy', 'sharingPolicy'), { sharingPolicy });
    expect(() => registry.register(scope, manifest('policy2', 'sharingPolicy'), { sharingPolicy })).toThrow(/sharing policy/);
    expect(registry.register(foreignScope, manifest('policy2', 'sharingPolicy'), { sharingPolicy }).id).toBe('policy2');
  });

  it.each([' ', '|| ^0.1.0', '^0.1.0 ||', '^0.1.0 || || ^2.0.0'])('rejects blank semver range alternatives (%s)', range => {
    const registry = new ProviderRegistry();
    const retrieval = { retrieve: vi.fn() };
    expect(() => registry.register(scope, { ...manifest('keyword', 'retrieval'), hostApi: range }, { retrieval })).toThrow(/Invalid version or host API range/);
    expect(() => registry.register(scope, { ...manifest('keyword', 'retrieval'), dependencies: { dependency: range } }, { retrieval })).toThrow(/Invalid dependency range/);
  });
});

describe('independent review regressions', () => {
  it('isolates frozen binding contexts and invalidates only the owning company', async () => {
    const registry = new ProviderRegistry();
    const otherCompany = { ...scope, companyId: randomUUID() };
    const dependency = manifest('failed', 'retrieval', false);
    const dependent = { ...manifest('dependent', 'notification', false), dependencies: { failed: '^0.1.0' } };
    const binding = { notification: { notifyReview: vi.fn() } };
    const contexts: OperationContext[] = [];
    registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { async retrieve(ctx) {
      contexts.push(ctx);
      return [match('keyword')];
    } } });
    registry.register(scope, dependency, { retrieval: { async retrieve(ctx) {
      contexts.push(ctx);
      Reflect.set(ctx.scope, 'companyId', otherCompany.companyId);
      Reflect.set(ctx.assignment, 'companyId', otherCompany.companyId);
      throw new Error('optional failure');
    } } });
    registry.register(otherCompany, dependency, { retrieval: { retrieve: vi.fn(async () => []) } });
    registry.register(scope, dependent, binding);
    registry.register(otherCompany, dependent, binding);
    expect(await registry.retrieve(context, query)).toHaveLength(1);
    expect(registry.subscriptionManifest(scope, 'dependent')).toBeUndefined();
    expect(registry.subscriptionManifest(otherCompany, 'dependent')).toBeDefined();
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.scope).not.toBe(contexts[1]?.scope);
    expect(contexts[0]?.assignment).not.toBe(contexts[1]?.assignment);
    for (const ctx of contexts) {
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(Object.isFrozen(ctx.scope)).toBe(true);
      expect(Object.isFrozen(ctx.assignment.operations)).toBe(true);
      expect(ctx.scope.companyId).toBe(scope.companyId);
      expect(ctx.assignment.companyId).toBe(scope.companyId);
    }
  });

  it('requires host-approved capability mappings even for trusted provider IDs', async () => {
    const trust = { packageName: '@nmm/semantic', approvedCapabilities: { retrieval: ['semantic'] } };
    const registry = new HostRegistry({ semantic: trust, keyword: { packageName: '@nmm/keyword', approvedCapabilities: { retrieval: ['keyword'] } }, storage: '@nmm/storage' });
    trust.approvedCapabilities.retrieval.push('keyword');
    const retrieve = vi.fn(async () => [match('fake keyword')]);
    registry.register(scope, { ...manifest('semantic', 'retrieval'), providedCapabilities: { retrieval: ['keyword', 'semantic'] } }, { retrieval: { retrieve } }, '@nmm/semantic');
    registry.register(scope, manifest('storage', 'storage'), { storage: storage() }, '@nmm/storage');
    await expect(registry.retrieve(context, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(registry.runOperation(scope, 'recall', async () => 'ok')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(retrieve).not.toHaveBeenCalled();
    registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { retrieve: vi.fn(async () => [match('real keyword')]) } }, '@nmm/keyword');
    expect(await registry.retrieve(context, query)).toHaveLength(2);
  });

  it('exposes credential records through a role facade and values through the executor API', async () => {
    const registry = new ProviderRegistry();
    const credentials = {
      listRecords: vi.fn(async (_ctx: OperationContext, _task: string) => []),
      useCredential: vi.fn(async (_assignment: OperationContext['assignment'], _handle: string, _tool: string, _action: string) => 'synthetic-secret'),
      privateValue: 'synthetic-secret',
    };
    registry.register(scope, manifest('credentials', 'credentials'), { credentials });
    await registry.runRequired(scope, 'credentials', async provider => {
      expect(Object.keys(provider)).toEqual(['listRecords']);
      expect(Reflect.get(provider, 'useCredential')).toBeUndefined();
      expect(Reflect.get(provider, 'privateValue')).toBeUndefined();
      expect(Object.isFrozen(provider)).toBe(true);
      expect(await provider.listRecords(context, 'deploy')).toEqual([]);
      const passedContext = credentials.listRecords.mock.calls[0]?.[0];
      expect(Object.isFrozen(passedContext)).toBe(true);
    });
    expect(credentials.useCredential).not.toHaveBeenCalled();
    const assignment = { ...context.assignment, operations: ['use_credential' as const] };
    expect(await registry.runCredentialExecutor(scope, assignment, 'handle', 'git', 'push')).toBe('synthetic-secret');
    expect(credentials.useCredential).toHaveBeenCalledWith(assignment, 'handle', 'git', 'push');
    expect(Object.isFrozen(credentials.useCredential.mock.calls[0]?.[0])).toBe(true);
  });

  it('removes transitive dependents before notifying and reports each throwing listener', () => {
    const report = vi.fn();
    const registry = new ProviderRegistry(report);
    registry.register(scope, manifest('dependency', 'notification'), { notification: { notifyReview: vi.fn() } });
    registry.register(scope, { ...manifest('dependent', 'notification'), dependencies: { dependency: '^0.1.0' } }, { notification: { notifyReview: vi.fn() } });
    registry.register(scope, { ...manifest('other', 'notification'), dependencies: { dependent: '^0.1.0' } }, { notification: { notifyReview: vi.fn() } });
    const error = new Error('listener failed');
    registry.onDisable(() => { throw error; });
    const healthy = vi.fn(() => {
      for (const id of ['dependency', 'dependent', 'other']) expect(registry.subscriptionManifest(scope, id)).toBeUndefined();
    });
    registry.onDisable(healthy);
    registry.disable(scope, 'dependency');
    expect(healthy.mock.calls).toHaveLength(3);
    expect(report.mock.calls).toEqual(['dependency', 'dependent', 'other'].map(id => [error, scope, id]));
  });

  it('drops results from optional retrievers disabled or replaced during the call', async () => {
    const registry = new ProviderRegistry();
    const baseline = match('keyword');
    registerKeyword(registry, [baseline]);
    registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: { async retrieve() {
      registry.disable(scope, 'semantic');
      registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: { retrieve: vi.fn(async () => []) } });
      return [match('stale')];
    } } });
    expect(await registry.retrieve(context, query)).toEqual([baseline]);
    expect(registry.subscriptionManifest(scope, 'semantic')).toBeDefined();
  });

  it('fails closed if a required retriever is disabled during the call', async () => {
    const registry = new ProviderRegistry();
    registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { async retrieve() {
      registry.disable(scope, 'keyword');
      return [match('stale keyword')];
    } } });
    await expect(registry.retrieve(context, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});


describe('operation grants and scope assertions on the M1 dispatchers', () => {
  const as = (operations: OperationContext['assignment']['operations'], at: Scope = scope): OperationContext =>
    ({ scope: at, assignment: { ...context.assignment, operations,
      ...(at.level === 'company' ? { readScopes: [at] } : {}) } });
  const claim = (claimScope: Scope) => ({
    id: randomUUID(), scope: claimScope, revision: 1, type: 'outcome' as const, metric: 'm', subject: 's', value: 1,
    units: 'count', validPeriod: { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' },
    recordedAt: '2026-04-02T00:00:00Z', author: { kind: 'agent' as const, subject: 'worker', assignmentId: context.assignment.id },
    trustStatus: 'proposed' as const, conflicted: false, evidence: { id: randomUUID(), revision: 1, locator: '$.value' },
  });
  const decision = (at: Scope) => ({ id: randomUUID(), scope: at, revision: 1, recordedAt: '2026-04-02T00:00:00Z',
    owner: 'operator', status: 'approved' as const, action: 'repeat', evidenceRefs: [], alternatives: ['skip'] });
  const review = (at: Scope) => ({ id: randomUUID(), scope: at, decisionId: randomUUID(), state: 'open' as const,
    entries: [], owner: 'operator', escalationLevel: 0, deadline: '2027-01-01T00:00:00Z' });
  const work = (at: Scope) => ({ id: randomUUID(), assignmentId: context.assignment.id, scope: at,
    projectId: at.level === 'project' ? at.projectId : randomUUID(), recordedAt: '2026-04-02T00:00:00Z',
    done: [], open: [], nextSessionNotes: [], referencedRecords: [] });

  /** One registry whose providers return records for `returned.scope`, which each test can move out of scope. */
  function build(at: Scope = scope) {
    const returned = { scope: at as Scope };
    const registry = new ProviderRegistry();
    registry.register(at, manifest('storage', 'storage'), { storage: { ...storage(), cite: vi.fn(async () => ({ ...sourceRevision(), scope: returned.scope })) } });
    registry.register(at, manifest('keyword', 'retrieval'), { retrieval: { retrieve: vi.fn(async () => [match('keyword')]) } });
    registry.register(at, manifest('two', 'wiki'), { wiki: {
      recall: vi.fn(async () => ({ cards: [{ text: 'card', claims: [claim(returned.scope)], evidenceRefs: [], matchReasons: [] }],
        context: '', tokensUsed: 0, omittedRefs: [], credentials: [] })),
      cite: vi.fn(async () => ({ ...sourceRevision(), scope: returned.scope })) } });
    registry.register(at, manifest('one', 'handoff'), { handoff: {
      recordWork: vi.fn(async () => work(returned.scope)),
      handoff: vi.fn(async () => ({ decisions: [decision(returned.scope)], openReviews: [], stalePremises: [], openQuestions: [], openWork: [],
        workLog: [work(returned.scope)], pendingUpdate: false })) } });
    registry.register(at, manifest('other', 'decisionReview'), { decisionReview: {
      recordDecision: vi.fn(async () => decision(returned.scope)),
      listReviews: vi.fn(async () => [review(returned.scope)]),
      listPendingPremises: vi.fn(async () => [{
        scope: returned.scope, decisionId: randomUUID(),
        claimRef: { id: randomUUID(), revision: 1 }, evidenceRef: { id: randomUUID(), revision: 1 },
        value: 9, units: 'count', reason: 'proposed_crosses_condition' as const, recordedAt: '2026-05-01T00:00:00Z',
      }]),
      updateReview: vi.fn(async () => review(returned.scope)),
      confirmClaim: vi.fn(async () => claim(returned.scope)) } });
    return { registry, returned };
  }
  const calls = (registry: ProviderRegistry, ctx: OperationContext) => ({
    cite: () => registry.cite(ctx, match('source').evidenceRef),
    recall: () => registry.recall(ctx, query),
    recordWork: () => registry.recordWork(ctx, scope.projectId, { done: [], open: [], nextSessionNotes: [], referencedRecords: [] }),
    handoff: () => registry.handoff(ctx, scope.projectId),
    recordDecision: () => registry.recordDecision(ctx, { owner: 'operator', evidenceRefs: [], alternatives: ['skip'], action: 'repeat' }),
    listReviews: () => registry.listReviews(ctx, {}),
    listPendingPremises: () => registry.listPendingPremises(ctx, {}),
    updateReview: () => registry.updateReview(ctx, randomUUID(), { type: 'acknowledge' }),
    confirmClaim: () => registry.confirmClaim({ ...ctx, assignment: { ...ctx.assignment, role: 'person' } }, randomUUID(), 'confirm'),
  });
  const all = as(['read', 'record_work', 'decide', 'review']);

  it('answers a non-person confirmClaim as a missing claim before validating its input', async () => {
    const { registry } = build();
    const worker = as(['read', 'review']);
    const person: OperationContext = { ...worker, assignment: { ...worker.assignment, role: 'person' } };
    for (const [id, verdict] of [['not-an-id', 'bogus'], [randomUUID(), 'confirm']] as const) {
      await expect(registry.confirmClaim(worker, id, verdict as 'confirm')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(registry.confirmClaim(person, 'not-an-id', 'bogus' as 'confirm')).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('passes records inside the verified scope', async () => {
    const { registry } = build();
    for (const [name, call] of Object.entries(calls(registry, all))) {
      await expect(call(), name).resolves.toBeDefined();
    }
  });

  it('turns a record outside the verified scope into PROVIDER_UNAVAILABLE on every dispatcher', async () => {
    const outside: Scope[] = [foreignScope, { ...scope, companyId: randomUUID() }, { level: 'company', companyId: scope.companyId },
      { level: 'team', companyId: scope.companyId, teamId: scope.teamId }];
    for (const elsewhere of outside) {
      const { registry, returned } = build();
      returned.scope = elsewhere;
      for (const [name, call] of Object.entries(calls(registry, all))) {
        await expect(call(), name + ' ' + elsewhere.level).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      }
    }
  });

  it('rejects a credential record outside the verified scope in recall', async () => {
    const { registry } = build();
    registry.disable(scope, 'two');
    registry.register(scope, manifest('two', 'wiki'), { wiki: {
      recall: async () => ({ cards: [], context: '', tokensUsed: 0, omittedRefs: [], credentials: [{
        handle: randomUUID(), name: 'deploy', scope: foreignScope, allowedUses: [], usageNotes: '', owner: 'operator', storage: { kind: 'local' as const } }] }),
      cite: async () => sourceRevision() } });
    await expect(registry.recall(all, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('accepts records contained by a wider verified scope', async () => {
    const company: Scope = { level: 'company', companyId: scope.companyId };
    const { registry, returned } = build(company);
    returned.scope = scope;
    const ctx = as(['read', 'review'], company);
    await expect(registry.cite(ctx, match('source').evidenceRef)).resolves.toMatchObject({ scope });
    await expect(registry.recall(ctx, query)).resolves.toBeDefined();
    await expect(registry.handoff(ctx, scope.projectId)).resolves.toBeDefined();
    // Reviews are project-scope operations: a company read scope never authorizes them.
    await expect(registry.listReviews(ctx, {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('F9(a): listing reviews needs `review`, not `read`', async () => {
    const { registry } = build();
    await expect(registry.listReviews(as(['read']), {})).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    await expect(registry.listReviews(as(['read', 'capture', 'decide']), {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(registry.listReviews(as(['review']), {})).resolves.toHaveLength(1);
  });
});

describe('ADR 0002 provider integrity', () => {
  it('snapshots retrieval budgets and nested capture arguments before provider calls', async () => {
    const registry = new ProviderRegistry();
    const original = { task: 'campaign', tokenBudget: 10 };
    registry.register(scope, manifest('keyword', 'retrieval'), { retrieval: { async retrieve(_ctx, input) {
      expect(Object.isFrozen(input)).toBe(true);
      expect(Reflect.set(input, 'tokenBudget', 999999)).toBe(false);
      return [match('keyword')];
    } } });
    const retrieve = vi.fn(async (_ctx: OperationContext, input: RetrievalQuery) => {
      expect(input.tokenBudget).toBe(10);
      return [];
    });
    registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: { retrieve } });
    expect(await registry.retrieve(context, original)).toHaveLength(1);
    expect(original.tokenBudget).toBe(10);
    expect(retrieve).toHaveBeenCalledOnce();

    const source = sourceRevision();
    const capture = vi.fn(async (_ctx: OperationContext, input: SourceRevision) => {
      expect(input).not.toBe(source);
      expect(Object.isFrozen(input.payload)).toBe(true);
      expect(Reflect.set(input.payload as object, 'inquiries', 999)).toBe(false);
      return input;
    });
    registry.register(scope, manifest('storage', 'storage'), { storage: { ...storage(), capture } });
    const event = { id: randomUUID(), scope, type: 'source.captured', version: 1, recordRef: { id: source.id, revision: 1 } };
    expect(await registry.runRequired(scope, 'storage', provider => provider.capture(context, source, event, 'request', []))).toEqual(source);
    expect(source.payload).toEqual({ inquiries: 12 });
  });

  it('reconstructs detached retrieval matches and credentials and rejects invalid results', async () => {
    const registry = new ProviderRegistry();
    const raw = match('keyword');
    registerKeyword(registry, [raw]);
    const credential = {
      handle: randomUUID(), name: 'deploy', scope, allowedUses: [{ tool: 'git', actions: ['push'] }],
      usageNotes: '', owner: 'operator', storage: { kind: 'local' as const },
    };
    const credentials = {
      async listRecords() { return Object.assign([], { binding: this }); },
      useCredential: vi.fn(),
    };
    registry.register(scope, manifest('credentials', 'credentials'), { credentials });
    const records = await registry.runRequired(scope, 'credentials', provider => provider.listRecords(context, 'deploy'));
    expect(records).toEqual([]);
    expect(Reflect.get(records, 'binding')).toBeUndefined();
    registry.disable(scope, 'credentials');
    registry.register(scope, manifest('credentials', 'credentials'), {
      credentials: { async listRecords() { return [credential]; } },
    });
    const detached = await registry.runRequired(scope, 'credentials', provider => provider.listRecords(context, 'deploy'));
    expect(detached).toEqual([credential]);
    expect(detached[0]).not.toBe(credential);
    expect(detached[0]?.allowedUses[0]?.actions).not.toBe(credential.allowedUses[0]?.actions);
    credential.allowedUses[0]!.actions.push('delete');
    expect(detached[0]?.allowedUses[0]?.actions).toEqual(['push']);
    const result = await registry.retrieve(context, query);
    expect(result).toEqual([raw]);
    expect(result[0]).not.toBe(raw);
    expect(result[0]?.evidenceRef).not.toBe(raw.evidenceRef);
    raw.evidenceRef.locator = 'changed';
    expect(result[0]?.evidenceRef.locator).toBe('count');
    registry.disable(scope, 'keyword');
    registerKeyword(registry, [{ ...raw, score: NaN }]);
    await expect(registry.retrieve(context, query)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('rechecks availability at invocation and discards results if availability changes in flight', async () => {
    const registry = new ProviderRegistry();
    let online = true;
    const cite = vi.fn(async () => { online = false; return sourceRevision(); });
    registry.register(scope, manifest('storage', 'storage'), { storage: { ...storage(), isAvailable: () => online, cite } });
    await expect(registry.runRequired(scope, 'storage', async provider => {
      online = false;
      return provider.cite(context, match('source').evidenceRef);
    })).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(cite).not.toHaveBeenCalled();
    online = true;
    await expect(registry.runRequired(scope, 'storage', provider => provider.cite(context, match('source').evidenceRef)))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(cite).toHaveBeenCalledOnce();
    const baseline = match('keyword');
    registerKeyword(registry, [baseline]);
    online = true;
    registry.register(scope, manifest('semantic', 'retrieval', false), { retrieval: {
      isAvailable: () => online,
      async retrieve() { online = false; return [match('stale')]; },
    } });
    expect(await registry.retrieve(context, query)).toEqual([baseline]);
  });

  it('binds credential executor to the verified assignment scope and rejects foreign or read-only grants', async () => {
    const registry = new ProviderRegistry();
    const useCredential = vi.fn(async () => 'synthetic');
    const credentials = { listRecords: vi.fn(async () => []), useCredential };
    registry.register(scope, manifest('credentials', 'credentials'), { credentials });
    const assignment = { ...context.assignment, operations: ['use_credential' as const] };
    for (const grant of [
      { ...assignment, companyId: randomUUID() },
      { ...assignment, teamId: randomUUID() },
      { ...assignment, projectId: randomUUID() },
      context.assignment,
    ]) {
      await expect(registry.runCredentialExecutor(scope, grant, 'handle', 'git', 'push')).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    }
    expect(useCredential).not.toHaveBeenCalled();
    const company: Scope = { level: 'company', companyId: scope.companyId };
    registry.register(company, manifest('credentials', 'credentials'), { credentials });
    expect(await registry.runCredentialExecutor(company, assignment, 'handle', 'git', 'push')).toBe('synthetic');
    expect(useCredential).toHaveBeenCalledOnce();
  });

  it('converts a throwing facade getter into PROVIDER_UNAVAILABLE', async () => {
    const registry = new ProviderRegistry();
    const binding = storage();
    registry.register(scope, manifest('storage', 'storage'), { storage: binding });
    Object.defineProperty(binding, 'cite', { get() { throw new MemoryError('INVALID', 'getter failure'); } });
    await expect(registry.runRequired(scope, 'storage', provider => provider.cite(context, match('source').evidenceRef)))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('validates, reconstructs, scope-checks, and enforces read grants on readClaimLineage through real encrypted storage', async () => {
    const registry = new ProviderRegistry();
    const rawClaim: ActiveClaim = {
      id: randomUUID(), scope, revision: 1, type: 'outcome', metric: 'inquiries', subject: 'campaign',
      value: 12, units: 'count', validPeriod: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
      recordedAt: '2026-11-29T00:00:00Z', author: { kind: 'person', subject: 'worker', assignmentId: context.assignment.id },
      trustStatus: 'confirmed', conflicted: false, evidence: { id: randomUUID(), revision: 1, locator: '$.value' },
    };
    const leakedForeignClaim: Claim = { ...rawClaim, id: randomUUID(), scope: foreignScope };

    // 1. Detached reconstruction + invalid/leaked foreign claim rejection on mocked storage
    registry.register(scope, manifest('storage', 'storage'), {
      storage: { ...storage(), readClaimLineage: vi.fn(async () => [rawClaim]) },
    });
    const detached = await registry.readClaimLineage(context);
    expect(detached).toEqual([rawClaim]);
    expect(detached[0]).not.toBe(rawClaim);
    rawClaim.value = 999;
    expect((detached[0] as ActiveClaim).value).toBe(12);

    // Without 'read' permission or with foreign assignment -> NOT_FOUND
    const noReadCtx: OperationContext = { ...context, assignment: { ...context.assignment, operations: [] } };
    await expect(registry.readClaimLineage(noReadCtx)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    const foreignCtx: OperationContext = {
      scope: foreignScope,
      assignment: { ...context.assignment, projectId: foreignScope.projectId, operations: ['read'] },
    };
    await expect(registry.readClaimLineage({ ...foreignCtx, scope })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });

    // Leaked foreign claim inside provider output -> rejected by host scope-check
    registry.disable(scope, 'storage');
    registry.register(scope, manifest('storage', 'storage'), {
      storage: { ...storage(), readClaimLineage: vi.fn(async () => [rawClaim, leakedForeignClaim]) },
    });
    await expect(registry.readClaimLineage(context)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    // Invalid claim shape -> rejected by z.array(claimSchema)
    registry.disable(scope, 'storage');
    registry.register(scope, manifest('storage', 'storage'), {
      storage: { ...storage(), readClaimLineage: vi.fn(async () => [{ invalid: true } as unknown as Claim]) },
    });
    await expect(registry.readClaimLineage(context)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    // 2. Real encrypted LibsqlStorage wired into ProviderRegistry for two isolated projects + lifecycle check
    const dir = mkdtempSync(join(tmpdir(), 'nmm-host-storage-'));
    const realStorage = new LibsqlStorage(dir);
    try {
      const projACtx: OperationContext = {
        scope,
        assignment: {
          ...context.assignment,
          operations: ['read', 'capture', 'correct', 'decide', 'review', 'redact'],
        },
      };
      const projBCtx: OperationContext = {
        scope: foreignScope,
        assignment: {
          ...context.assignment,
          id: randomUUID(),
          projectId: foreignScope.projectId,
          operations: ['read', 'capture', 'correct', 'decide', 'review', 'redact'],
        },
      };
      await realStorage.initializeCompany(scope.companyId);

      const makeCapture = (targetCtx: OperationContext, value: number, claimId = randomUUID()) => {
        const payload = { value };
        const sourceId = randomUUID();
        const src: SourceRevision = {
          id: sourceId, scope: targetCtx.scope, revision: 1, recordedAt: '2026-11-29T08:00:00Z',
          hash: sha256(JSON.stringify(payload)),
          author: { kind: 'agent', subject: targetCtx.assignment.subject, assignmentId: targetCtx.assignment.id },
          sourceKind: 'report', payload,
        };
        const ev: Event = {
          id: randomUUID(), scope: targetCtx.scope, type: 'source.captured', version: 1,
          recordRef: { id: sourceId, revision: 1 },
        };
        const claim: ActiveClaim = {
          id: claimId, scope: targetCtx.scope, revision: 1, type: 'outcome', metric: 'inquiries', subject: 'campaign',
          value, units: 'count', validPeriod: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
          recordedAt: '2026-11-29T08:00:00Z', author: src.author, trustStatus: 'proposed', conflicted: false,
          evidence: { id: sourceId, revision: 1, locator: '$.value' },
        };
        return { src, ev, claim };
      };

      const capA = makeCapture(projACtx, 12);
      const capB = makeCapture(projBCtx, 99);
      await realStorage.capture(projACtx, capA.src, capA.ev, 'req-a', [capA.claim]);
      await realStorage.capture(projBCtx, capB.src, capB.ev, 'req-b', [capB.claim]);
      await realStorage.redact(projBCtx, { id: capB.claim.id, revision: 1 }, 'sensitive');

      const hostRegistry = new ProviderRegistry();
      hostRegistry.register(scope, manifest('storage', 'storage'), { storage: realStorage });
      hostRegistry.register(foreignScope, manifest('storage', 'storage'), { storage: realStorage });

      const lineageA = await hostRegistry.readClaimLineage(projACtx);
      expect(lineageA).toHaveLength(1);
      expect(lineageA[0]?.id).toBe(capA.claim.id);
      expect(lineageA.some(item => item.scope.level === 'project' && item.scope.projectId === foreignScope.projectId)).toBe(false);

      const lineageB = await hostRegistry.readClaimLineage(projBCtx);
      expect(lineageB).toHaveLength(1);
      expect(lineageB[0]?.id).toBe(capB.claim.id);
      expect('type' in lineageB[0]!).toBe(false);

      // Foreign project context trying to read Project A's lineage through host is rejected
      await expect(hostRegistry.readClaimLineage({ ...projBCtx, scope })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(hostRegistry.runOperation(scope, 'readClaimLineage', () =>
        hostRegistry.runRequired(scope, 'storage', p => p.readClaimLineage({ ...projBCtx, scope }))))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });

      // Redacted lineage from Project B cannot affect Project A condition evaluation
      expect(evaluateCondition({
        metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count',
        period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' }, aggregation: 'latest',
      }, lineageA).pendingPremises).toEqual([]);
      expect(reduceReviewLifecycle({
        id: randomUUID(), scope, revision: 1, recordedAt: '2026-11-29T08:00:00Z',
        owner: 'owner', status: 'approved', action: 'repeat', evidenceRefs: [], alternatives: ['pause'],
      }, null, {
        triggeringRevision: { id: capA.claim.id, revision: 1 }, recordedAt: '2026-11-29T08:00:00Z',
        trustStatus: 'proposed', materialChange: true,
      }, []).action).toBe('no-op');
    } finally {
      await realStorage.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      expect(existsSync(dir)).toBe(false);
    }
  });
});
