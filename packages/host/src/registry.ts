import semver from 'semver';
import { manifestSchema, MemoryError, scopeSchema } from '@nmm/contracts';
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
  sharingPolicy: ['authorizeExport', 'authorizeGroupRead'],
  learningExport: ['exportOutcome', 'storeLearning'],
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

export function scopeKey(scope: Scope): string {
  const validated = scopeSchema.parse(scope);
  return JSON.stringify([
    validated.level, validated.companyId,
    validated.level !== 'company' ? validated.teamId : null,
    validated.level === 'project' ? validated.projectId : null,
  ]);
}

function unavailable(role: ProviderRole, id?: string): MemoryError {
  return new MemoryError('PROVIDER_UNAVAILABLE', 'Required ' + role + ' provider' + (id ? ' "' + id + '"' : '') + ' is unavailable');
}

export interface ScopeConfiguration {
  requiredCapabilities?: Partial<Record<ProviderRole, readonly string[]>>;
  credentialsExist?: boolean;
  sharingEnabled?: boolean;
  decisionsExist?: boolean;
}

function validRange(range: string): boolean {
  return range.split('||').every(part => part.trim().length > 0) && semver.validRange(range) !== null;
}

export class ProviderRegistry {
  private readonly scopes = new Map<string, Map<string, Registration>>();
  private readonly trusted: ReadonlyMap<string, string>;
  private readonly configurations = new Map<string, ScopeConfiguration>();
  private readonly disableListeners = new Set<(scope: Scope, id: string) => void>();

  constructor(trustedProviders: Readonly<Record<string, string>> = {}, readonly hostApiVersion = HOST_API_VERSION) {
    this.trusted = new Map(Object.entries(trustedProviders));
    if (!semver.valid(hostApiVersion)) throw new MemoryError('INVALID', 'Invalid host API version');
  }

  configureScope(scope: Scope, configuration: ScopeConfiguration): void {
    this.configurations.set(scopeKey(scope), structuredClone(configuration));
  }

  private configuration(scope: Scope): ScopeConfiguration {
    return this.configurations.get(scopeKey(scope)) ?? {};
  }

  private requiredCapabilities(scope: Scope, role: ProviderRole): readonly string[] {
    const configured = this.configuration(scope).requiredCapabilities?.[role] ?? [];
    return role === 'retrieval' ? [...new Set(['keyword', ...configured])] : configured;
  }

  /** packageName is trusted loader metadata supplied by the host. */
  register(scope: Scope, input: unknown, providers: ProviderBindings, packageName: string): Manifest {
    const parsed = manifestSchema.safeParse(input);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid provider manifest: ' + parsed.error.message);
    const manifest = parsed.data;
    if (!semver.valid(manifest.version) || !validRange(manifest.hostApi)) {
      throw new MemoryError('INVALID', 'Invalid version or host API range for "' + manifest.id + '"');
    }
    if (!semver.satisfies(this.hostApiVersion, manifest.hostApi)) {
      throw new MemoryError('INVALID', 'Provider "' + manifest.id + '" requires host API ' + manifest.hostApi + '; current host API is ' + this.hostApiVersion);
    }
    if (!manifest.firstParty || !this.trusted.has(manifest.id) || this.trusted.get(manifest.id) !== packageName) {
      throw new MemoryError('INVALID', 'Provider "' + manifest.id + '" must be first-party until M4');
    }
    for (const [id, range] of Object.entries(manifest.dependencies)) {
      if (!validRange(range)) throw new MemoryError('INVALID', 'Invalid dependency range for "' + id + '"');
    }
    for (const role of manifest.roles) {
      const provider = providers[role];
      if (!provider) throw new MemoryError('INVALID', 'Missing implementation for role "' + role + '"');
      for (const method of roleMethods[role]) {
        if (typeof Reflect.get(provider, method) !== 'function') {
          throw new MemoryError('INVALID', 'Missing method "' + method + '" for role "' + role + '"');
        }
      }
    }
    for (const role of Object.keys(providers)) {
      if (!manifest.roles.includes(role as ProviderRole)) {
        throw new MemoryError('INVALID', 'Undeclared provider role "' + role + '"');
      }
    }
    const key = scopeKey(scope);
    const registrations = this.scopes.get(key) ?? new Map<string, Registration>();
    if (registrations.has(manifest.id)) throw new MemoryError('CONFLICT', 'Provider "' + manifest.id + '" is already registered in this scope');
    for (const role of ['storage', 'sharingPolicy'] as const) {
      if (manifest.roles.includes(role) && [...registrations.values()].some(entry => entry.manifest.roles.includes(role))) {
        throw new MemoryError('CONFLICT', role === 'storage'
          ? 'Scope already has an authoritative storage provider' : 'Scope already has a sharing policy provider');
      }
    }
    for (const [id, range] of Object.entries(manifest.dependencies)) {
      const dependency = registrations.get(id);
      if (!dependency || !this.enabled(registrations, dependency) || !semver.satisfies(dependency.manifest.version, range)) {
        throw new MemoryError('PROVIDER_UNAVAILABLE', 'Dependency "' + id + '" requires an enabled provider matching ' + range);
      }
    }
    registrations.set(manifest.id, { manifest, providers: { ...providers }, disabledRoles: new Set() });
    this.scopes.set(key, registrations);
    return manifestSchema.parse(manifest);
  }

