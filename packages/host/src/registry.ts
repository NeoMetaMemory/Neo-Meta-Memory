import { createHash, randomUUID } from 'node:crypto';
import semver from 'semver';
import {
  asOfSchema, assignmentSchema, availabilityResultSchema, captureInputSchema, claimVerdictSchema, credentialExecutorResultSchema,
  decisionInputSchema, evidenceRefSchema, idSchema, manifestSchema, MemoryError, providerResultSchemas,
  retrievalQuerySchema, reviewActionSchema, reviewFilterSchema, scopeSchema, sourceRevisionSchema, workInputSchema,
} from '@nmm/contracts';
import type {
  ActiveClaim, AsOf, Assignment, CaptureInput, CaptureResult, Claim, ClaimVerdict, CredentialExecutor, Decision, DecisionInput, Event,
  EvidenceRef, HandoffResult, Manifest, OperationContext, PendingPremiseNotice, ProviderBindings, ProviderMap, ProviderRole,
  RecallResult, RetrievalMatch, RetrievalQuery, Review, ReviewAction, ReviewFilter, Scope, SourceRevision, WorkInput, WorkLogEntry,
} from '@nmm/contracts';

export const HOST_API_VERSION = '0.2.0';

interface Registration {
  readonly scope: Scope;
  readonly scopeKey: string;
  manifest: Manifest;
  executor?: CredentialExecutor;
  providers: ProviderBindings;
  disabledRoles: Set<ProviderRole>;
}

function resultSchemas(role: ProviderRole): Readonly<Record<string, { parse(value: unknown): unknown }>> {
  return providerResultSchemas[role];
}

export type MemoryOperation = 'capture' | 'recall' | 'cite' | 'readClaimLineage' | 'recordWork' | 'correct'
  | 'recordDecision' | 'handoff' | 'listReviews' | 'listPendingPremises' | 'updateReview' | 'confirmClaim';

