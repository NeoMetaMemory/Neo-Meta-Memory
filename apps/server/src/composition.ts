import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { wrapUntrustedContent } from '@nmm/capture';
import type { Scope } from '@nmm/contracts';
import { createCaptureHost, scopeKey } from '@nmm/host';
import { loadCompanyConfig } from './config.js';
import { MemoryService } from './service.js';
import { isWrappedUntrustedContent } from './untrusted.js';

export interface RuntimeOptions {
  dataDir: string;
  storageDir?: string;
  configPath?: string;
  clock?: () => number;
}

export interface MemoryRuntime {
  readonly dataDir: string;
  readonly storageDir: string;
  readonly host: ReturnType<typeof createCaptureHost>;
  readonly service: MemoryService;
  close(): Promise<void>;
}

async function importAuthQuietly(): Promise<typeof import('@nmm/auth')> {
  // Biscuit 0.6.0 emits a startup log on stdout; keep stdio MCP transport clean.
  const originalLog = console.log;
  try {
    console.log = (...args: unknown[]) => {
      if (args.length === 1 && args[0] === 'biscuit-wasm loading') return;
      originalLog(...args);
    };
    return await import('@nmm/auth');
  } finally {
    console.log = originalLog;
  }
}

export async function createMemoryRuntime(options: RuntimeOptions): Promise<MemoryRuntime> {
  const dataDir = resolve(options.dataDir);
  const storageDir = resolve(options.storageDir ?? dataDir);
  const companyConfig = loadCompanyConfig(dataDir, options.configPath);
  const auth = await importAuthQuietly();

  const verifier = new auth.AssignmentVerifier(
    new auth.JsonIssuerRegistry(dataDir),
    new auth.JsonRevocationStore(dataDir),
    new auth.JsonClockStore(dataDir),
    options.clock ? { clock: options.clock } : {},
  );

  const host = createCaptureHost(storageDir, companyConfig);
  const initializedCompanies = new Set<string>();
  const registeredScopes = new Set<string>();

  const ensureCompany = async (companyId: string): Promise<void> => {
    const normalized = companyId.toLowerCase();
    if (initializedCompanies.has(normalized)) return;
    if (existsSync(join(storageDir, normalized + '.purged'))) return;
    await host.storage.initializeCompany(normalized);
    initializedCompanies.add(normalized);
  };

  for (const companyId of Object.keys(companyConfig)) {
    if (!existsSync(join(storageDir, companyId + '.purged'))) {
      await ensureCompany(companyId);
    }
  }

  const ensureScope = (scope: Scope): void => {
    const key = scopeKey(scope);
    if (registeredScopes.has(key)) return;
    host.registerScope(scope);
    registeredScopes.add(key);
  };

  const service = new MemoryService(
    host.registry,
    {
      verify: (token, operation, scope) => verifier.verify(token, operation, scope),
      verifyOwnScope: (token, operation) => verifier.verifyOwnScope(token, operation),
    },
    { ensureScope, ensureCompany },
    (text, source) => wrapUntrustedContent(text, source),
    isWrappedUntrustedContent,
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await service.drain();
    await host.storage.close();
  };

  return { dataDir, storageDir, host, service, close };
}