  onDisable(listener: (scope: Scope, id: string) => void): () => void {
    this.disableListeners.add(listener);
    return () => { this.disableListeners.delete(listener); };
  }

  disable(scope: Scope, id: string): void {
    const validated = scopeSchema.parse(scope);
    const registrations = this.scopes.get(scopeKey(validated));
    if (!registrations?.delete(id)) return;
    this.invalidateDependents(validated, id);
  }

  private invalidateDependents(scope: Scope, id: string): void {
    for (const listener of this.disableListeners) listener(scope, id);
    const registrations = this.scopes.get(scopeKey(scope));
    for (const entry of [...(registrations?.values() ?? [])]) {
      if (Object.hasOwn(entry.manifest.dependencies, id)) this.disable(scope, entry.manifest.id);
    }
  }

  private enabled(registrations: Map<string, Registration>, entry: Registration): boolean {
    return entry.disabledRoles.size === 0 && Object.entries(entry.manifest.dependencies).every(([id, range]) => {
      const dependency = registrations.get(id);
      return dependency !== undefined && semver.satisfies(dependency.manifest.version, range)
        && this.enabled(registrations, dependency);
    });
  }

  /** Registered, enabled provider and declared event versions for this exact scope. */
  subscriptionManifest(scope: Scope, id: string): Manifest | undefined {
    const registrations = this.scopes.get(scopeKey(scope));
    const entry = registrations?.get(id);
    return registrations && entry && this.enabled(registrations, entry) ? manifestSchema.parse(entry.manifest) : undefined;
  }

  private entries(scope: Scope, role: ProviderRole): Registration[] {
    return [...(this.scopes.get(scopeKey(scope))?.values() ?? [])]
      .filter(entry => entry.manifest.roles.includes(role) && !entry.disabledRoles.has(role));
  }

  private async available(scope: Scope, entry: Registration, role: ProviderRole): Promise<boolean> {
    try {
      const registrations = this.scopes.get(scopeKey(scope));
      if (registrations?.get(entry.manifest.id) !== entry || entry.disabledRoles.has(role)) return false;
      for (const [id, range] of Object.entries(entry.manifest.dependencies)) {
        const dependency = registrations.get(id);
        if (!dependency || !this.enabled(registrations, dependency) || !semver.satisfies(dependency.manifest.version, range)) return false;
        for (const dependencyRole of dependency.manifest.roles) {
          if (!await this.available(scope, dependency, dependencyRole)) return false;
        }
      }
      const provider = entry.providers[role];
      return provider !== undefined && (await provider.isAvailable?.(scopeSchema.parse(scope)) ?? true)
        && registrations.get(entry.manifest.id) === entry;
    } catch {
      return false;
    }
  }

