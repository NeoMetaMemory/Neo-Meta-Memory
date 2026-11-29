import semver from 'semver';
import {
  manifestSchema, MemoryError, scopeSchema,
} from '@nmm/contracts';
import type {
  Manifest, OperationContext, ProviderBindings, ProviderMap, ProviderRole, RetrievalMatch,
  RetrievalQuery, Scope,
} from '@nmm/contracts';

export const HOST_API_VERSION = '0.1.0';

interface Registration {
  manifest: Manifest;
  providers: ProviderBindings;
  disabledRoles: Set<ProviderRole>;
}

const roleMethods: Record<ProviderRole, readonly string[]> = {
  storage: ['capture', 'cite', 'correct', 'recordWork', 'recordDecision', 'listReviews', 'updateReview'],
  capture: ['capture', 'correct'],
  secretScanner: ['scan'],
  retrieval: ['retrieve'],
  wiki: ['recall', 'cite'],
  handoff: ['recordWork', 'handoff'],
  decisionReview: ['recordDecision', 'listReviews', 'updateReview'],
  credentials: ['listRecords'],
  notification: ['notifyReview'],
};

export type MemoryOperation = 'capture' | 'recall' | 'cite' | 'recordWork' | 'correct'
  | 'recordDecision' | 'handoff' | 'listReviews' | 'updateReview';

const requiredRoles: Record<MemoryOperation, readonly ProviderRole[]> = {
  capture: ['storage', 'capture', 'secretScanner'],
  recall: ['storage', 'retrieval'],
  cite: ['storage'],
  recordWork: ['storage', 'handoff'],
  correct: ['storage', 'capture', 'secretScanner'],
  recordDecision: ['storage', 'decisionReview'],
  handoff: ['storage', 'handoff'],
  listReviews: ['storage', 'decisionReview'],
  updateReview: ['storage', 'decisionReview'],
};

function scopeKey(scope: Scope): string {
  const validated = scopeSchema.parse(scope);
  return JSON.stringify([
    validated.level, validated.companyId,
    validated.level !== 'company' ? validated.teamId : null,
    validated.level === 'project' ? validated.projectId : null,
  ]);
}

function unavailable(role: ProviderRole, id?: string): MemoryError {
  return new MemoryError('PROVIDER_UNAVAILABLE', `Required ${role} provider${id ? ` "${id}"` : ''} is unavailable`);
}

export class ProviderRegistry {
  private readonly scopes = new Map<string, Map<string, Registration>>();

  constructor(readonly hostApiVersion = HOST_API_VERSION) {
    if (!semver.valid(hostApiVersion)) throw new MemoryError('INVALID', 'Invalid host API version');
  }

  register(scope: Scope, input: unknown, providers: ProviderBindings): Manifest {
    const parsed = manifestSchema.safeParse(input);
    if (!parsed.success) throw new MemoryError('INVALID', `Invalid provider manifest: ${parsed.error.message}`);
    const manifest = parsed.data;
    if (!semver.valid(manifest.version) || !semver.validRange(manifest.hostApi)) {
      throw new MemoryError('INVALID', `Invalid version or host API range for "${manifest.id}"`);
    }
    if (!semver.satisfies(this.hostApiVersion, manifest.hostApi)) {
      throw new MemoryError('INVALID', `Provider "${manifest.id}" requires host API ${manifest.hostApi}; current host API is ${this.hostApiVersion}`);
    }
    if (!manifest.firstParty) throw new MemoryError('INVALID', `Provider "${manifest.id}" must be first-party until M4`);
    for (const [id, range] of Object.entries(manifest.dependencies)) {
      if (!semver.validRange(range)) throw new MemoryError('INVALID', `Invalid dependency range for "${id}"`);
    }
    for (const role of manifest.roles) {
      const provider = providers[role];
      if (!provider) throw new MemoryError('INVALID', `Missing implementation for role "${role}"`);
      for (const method of roleMethods[role]) {
        if (typeof Reflect.get(provider, method) !== 'function') {
          throw new MemoryError('INVALID', `Missing method "${method}" for role "${role}"`);
        }
      }
    }
    for (const role of Object.keys(providers)) {
      if (!manifest.roles.includes(role as ProviderRole)) {
        throw new MemoryError('INVALID', `Undeclared provider role "${role}"`);
      }
    }
    if (manifest.roles.includes('storage') && !manifest.required.storage) {
      throw new MemoryError('INVALID', 'Authoritative storage must be required');
    }

    const key = scopeKey(scope);
    const registrations = this.scopes.get(key) ?? new Map<string, Registration>();
    if (registrations.has(manifest.id)) throw new MemoryError('CONFLICT', `Provider "${manifest.id}" is already registered in this scope`);
    if (manifest.roles.includes('storage') && [...registrations.values()].some(entry => entry.manifest.roles.includes('storage'))) {
      throw new MemoryError('CONFLICT', 'Scope already has an authoritative storage provider');
    }
    registrations.set(manifest.id, { manifest, providers: { ...providers }, disabledRoles: new Set() });
    this.scopes.set(key, registrations);
    return manifestSchema.parse(manifest);
  }

