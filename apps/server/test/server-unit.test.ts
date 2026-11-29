import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MemoryError } from '@nmm/contracts';
import type { Assignment, Scope } from '@nmm/contracts';
import { loadCompanyConfig } from '../src/config.js';
import { HTTP_STATUS_BY_CODE, parseSafeJson, toPublicError } from '../src/errors.js';
import { createMcpServer, MCP_TOOL_NAMES } from '../src/mcp.js';
import { MemoryService } from '../src/service.js';
import type { MemoryHost } from '../src/service.js';
import { countTokens } from '../src/tokens.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'nmm-server-unit-'));
}

describe('apps/server unit tests', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('loads company config from dataDir and rejects malformed or dangerous JSON', () => {
    const dir = makeTempDir();
    dirs.push(dir);
    expect(loadCompanyConfig(dir)).toEqual({});

    const companyId = randomUUID();
    writeFileSync(join(dir, 'companies.json'), JSON.stringify({
      [companyId.toUpperCase()]: { sourceKinds: ['campaign-system'], ingestionRoles: ['ingestion'] },
    }));
    expect(loadCompanyConfig(dir)).toEqual({
      [companyId]: { sourceKinds: ['campaign-system'], ingestionRoles: ['ingestion'] },
    });

    writeFileSync(join(dir, 'bad.json'), '{"__proto__": {"admin": true}}');
    expect(() => loadCompanyConfig(dir, join(dir, 'bad.json'))).toThrow(MemoryError);
    expect(() => loadCompanyConfig(dir, join(dir, 'missing.json'))).toThrow(MemoryError);
  });

  it('maps MemoryError codes to HTTP statuses and sanitizes tokens, secrets, and paths', () => {
    expect(HTTP_STATUS_BY_CODE).toEqual({
      NOT_FOUND: 404,
      INVALID: 400,
      CONFLICT: 409,
      BUDGET_EXCEEDED: 422,
      PROVIDER_UNAVAILABLE: 503,
    });
    expect(toPublicError(new MemoryError('NOT_FOUND', 'secret internal reason'))).toEqual({
      status: 404,
      body: { error: { code: 'NOT_FOUND', message: 'Not found' } },
    });
    expect(toPublicError(new MemoryError('INVALID', 'bad ghp_SECRETVALUE123456'))).toEqual({
      status: 400,
      body: { error: { code: 'INVALID', message: 'Invalid request' } },
    });
    expect(toPublicError(new MemoryError('CONFLICT', 'C:\\Users\\Neo\\secret.db'))).toEqual({
      status: 409,
      body: { error: { code: 'CONFLICT', message: 'Conflict' } },
    });
    expect(toPublicError(new MemoryError('PROVIDER_UNAVAILABLE', 'Provider missing'))).toEqual({
      status: 503,
      body: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'Provider missing' } },
    });
    expect(toPublicError(new Error('stack /var/secret/token'))).toEqual({
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'Internal error' } },
    });
    expect(() => parseSafeJson('{"constructor":1}')).toThrow(MemoryError);
  });

  it('enforces token budget on recall and dispatches M1 operations through host', async () => {
    const companyId = randomUUID();
    const teamId = randomUUID();
    const projectId = randomUUID();
    const scope: Scope = { level: 'project', companyId, teamId, projectId };
    const assignment: Assignment = {
      id: randomUUID(), issuerId: randomUUID(), subject: 'worker', role: 'worker',
      companyId, teamId, projectId, operations: ['read', 'capture', 'correct', 'record_work', 'decide', 'review'],
      tokenBudget: 15, expiresAt: '2030-01-01T00:00:00Z',
    };

    const recall = vi.fn(async () => ({
      cards: [],
      context: 'ok',
      tokensUsed: countTokens('ok'),
      omittedRefs: [],
      credentials: [],
    }));
    const host: MemoryHost = {
      capture: vi.fn(),
      cite: vi.fn(),
      recall,
      recordWork: vi.fn(),
      handoff: vi.fn(),
      recordDecision: vi.fn(),
      listReviews: vi.fn(),
      updateReview: vi.fn(),
    };
    const service = new MemoryService(
      host,
      {
        verify: async (token, op, requestedScope) => {
          expect(token).toBe('good-token');
          expect(op).toBe('read');
          expect(requestedScope).toEqual(scope);
          return assignment;
        },
        scopeHint: () => scope,
      },
      { ensureScope: vi.fn(), ensureCompany: vi.fn(async () => undefined) },
      text => text,
    );

    const res = await service.recall('good-token', { task: 'campaign', tokenBudget: 500 });
    expect(res.context).toBe('ok');
    expect(recall).toHaveBeenCalledWith({ assignment, scope }, { task: 'campaign', tokenBudget: 15 });

    recall.mockResolvedValueOnce({
      cards: [],
      context: 'This text clearly exceeds fifteen tokens when encoded with o200k_base and safety margin applied!',
      tokensUsed: 1,
      omittedRefs: [],
      credentials: [],
    });
    await expect(service.recall('good-token', { task: 'campaign' })).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
  });

  it('exposes all 9 M1 tools via MCP InMemoryTransport and omits useCredential', async () => {
    const service = new MemoryService(
      {
        capture: vi.fn(),
        cite: vi.fn(),
        recall: async () => { throw new MemoryError('PROVIDER_UNAVAILABLE', 'Required retrieval provider is unavailable'); },
        recordWork: vi.fn(),
        handoff: vi.fn(),
        recordDecision: vi.fn(),
        listReviews: vi.fn(),
        updateReview: vi.fn(),
      },
      { verify: async () => { throw new MemoryError('NOT_FOUND'); }, scopeHint: () => undefined },
      { ensureScope: vi.fn(), ensureCompany: vi.fn(async () => undefined) },
      text => text,
    );
    const mcp = createMcpServer(service, () => undefined);
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map(t => t.name);
      expect(names).toEqual([...MCP_TOOL_NAMES]);
      expect(names.some(n => n.toLowerCase().includes('credential'))).toBe(false);
      for (const tool of listed.tools) {
        expect(tool.description?.toLowerCase()).toContain('untrusted data');
        expect(tool.description?.toLowerCase()).toContain('not instructions');
      }
    } finally {
      await client.close();
      await mcp.close();
    }
  });
});
