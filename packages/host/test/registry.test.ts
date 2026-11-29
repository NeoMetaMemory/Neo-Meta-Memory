import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MemoryError } from '@nmm/contracts';
import type {
  Manifest, OperationContext, ProviderBindings, ProviderRole, RetrievalMatch, Scope, StorageProvider,
} from '@nmm/contracts';
import { ProviderRegistry } from '../src/index.js';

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

function manifest(id: string, role: ProviderRole, required = true): Manifest {
  return {
    id, version: '0.1.0', hostApi: '^0.1.0', roles: [role], required: { [role]: required },
    dependencies: {}, capabilities: [], eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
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
    expect(() => registry.register(scope, manifest('optional-storage', 'storage', false), { storage: storage() })).toThrow(/Authoritative storage must be required/);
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
    expect(await registry.runRequired(scope, 'storage', async provider => provider)).toBe(first);
    expect(await registry.runRequired(foreignScope, 'storage', async provider => provider)).toBe(second);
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
    registry.register(scope, manifest('credentials', 'credentials'), {
      credentials: { isAvailable: () => false, listRecords: vi.fn() },
    });
    const execute = vi.fn(async () => 'ok');
    await expect(registry.runOperation(scope, 'recall', execute)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(execute).not.toHaveBeenCalled();
  });
});