  private provides(entry: Registration, role: ProviderRole, capability: string): boolean {
    return entry.manifest.providedCapabilities?.[role]?.includes(capability) ?? false;
  }

  private async checkRequired(scope: Scope, role: ProviderRole): Promise<void> {
    const entries = this.entries(scope, role);
    const capabilities = this.requiredCapabilities(scope, role);
    if (capabilities.length === 0) {
      for (const entry of entries) {
        if (await this.available(scope, entry, role)) return;
      }
      throw unavailable(role);
    }
    for (const capability of capabilities) {
      let found = false;
      for (const entry of entries) {
        if (this.provides(entry, role, capability) && await this.available(scope, entry, role)) {
          found = true;
          break;
        }
      }
      if (!found) throw unavailable(role, capability);
    }
  }

  /** Preflight the providers needed by an operation before its callback executes. */
  async runOperation<T>(scope: Scope, operation: MemoryOperation, execute: () => Promise<T>): Promise<T> {
    const config = this.configuration(scope);
    const roles = new Set([...requiredRoles[operation], ...Object.keys(config.requiredCapabilities ?? {}).filter(role => config.requiredCapabilities?.[role as ProviderRole]?.length) as ProviderRole[]]);
    for (const role of roles) await this.checkRequired(scope, role);
    if (config.credentialsExist && (operation === 'recall' || operation === 'capture' || operation === 'correct')) {
      await this.checkRequired(scope, 'credentials');
    }
    if (config.sharingEnabled) await this.checkRequired(scope, 'sharingPolicy');
    if (config.decisionsExist && (operation === 'capture' || operation === 'correct')) {
      await this.checkRequired(scope, 'decisionReview');
    }
    return execute();
  }

  /** Resolve a single role for an operation. Callers can select among multiple providers by ID. */
  async runRequired<Role extends ProviderRole, T>(
    scope: Scope, role: Role, execute: (provider: ProviderMap[Role]) => Promise<T>, id?: string,
  ): Promise<T> {
    const entries = this.entries(scope, role).filter(entry => id === undefined || entry.manifest.id === id);
    if (entries.length === 0) throw unavailable(role, id);
    if (entries.length !== 1) throw new MemoryError('CONFLICT', 'Multiple ' + role + ' providers; select a provider ID');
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

  /** Merge matches from the host-required capabilities and optional retrieval providers. */
  async retrieve(context: OperationContext, query: RetrievalQuery): Promise<RetrievalMatch[]> {
    const scope = scopeSchema.parse(context.scope);
    await this.checkRequired(scope, 'retrieval');
    const matches: RetrievalMatch[] = [];
    const capabilities = this.requiredCapabilities(scope, 'retrieval');
    const fulfilled = new Set<string>();
    const failures = new Map<string, MemoryError>();
    const retrievers = this.entries(scope, 'retrieval');
    const required = (entry: Registration) => capabilities.filter(cap => this.provides(entry, 'retrieval', cap));
    const run = async (entry: Registration) => {
      const provided = required(entry);
      try {
        if (!await this.available(scope, entry, 'retrieval')) throw unavailable('retrieval', entry.manifest.id);
        matches.push(...await entry.providers.retrieval!.retrieve({ ...context, scope }, query));
        for (const capability of provided) fulfilled.add(capability);
      } catch (error) {
        for (const capability of provided) {
          failures.set(capability, error instanceof MemoryError ? error : unavailable('retrieval', entry.manifest.id));
        }
        if (provided.length === 0) {
          entry.disabledRoles.add('retrieval');
          this.invalidateDependents(scope, entry.manifest.id);
        }
      }
    };
    for (const entry of retrievers.filter(entry => required(entry).length > 0)) await run(entry);
    for (const capability of capabilities) {
      if (!fulfilled.has(capability)) throw failures.get(capability) ?? unavailable('retrieval', capability);
    }
    for (const entry of retrievers.filter(entry => required(entry).length === 0)) await run(entry);
    return matches;
  }
}