  disable(scope: Scope, id: string): void {
    this.scopes.get(scopeKey(scope))?.delete(id);
  }

  private entries(scope: Scope, role: ProviderRole): Registration[] {
    return [...(this.scopes.get(scopeKey(scope))?.values() ?? [])]
      .filter(entry => entry.manifest.roles.includes(role) && !entry.disabledRoles.has(role));
  }

  private async available(scope: Scope, entry: Registration, role: ProviderRole): Promise<boolean> {
    try {
      const provider = entry.providers[role];
      return provider !== undefined && (await provider.isAvailable?.(scope) ?? true);
    } catch {
      return false;
    }
  }

  private async checkRequired(scope: Scope, role: ProviderRole, requireRole: boolean): Promise<void> {
    const entries = this.entries(scope, role);
    const required = entries.filter(entry => entry.manifest.required[role]);
    // Keyword retrieval is the required baseline. Other roles can be explicitly
    // requested by an operation even if their provider is declared optional.
    const candidates = role === 'retrieval' || required.length > 0 ? required : entries;
    if (requireRole && candidates.length === 0) throw unavailable(role);
    for (const entry of requireRole ? candidates : required) {
      if (!await this.available(scope, entry, role)) throw unavailable(role, entry.manifest.id);
    }
  }

  /** Preflight the providers needed by an operation before its callback executes. */
  async runOperation<T>(scope: Scope, operation: MemoryOperation, execute: () => Promise<T>): Promise<T> {
    const roles = requiredRoles[operation];
    for (const role of roles) await this.checkRequired(scope, role, true);
    if (operation === 'recall') {
      for (const role of ['wiki', 'credentials'] as const) await this.checkRequired(scope, role, false);
    }
    return execute();
  }

  /** Resolve a single role for an operation. Callers can select among multiple providers by ID. */
  async runRequired<Role extends ProviderRole, T>(
    scope: Scope, role: Role, execute: (provider: ProviderMap[Role]) => Promise<T>, id?: string,
  ): Promise<T> {
    const entries = this.entries(scope, role).filter(entry => id === undefined || entry.manifest.id === id);
    if (entries.length === 0) throw unavailable(role, id);
    if (entries.length !== 1) throw new MemoryError('CONFLICT', `Multiple ${role} providers; select a provider ID`);
    const entry = entries[0]!;
    if (!await this.available(scope, entry, role)) throw unavailable(role, entry.manifest.id);
    const provider = entry.providers[role] as ProviderMap[Role];
    try {
      return await execute(provider);
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw unavailable(role, entry.manifest.id);
    }
  }

  /** Merge matches from required keyword and enabled optional retrieval providers. */
  async retrieve(context: OperationContext, query: RetrievalQuery): Promise<RetrievalMatch[]> {
    const { scope } = context;
    await this.checkRequired(scope, 'retrieval', true);
    const matches: RetrievalMatch[] = [];
    const retrievers = this.entries(scope, 'retrieval')
      .sort((left, right) => Number(right.manifest.required.retrieval) - Number(left.manifest.required.retrieval));
    for (const entry of retrievers) {
      try {
        if (!await this.available(scope, entry, 'retrieval')) throw unavailable('retrieval', entry.manifest.id);
        matches.push(...await entry.providers.retrieval!.retrieve(context, query));
      } catch (error) {
        if (entry.manifest.required.retrieval) {
          if (error instanceof MemoryError) throw error;
          throw unavailable('retrieval', entry.manifest.id);
        }
        entry.disabledRoles.add('retrieval');
      }
    }
    return matches;
  }
}
