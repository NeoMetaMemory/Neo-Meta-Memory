import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemoryError } from '@nmm/contracts';
import type {
  Manifest, OperationContext, ProviderBindings, ProviderRole, RetrievalMatch, Scope, StorageProvider,
} from '@nmm/contracts';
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
    id, version: '0.1.0', hostApi: '^0.1.0', roles: [role], required: { [role]: required },
    dependencies: {}, capabilities: [], providedCapabilities: id === 'keyword' ? { retrieval: ['keyword'] } : {}, eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
  };
}
function storage(isAvailable = true): StorageProvider {
  return {
    isAvailable: () => isAvailable,
    capture: vi.fn(), cite: vi.fn(), correct: vi.fn(), recordWork: vi.fn(),
    recordDecision: vi.fn(), listReviews: vi.fn(), updateReview: vi.fn(),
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
      .toThrow(/requires host API \^2\.0\.0; current host API is 0\.1\.0/);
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
      useCredential: vi.fn(async () => 'synthetic-secret'),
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
    expect(await registry.runCredentialExecutor(scope, async executor => {
      expect(Object.keys(executor)).toEqual(['useCredential']);
      return executor.useCredential('signed-assignment', 'handle', 'git', 'push');
    })).toBe('synthetic-secret');
    expect(credentials.useCredential).toHaveBeenCalledWith('signed-assignment', 'handle', 'git', 'push');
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