const requiredRoles: Record<MemoryOperation, readonly ProviderRole[]> = {
  capture: ['storage', 'capture', 'secretScanner'],
  recall: ['storage', 'retrieval'],
  cite: ['storage'],
  readClaimLineage: ['storage'],
  recordWork: ['storage', 'handoff'],
  correct: ['storage', 'capture', 'secretScanner'],
  recordDecision: ['storage', 'decisionReview'],
  handoff: ['storage', 'handoff'],
  listReviews: ['storage', 'decisionReview'],
  listPendingPremises: ['storage', 'decisionReview'],
  updateReview: ['storage', 'decisionReview'],
  confirmClaim: ['storage', 'decisionReview'],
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

export interface TrustedProvider {
  packageName: string;
  approvedCapabilities?: Partial<Record<ProviderRole, readonly string[]>>;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function snapshot<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}

function bindingContext(entry: Registration, context: OperationContext): OperationContext {
  if (scopeKey(context.scope) !== entry.scopeKey) throw new MemoryError('INVALID', 'Context scope does not match provider binding');
  return deepFreeze({ assignment: structuredClone(context.assignment), scope: structuredClone(entry.scope) });
}

/** True when `record` is the requested scope or lies inside it (company contains teams contain projects). */
function scopeWithin(record: Scope, requested: Scope): boolean {
  if (record.companyId !== requested.companyId) return false;
  if (requested.level === 'company') return true;
  if (record.level === 'company' || record.teamId !== requested.teamId) return false;
  if (requested.level === 'team') return true;
  return record.level === 'project' && record.projectId === requested.projectId;
}

/**
 * Defense in depth: a provider that returns a record outside the verified scope is treated as unavailable,
 * so no caller can receive it even if the provider ignores the scope on its context.
 */
function requireWithinScope(requested: Scope, records: Iterable<{ readonly scope: Scope }>): void {
  for (const record of records) {
    if (!scopeWithin(record.scope, requested)) {
      throw new MemoryError('PROVIDER_UNAVAILABLE', 'Provider returned a record outside the verified scope');
    }
  }
}

function authorizeContext(
  context: OperationContext,
  operation: Assignment['operations'][number],
  allowReadScopes = false,
): { grant: Assignment; scope: Scope; requestContext: OperationContext } {
  const assignment = assignmentSchema.safeParse(context.assignment);
  const selected = scopeSchema.safeParse(context.scope);
  if (!assignment.success || !selected.success) throw new MemoryError('NOT_FOUND');
  const grant = assignment.data;
  const project: Scope = { level: 'project', companyId: grant.companyId, teamId: grant.teamId, projectId: grant.projectId };
  const target = selected.data;
  const allowedScopes = allowReadScopes ? [project, ...(grant.readScopes ?? [])] : [project];
  if (!grant.operations.includes(operation) || !allowedScopes.some(allowed => scopeKey(allowed) === scopeKey(target))) {
    throw new MemoryError('NOT_FOUND');
  }
  return { grant, scope: target, requestContext: snapshot({ assignment: grant, scope: target }) };
}

function assertReadGrant(context: OperationContext): Scope {
  const selected = scopeSchema.parse(context.scope);
  const grant = assignmentSchema.parse(context.assignment);
  if (selected.companyId !== grant.companyId || !grant.operations.includes('read')) {
    throw new MemoryError('NOT_FOUND');
  }
  const project: Scope = {
    level: 'project',
    companyId: grant.companyId,
    teamId: grant.teamId,
    projectId: grant.projectId,
  };
  const readScopes = [project, ...(grant.readScopes ?? [])];
  if (!readScopes.some(allowed => scopeKey(allowed) === scopeKey(selected))) {
    throw new MemoryError('NOT_FOUND');
  }
  return selected;
}

/** Private host composition settings; never sourced from a capture request. */
export interface CaptureTrust {
  readonly capability: object;
  readonly deterministicProvider: ProviderMap['capture'];
  readonly storage: ProviderMap['storage'];
  readonly systemOfRecordKinds: (companyId: string) => readonly string[];
  readonly ingestionRoles: (companyId: string) => readonly string[];
  readonly now?: (() => string) | undefined;
  readonly afterCapture?: (context: OperationContext, ref: { id: string; revision: number }) => Promise<void>;
}

export class ProviderRegistry {
  readonly #captureTrust: CaptureTrust | undefined;
  private readonly scopes = new Map<string, Map<string, Registration>>();
  private readonly trusted: ReadonlyMap<string, TrustedProvider>;
  private readonly configurations = new Map<string, ScopeConfiguration>();
  // M2 will replace this in-memory reconciliation marker with a durable outbox consumer.
  private readonly pendingReviewReconciliation = new Set<string>();
  private readonly disableListeners = new Set<(scope: Scope, id: string) => void>();

  constructor(
    trustedProviders: Readonly<Record<string, string | TrustedProvider>> = {},
    readonly hostApiVersion = HOST_API_VERSION,
    private readonly reportDisableError: (error: unknown, scope: Scope, id: string) => void =
      (_error, _scope, id) => console.error('Provider disable listener failed for "' + id + '"'),
    captureTrust?: CaptureTrust,
  ) {
    this.#captureTrust = captureTrust && Object.freeze({ ...captureTrust });
    this.trusted = new Map(Object.entries(trustedProviders).map(([id, trust]) =>
      [id, typeof trust === 'string' ? { packageName: trust } : structuredClone(trust)]));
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
    if (!manifest.firstParty || !this.trusted.has(manifest.id) || this.trusted.get(manifest.id)?.packageName !== packageName) {
      throw new MemoryError('INVALID', 'Provider "' + manifest.id + '" must be first-party until M4');
    }
    for (const [id, range] of Object.entries(manifest.dependencies)) {
      if (!validRange(range)) throw new MemoryError('INVALID', 'Invalid dependency range for "' + id + '"');
    }
    for (const role of manifest.roles) {
      const provider = providers[role];
      if (!provider) throw new MemoryError('INVALID', 'Missing implementation for role "' + role + '"');
      for (const method of Object.keys(resultSchemas(role))) {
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
    const bindingScope = deepFreeze(scopeSchema.parse(scope));
    const key = scopeKey(bindingScope);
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
    const credentials = providers.credentials;
    const useCredential = credentials && Reflect.get(credentials, 'useCredential');
    const executor = typeof useCredential === 'function'
      ? Object.freeze({ useCredential: useCredential.bind(credentials) }) as CredentialExecutor : undefined;
    registrations.set(manifest.id, {
      scope: bindingScope, scopeKey: key, manifest, providers: { ...providers }, disabledRoles: new Set(),
      ...(executor ? { executor } : {}),
    });
    this.scopes.set(key, registrations);
    return manifestSchema.parse(manifest);
  }

  onDisable(listener: (scope: Scope, id: string) => void): () => void {
    this.disableListeners.add(listener);
    return () => { this.disableListeners.delete(listener); };
  }

  disable(scope: Scope, id: string): void {
    const entry = this.scopes.get(scopeKey(scope))?.get(id);
    if (entry) this.invalidate(entry, true);
  }

  private invalidate(entry: Registration, remove: boolean): void {
    const registrations = this.scopes.get(entry.scopeKey);
    if (!registrations || registrations.get(entry.manifest.id) !== entry) return;
    const affected: Registration[] = [entry];
    if (remove) registrations.delete(entry.manifest.id);
    for (const invalid of affected) {
      for (const dependent of registrations.values()) {
        if (Object.hasOwn(dependent.manifest.dependencies, invalid.manifest.id)) {
          registrations.delete(dependent.manifest.id);
          affected.push(dependent);
        }
      }
    }
    // Finish removing the entire dependency chain before invoking outside code.
    for (const invalid of affected) {
      for (const listener of [...this.disableListeners]) {
        try {
          listener(deepFreeze(structuredClone(invalid.scope)), invalid.manifest.id);
        } catch (error) {
          try {
            this.reportDisableError(error, structuredClone(invalid.scope), invalid.manifest.id);
          } catch {
            console.error('Provider disable error reporter failed');
          }
        }
      }
    }
  }

  private current(entry: Registration, role?: ProviderRole): boolean {
    const registrations = this.scopes.get(entry.scopeKey);
    return registrations?.get(entry.manifest.id) === entry && this.enabled(registrations, entry, role);
  }

  private enabled(registrations: Map<string, Registration>, entry: Registration, role?: ProviderRole): boolean {
    return (role === undefined ? entry.disabledRoles.size === 0 : !entry.disabledRoles.has(role)) && Object.entries(entry.manifest.dependencies).every(([id, range]) => {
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

  private async available(entry: Registration, role: ProviderRole): Promise<boolean> {
    try {
      const registrations = this.scopes.get(entry.scopeKey);
      if (!registrations || !this.current(entry, role)) return false;
      for (const id of Object.keys(entry.manifest.dependencies)) {
        const dependency = registrations.get(id);
        if (!dependency) return false;
        for (const dependencyRole of dependency.manifest.roles) {
          if (!await this.available(dependency, dependencyRole)) return false;
        }
      }
      const provider = entry.providers[role];
      if (!provider || !this.current(entry, role)) return false;
      const check = provider.isAvailable;
      if (!this.current(entry, role)) return false;
      return (check === undefined || availabilityResultSchema.parse(await check.call(provider, snapshot(entry.scope))))
        && this.current(entry, role);
    } catch {
      return false;
    }
  }

  /** Check live availability of every declared role and its dependencies before delivering an event. */
  async subscriptionAvailable(scope: Scope, id: string): Promise<boolean> {
    const entry = this.scopes.get(scopeKey(scope))?.get(id);
    if (!entry) return false;
    for (const role of entry.manifest.roles) {
      if (!await this.available(entry, role)) return false;
    }
    return this.current(entry);
  }

  private provides(entry: Registration, role: ProviderRole, capability: string): boolean {
    return (this.trusted.get(entry.manifest.id)?.approvedCapabilities?.[role]?.includes(capability) ?? false)
      && (entry.manifest.providedCapabilities?.[role]?.includes(capability) ?? false);
  }

  private async invoke<T>(entry: Registration, role: ProviderRole, execute: () => unknown,
    schema: { parse(value: unknown): T }): Promise<T> {
    try {
      if (!await this.available(entry, role) || !this.current(entry, role)) throw unavailable(role, entry.manifest.id);
      const raw = await execute();
      let result: T;
      try {
        result = schema.parse(raw);
      } catch {
        throw unavailable(role, entry.manifest.id);
      }
      if (!await this.available(entry, role) || !this.current(entry, role)) throw unavailable(role, entry.manifest.id);
      return result;
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw unavailable(role, entry.manifest.id);
    }
  }

  private facade<Role extends ProviderRole>(entry: Registration, role: Role): ProviderMap[Role] {
    try {
      const provider = entry.providers[role]!;
      const facade: Record<string, unknown> = Object.create(null);
      for (const [method, schema] of Object.entries(resultSchemas(role))) {
        const implementation = (Reflect.get(provider, method) as (...args: unknown[]) => unknown).bind(provider);
        facade[method] = async (context: OperationContext, ...args: unknown[]) => {
          if (role === 'storage' && method === 'readClaimLineage') {
            assertReadGrant(context);
          }
          const boundContext = bindingContext(entry, context);
          const inputs = snapshot(args);
          const result = await this.invoke(entry, role, () => implementation(boundContext, ...inputs), schema);
          if (role === 'storage' && ['readClaimLineage', 'queryClaims', 'listSources', 'listDecisions', 'listWorkLog', 'readHandoffReviews', 'listReviews'].includes(method)) {
            const records = result as { scope: Scope }[];
            if (records.some(record => scopeKey(record.scope) !== entry.scopeKey)) {
              throw unavailable(role, entry.manifest.id);
            }
            return structuredClone(records);
          }
          if (role === 'storage' && (method === 'readDecisionForReview' || method === 'confirmClaim') && scopeKey((result as { scope: Scope }).scope) !== entry.scopeKey) {
            throw unavailable(role, entry.manifest.id);
          }
          return result;
        };
      }
      if (provider.isAvailable) {
        facade.isAvailable = (scope: Scope) => scopeKey(scope) === entry.scopeKey && this.available(entry, role);
      }
      return Object.freeze(facade) as unknown as ProviderMap[Role];
    } catch {
      throw unavailable(role, entry.manifest.id);
    }
  }

  private async checkRequired(scope: Scope, role: ProviderRole): Promise<void> {
    const entries = this.entries(scope, role);
    const capabilities = this.requiredCapabilities(scope, role);
    if (capabilities.length === 0) {
      for (const entry of entries) {
        if (await this.available(entry, role)) return;
      }
      throw unavailable(role);
    }
    for (const capability of capabilities) {
      let found = false;
      for (const entry of entries) {
        if (this.provides(entry, role, capability) && await this.available(entry, role)) {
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
    if (!await this.available(entry, role)) throw unavailable(role, entry.manifest.id);
    try {
      const provider = this.facade(entry, role);
      return await execute(provider);
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw unavailable(role, entry.manifest.id);
    }
  }

  private async reconcileAfterCapture(context: OperationContext, ref: { id: string; revision: number }): Promise<void> {
    const key = scopeKey(context.scope);
    try {
      // Every successful capture, correction and receipt reconciles the scope, including pending failures.
      await this.#captureTrust?.afterCapture?.(context, ref);
      this.pendingReviewReconciliation.delete(key);
    } catch {
      this.pendingReviewReconciliation.add(key);
      console.error('Post-capture review reconciliation failed; retry pending');
    }
  }

  /** The context is constructed by the host after verifying the signed assignment. */
  async capture(context: OperationContext, input: CaptureInput): Promise<CaptureResult> {
    const assignment = assignmentSchema.safeParse(context.assignment);
    const selected = scopeSchema.safeParse(context.scope);
    if (!assignment.success || !selected.success) throw new MemoryError('NOT_FOUND');
    const grant = assignment.data;
    const scope: Scope = { level: 'project', companyId: grant.companyId, teamId: grant.teamId, projectId: grant.projectId };
    // A correction needs only `correct`; a first capture needs only `capture`. Decide before validating the body.
    const correcting = typeof input === 'object' && input !== null && Reflect.get(input, 'previous') !== undefined;
    if (!grant.operations.includes(correcting ? 'correct' : 'capture') || scopeKey(selected.data) !== scopeKey(scope)) {
      throw new MemoryError('NOT_FOUND');
    }
    const requestContext = snapshot({ assignment: grant, scope });
    const parsed = captureInputSchema.safeParse(input);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid capture input');
    const request = snapshot(parsed.data);
    if ((request.previous !== undefined) !== correcting) throw new MemoryError('INVALID', 'Invalid capture input');
    return this.runOperation(scope, request.previous ? 'correct' : 'capture', async () => {
      const sanitized = await this.runRequired(scope, 'secretScanner', async scanner => {
        // Scan metadata as well as source content. The request key is hashed by storage.
        await scanner.scan(requestContext, { sourceKind: request.sourceKind,
          payload: { requestKey: request.requestKey, subject: grant.subject } });
        return scanner.scan(requestContext, { sourceKind: request.sourceKind, payload: request.payload });
      });
      if (sanitized.payload === undefined || sanitized.attachment !== undefined) {
        throw new MemoryError('INVALID', 'Invalid sanitized capture input');
      }
      const author = { kind: (['human', 'person'].includes(grant.role) ? 'person' : 'agent') as 'person' | 'agent',
        subject: grant.subject, assignmentId: grant.id };
      const source = sourceRevisionSchema.parse({
        id: request.previous?.id ?? randomUUID(), scope, revision: (request.previous?.revision ?? 0) + 1,
        ...(request.previous ? { predecessor: request.previous } : {}),
        recordedAt: this.#captureTrust?.now?.() ?? new Date().toISOString(), author, sourceKind: sanitized.sourceKind,
        payload: sanitized.payload, hash: createHash('sha256').update(JSON.stringify(sanitized.payload)).digest('hex'),
      });
      const receipt = await this.runRequired(scope, 'storage', storage => storage.findCaptureReceipt(requestContext, request, source));
      if (receipt) {
        await this.reconcileAfterCapture(requestContext, receipt);
        return { ref: receipt, status: request.previous ? 'corrected' : 'captured' };
      }
      const captureEntries = this.entries(scope, 'capture');
      if (captureEntries.length !== 1) {
        if (captureEntries.length > 1) throw new MemoryError('CONFLICT', 'Multiple capture providers; select a provider ID');
        throw unavailable('capture');
      }
      const captureEntry = captureEntries[0]!;
      const deterministic = captureEntry.providers.capture === this.#captureTrust?.deterministicProvider;
      const drafts = await this.facade(captureEntry, 'capture').extract(requestContext, source);
      // System confirmation is a capture authority: a correct-only assignment keeps its claims proposed.
      const eligible = deterministic && grant.operations.includes('capture') && source.sourceKind !== 'agent-note' &&
        this.#captureTrust?.systemOfRecordKinds(scope.companyId).includes(source.sourceKind) &&
        this.#captureTrust.ingestionRoles(scope.companyId).includes(grant.role) &&
        source.payload !== null && typeof source.payload === 'object' && !Array.isArray(source.payload) &&
        source.payload.format === 'campaign-report';
      const claims: ActiveClaim[] = drafts.map(draft => {
        const confirmed = eligible && draft.type === 'outcome';
        return { ...draft, id: randomUUID(), revision: 1, conflicted: false,
          author: confirmed ? { ...author, kind: 'system' } : author,
          trustStatus: confirmed ? 'confirmed' : 'proposed' };
      });
      const event: Event = { id: randomUUID(), scope, type: request.previous ? 'source.corrected' : 'source.captured',
        version: 1, recordRef: { id: source.id, revision: source.revision } };
      const saved = await this.#writeCapture(requestContext, source, event, request, claims,
        claims.some(claim => claim.author.kind === 'system') ? this.#captureTrust?.capability : undefined);
      const ref = { id: saved.id, revision: saved.revision };
      await this.reconcileAfterCapture(requestContext, ref);
      return { ref, status: request.previous ? 'corrected' : 'captured' };
    });
  }

  /** The normal provider facade clones all arguments, so it cannot transmit the identity token. */
  async #writeCapture(context: OperationContext, source: SourceRevision, event: Event,
    request: CaptureInput, claims: readonly ActiveClaim[], capability: object | undefined): Promise<SourceRevision> {
    const entries = this.entries(context.scope, 'storage');
    if (entries.length !== 1) throw unavailable('storage');
    const entry = entries[0]!;
    const storage = entry.providers.storage!;
    if (capability !== undefined && storage !== this.#captureTrust?.storage) throw unavailable('storage');
    const bound = bindingContext(entry, context);
    const [record, outbox, active] = snapshot([source, event, claims] as const);
    return this.invoke(entry, 'storage', () => request.previous
      ? storage.correct(bound, request.previous.revision, record, outbox, active, request.requestKey, capability, request)
      : storage.capture(bound, record, outbox, request.requestKey, active, capability, request), sourceRevisionSchema);
  }

  /** Host-only executor entry point. The agent role facade never exposes this binding. */
  async runCredentialExecutor(
    scope: Scope, assignment: Assignment, handle: string, tool: string, action: string, id?: string,
  ): Promise<string | void> {
    const grant = snapshot(assignmentSchema.parse(assignment));
    const binding = scopeSchema.parse(scope);
    if (binding.companyId !== grant.companyId ||
      (binding.level !== 'company' && binding.teamId !== grant.teamId) ||
      (binding.level === 'project' && binding.projectId !== grant.projectId) ||
      !grant.operations.includes('use_credential')) {
      throw new MemoryError('NOT_FOUND');
    }
    const entries = this.entries(binding, 'credentials').filter(entry => entry.executor && (id === undefined || entry.manifest.id === id));
    if (entries.length !== 1) {
      if (entries.length > 1) throw new MemoryError('CONFLICT', 'Multiple credential executors; select a provider ID');
      throw unavailable('credentials', id);
    }
    const entry = entries[0]!;
    return this.invoke(entry, 'credentials',
      () => entry.executor!.useCredential(grant, handle, tool, action), credentialExecutorResultSchema);
  }

  /** Merge matches from the host-required capabilities and optional retrieval providers. */
  async retrieve(context: OperationContext, query: RetrievalQuery): Promise<RetrievalMatch[]> {
    const scope = deepFreeze(scopeSchema.parse(context.scope));
    const request = deepFreeze({ assignment: structuredClone(context.assignment), scope });
    const retrievalQuery = snapshot(query);
    await this.checkRequired(scope, 'retrieval');
    const contributions = new Map<Registration, RetrievalMatch[]>();
    const capabilities = this.requiredCapabilities(scope, 'retrieval');
    const failures = new Map<string, MemoryError>();
    const retrievers = this.entries(scope, 'retrieval');
    const required = (entry: Registration) => capabilities.filter(cap => this.provides(entry, 'retrieval', cap));
    const run = async (entry: Registration) => {
      const provided = required(entry);
      try {
        const provider = this.facade(entry, 'retrieval');
        const matches = await provider.retrieve(request, retrievalQuery);
        contributions.set(entry, matches);
      } catch (error) {
        for (const capability of provided) {
          failures.set(capability, error instanceof MemoryError ? error : unavailable('retrieval', entry.manifest.id));
        }
        if (provided.length === 0 && this.current(entry, 'retrieval')) {
          entry.disabledRoles.add('retrieval');
          this.invalidate(entry, false);
        }
      }
    };
    const checkedMatches = () => {
      const enabled = [...contributions].filter(([entry]) => this.current(entry, 'retrieval'));
      for (const capability of capabilities) {
        if (!enabled.some(([entry]) => this.provides(entry, 'retrieval', capability))) {
          throw failures.get(capability) ?? unavailable('retrieval', capability);
        }
      }
      return enabled.flatMap(([, matches]) => matches);
    };
    for (const entry of retrievers.filter(entry => required(entry).length > 0)) await run(entry);
    checkedMatches();
    for (const entry of retrievers.filter(entry => required(entry).length === 0)) await run(entry);
    return checkedMatches();
  }

  async cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision> {
    const { scope, requestContext } = authorizeContext(context, 'read', true);
    const ref = evidenceRefSchema.safeParse(evidenceRef);
    if (!ref.success) throw new MemoryError('INVALID', 'Invalid evidence reference');
    const parsedAsOf = asOf === undefined ? undefined : asOfSchema.safeParse(asOf);
    if (parsedAsOf && !parsedAsOf.success) throw new MemoryError('INVALID', 'Invalid asOf filter');
    const cleanAsOf: AsOf | undefined = parsedAsOf?.success
      ? {
          ...(parsedAsOf.data.validPeriod !== undefined ? { validPeriod: parsedAsOf.data.validPeriod } : {}),
          ...(parsedAsOf.data.recordedAt !== undefined ? { recordedAt: parsedAsOf.data.recordedAt } : {}),
        }
      : undefined;
    return this.runOperation(scope, 'cite', async () => {
      const source = await this.runRequired(scope, 'storage', storage => storage.cite(requestContext, snapshot(ref.data), cleanAsOf));
      requireWithinScope(scope, [source]);
      return source;
    });
  }

  async recall(context: OperationContext, query: RetrievalQuery): Promise<RecallResult> {
    const { grant, scope, requestContext } = authorizeContext(context, 'read', true);
    const parsed = retrievalQuerySchema.safeParse(query);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid recall query');
    const tokenBudget = Math.min(parsed.data.tokenBudget, grant.tokenBudget);
    return this.runOperation(scope, 'recall', async () => {
      const matches = await this.retrieve(requestContext, { task: parsed.data.task, tokenBudget });
      const result = await this.runRequired(scope, 'wiki', wiki => wiki.recall(requestContext, matches, tokenBudget));
      requireWithinScope(scope, [...result.cards.flatMap(card => card.claims), ...result.credentials]);
      return result;
    });
  }

  async recordWork(context: OperationContext, projectId: string, entry: WorkInput): Promise<WorkLogEntry> {
    const { grant, scope, requestContext } = authorizeContext(context, 'record_work', false);
    const parsedProject = idSchema.safeParse(projectId);
    const parsedEntry = workInputSchema.safeParse(entry);
    if (!parsedProject.success || !parsedEntry.success) throw new MemoryError('INVALID', 'Invalid work log entry');
    if (parsedProject.data !== grant.projectId) throw new MemoryError('NOT_FOUND');
    return this.runOperation(scope, 'recordWork', async () => {
      const saved = await this.runRequired(scope, 'handoff', handoff => handoff.recordWork(requestContext, parsedProject.data, snapshot(parsedEntry.data)));
      requireWithinScope(scope, [saved]);
      return saved;
    });
  }

  async handoff(context: OperationContext, projectId: string): Promise<HandoffResult> {
    const { scope, requestContext } = authorizeContext(context, 'read', true);
    const parsedProject = idSchema.safeParse(projectId);
    if (!parsedProject.success) throw new MemoryError('INVALID', 'Invalid project identifier');
    if (scope.level === 'project' && parsedProject.data !== scope.projectId) throw new MemoryError('NOT_FOUND');
    return this.runOperation(scope, 'handoff', async () => {
      const result = await this.runRequired(scope, 'handoff', handoff => handoff.handoff(requestContext, parsedProject.data));
      requireWithinScope(scope, [
        ...result.decisions, ...result.workLog,
        ...result.openReviews.filter(review => 'scope' in review),
        ...(result.recentChanges ?? []),
      ]);
      return result;
    });
  }

  async recordDecision(context: OperationContext, decision: DecisionInput): Promise<Decision> {
    const { scope, requestContext } = authorizeContext(context, 'decide', false);
    const parsed = decisionInputSchema.safeParse(decision);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid decision input');
    const cleanDecision: DecisionInput = {
      owner: parsed.data.owner,
      evidenceRefs: parsed.data.evidenceRefs,
      alternatives: parsed.data.alternatives,
      action: parsed.data.action,
      ...(parsed.data.condition !== undefined ? { condition: parsed.data.condition } : {}),
    };
    return this.runOperation(scope, 'recordDecision', async () => {
      const saved = await this.runRequired(scope, 'decisionReview', dr => dr.recordDecision(requestContext, snapshot(cleanDecision)));
      requireWithinScope(scope, [saved]);
      return saved;
    });
  }

  async listReviews(context: OperationContext, filter: ReviewFilter = {}): Promise<Review[]> {
    // Listing reviews is a review operation. Its grants never extend to read-only scopes.
    const { scope, requestContext } = authorizeContext(context, 'review', false);
    const parsed = reviewFilterSchema.safeParse(filter);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid review filter');
    const cleanFilter: ReviewFilter = {
      ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
      ...(parsed.data.owner !== undefined ? { owner: parsed.data.owner } : {}),
      ...(parsed.data.escalationLevel !== undefined ? { escalationLevel: parsed.data.escalationLevel } : {}),
    };
    return this.runOperation(scope, 'listReviews', async () => {
      const reviews = await this.runRequired(scope, 'decisionReview', dr => dr.listReviews(requestContext, snapshot(cleanFilter)));
      requireWithinScope(scope, reviews);
      return reviews;
    });
  }

  async listPendingPremises(context: OperationContext, filter: ReviewFilter = {}): Promise<PendingPremiseNotice[]> {
    const { scope, requestContext } = authorizeContext(context, 'review', false);
    const parsed = reviewFilterSchema.safeParse(filter);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid review filter');
    const cleanFilter: ReviewFilter = {
      ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
      ...(parsed.data.owner !== undefined ? { owner: parsed.data.owner } : {}),
      ...(parsed.data.escalationLevel !== undefined ? { escalationLevel: parsed.data.escalationLevel } : {}),
    };
    return this.runOperation(scope, 'listPendingPremises', async () => {
      const premises = await this.runRequired(scope, 'decisionReview', dr => dr.listPendingPremises(requestContext, snapshot(cleanFilter)));
      requireWithinScope(scope, premises);
      return premises;
    });
  }

  async updateReview(context: OperationContext, reviewId: string, action: ReviewAction): Promise<Review> {
    const { scope, requestContext } = authorizeContext(context, 'review', false);
    const parsedId = idSchema.safeParse(reviewId);
    const parsedAction = reviewActionSchema.safeParse(action);
    if (!parsedId.success || !parsedAction.success) throw new MemoryError('INVALID', 'Invalid review update');
    return this.runOperation(scope, 'updateReview', async () => {
      const review = await this.runRequired(scope, 'decisionReview', dr => dr.updateReview(requestContext, parsedId.data, snapshot(parsedAction.data)));
      requireWithinScope(scope, [review]);
      return review;
    });
  }

  async confirmClaim(context: OperationContext, claimId: string, verdict: ClaimVerdict): Promise<ActiveClaim> {
    const { scope, requestContext } = authorizeContext(context, 'review', false);
    // Only a person confirms; anyone else gets the missing-claim answer before the input is looked at.
    if (!['human', 'person'].includes(context.assignment.role)) throw new MemoryError('NOT_FOUND');
    const parsedId = idSchema.safeParse(claimId);
    const parsedVerdict = claimVerdictSchema.safeParse(verdict);
    if (!parsedId.success || !parsedVerdict.success) throw new MemoryError('INVALID', 'Invalid claim confirmation');
    return this.runOperation(scope, 'confirmClaim', async () => {
      const claim = await this.runRequired(scope, 'decisionReview', dr => dr.confirmClaim(requestContext, parsedId.data, parsedVerdict.data));
      requireWithinScope(scope, [claim]);
      return claim;
    });
  }

  /** Read scoped claim lineage through the storage provider with grant, schema, and scope checks. */
  async readClaimLineage(context: OperationContext): Promise<Claim[]> {
    const { scope, requestContext } = authorizeContext(context, 'read', true);
    return this.runOperation(scope, 'readClaimLineage', async () => {
      const claims = await this.runRequired(scope, 'storage', provider => provider.readClaimLineage(requestContext));
      requireWithinScope(scope, claims);
      return claims;
    });
  }
}
