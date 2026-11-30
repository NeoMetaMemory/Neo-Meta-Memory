import { eventSchema, idSchema, MemoryError, scopeSchema, voidResultSchema } from '@nmm/contracts';
import type { DurableOutboxConsumer, OutboxLease, Event, EventSubscriber, Scope, SubscriberCheckpoint } from '@nmm/contracts';
import { ProviderRegistry, scopeKey } from './registry.js';

function checkpointKey(subscriberId: string, eventId: string, scope: Scope): string {
  return JSON.stringify([subscriberId, idSchema.parse(eventId), scopeKey(scope)]);
}

export class InMemoryCheckpoint implements SubscriberCheckpoint {
  private readonly processed = new Set<string>();

  async hasProcessed(subscriberId: string, eventId: string, scope: Scope): Promise<boolean> {
    return this.processed.has(checkpointKey(subscriberId, eventId, scope));
  }

  async markProcessed(subscriberId: string, eventId: string, scope: Scope): Promise<void> {
    this.processed.add(checkpointKey(subscriberId, eventId, scope));
  }
}

interface Subscription {
  providerId: string;
  scope: Scope;
  subscriber: EventSubscriber;
}

function subscriberKey(providerId: string, subscriberId: string): string {
  return JSON.stringify([providerId, subscriberId]);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function validateSubscription(registry: ProviderRegistry, providerId: string, scope: Scope, subscriber: EventSubscriber): Subscription {
  const validated = scopeSchema.parse(scope);
  const manifest = registry.subscriptionManifest(validated, providerId);
  if (!manifest) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Provider is unavailable in this scope');
  for (const [type, versions] of Object.entries(subscriber.eventVersions)) {
    if (!versions.every(version => manifest.eventVersions[type]?.includes(version))) {
      throw new MemoryError('INVALID', 'Undeclared event version');
    }
  }
  return { providerId, scope: validated,
    subscriber: { id: subscriber.id, eventVersions: structuredClone(subscriber.eventVersions), handle: subscriber.handle.bind(subscriber) } };
}

export class EventDispatcher {
  private readonly subscribers = new Map<string, Subscription>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly registry: ProviderRegistry, private readonly checkpoint: SubscriberCheckpoint = new InMemoryCheckpoint()) {
    registry.onDisable((scope, id) => {
      for (const [key, subscription] of this.subscribers) {
        if (subscription.providerId === id && scopeKey(subscription.scope) === scopeKey(scope)) {
          this.subscribers.delete(key);
        }
      }
    });
  }

  subscribe(providerId: string, scope: Scope, subscriber: EventSubscriber): void {
    const subscription = validateSubscription(this.registry, providerId, scope, subscriber);
    const key = JSON.stringify([scopeKey(subscription.scope), subscriberKey(providerId, subscriber.id)]);
    if (this.subscribers.has(key)) throw new MemoryError('CONFLICT', 'Subscriber already registered');
    this.subscribers.set(key, subscription);
  }

  unsubscribe(providerId: string, scope: Scope, id: string): void {
    this.subscribers.delete(JSON.stringify([scopeKey(scope), subscriberKey(providerId, id)]));
  }

  private deliver(key: string, subscription: Subscription, event: Event): Promise<void> {
    const { providerId, subscriber } = subscription;
    const identity = subscriberKey(providerId, subscriber.id);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (this.subscribers.get(key) !== subscription || !this.registry.subscriptionManifest(event.scope, providerId)) return;
      if (await this.checkpoint.hasProcessed(identity, event.id, event.scope)) return;
      if (!await this.registry.subscriptionAvailable(event.scope, providerId) || this.subscribers.get(key) !== subscription) return;
      try {
        voidResultSchema.parse(await subscriber.handle(deepFreeze(structuredClone(event))));
      } catch {
        throw new MemoryError('PROVIDER_UNAVAILABLE', 'Event subscriber is unavailable');
      }
      if (!await this.registry.subscriptionAvailable(event.scope, providerId) || this.subscribers.get(key) !== subscription) return;
      await this.checkpoint.markProcessed(identity, event.id, event.scope);
    });
    this.queues.set(key, next);
    return next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
  }

  async dispatch(input: Event): Promise<void> {
    const event = deepFreeze(eventSchema.parse(input));
    const deliveries = [...this.subscribers.entries()]
      .filter(([, subscription]) => scopeKey(subscription.scope) === scopeKey(event.scope)
        && subscription.subscriber.eventVersions[event.type]?.includes(event.version))
      .map(([key, subscription]) => this.deliver(key, subscription, event));
    const results = await Promise.allSettled(deliveries);
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length > 0) {
      throw new AggregateError(failures.map(result => result.reason), 'Event delivery failed');
    }
  }
}

interface DurableSubscription extends Subscription {
  consumer: DurableOutboxConsumer;
  failures: number;
  requested: boolean;
  running?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface DurableDispatcherOptions {
  clock?: () => number;
  leaseMs?: number;
  pollMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  shutdownMs?: number;
  /** An unprocessed event claimed at least this many times is reported as stuck. Default 10. */
  stuckAttempts?: number;
}

/** A delivery the host should look at. It is retried at the capped backoff and never skipped. */
export interface StuckDelivery {
  providerId: string;
  subscriberId: string;
  scope: Scope;
  eventId: string;
  attempts: number;
  lastError?: string;
  state: 'claimed' | 'waiting';
  retryAt: number;
}

/** Only a code ever reaches storage. Handler messages may carry source content. */
function errorCode(error: unknown): string {
  return error instanceof MemoryError ? error.code : 'HANDLER_ERROR';
}

/** Host-owned durable delivery. Each registered subscriber drains its exact
 * scope in commit order. Polling also observes commits from other processes. */
export class DurableEventDispatcher {
  private readonly subscriptions = new Map<string, DurableSubscription>();
  private readonly active = new Set<Promise<void>>();
  private readonly heartbeats = new Set<() => void>();
  private readonly clock: () => number;
  private readonly leaseMs: number;
  private readonly pollMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly shutdownMs: number;
  private readonly stuckAttempts: number;
  private closing?: Promise<void>;
  private abandoned = false;
  private readonly removeDisableListener: () => void;
  private started = false;
  private closed = false;

  constructor(private readonly registry: ProviderRegistry,
    private readonly createConsumer: (consumer: string, scope: Scope) => DurableOutboxConsumer,
    options: DurableDispatcherOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.pollMs = options.pollMs ?? 1000;
    this.retryBaseMs = options.retryBaseMs ?? 100;
    this.retryMaxMs = options.retryMaxMs ?? 5000;
    this.shutdownMs = options.shutdownMs ?? 5000;
    this.stuckAttempts = options.stuckAttempts ?? 10;
    if ([this.leaseMs, this.pollMs, this.retryBaseMs, this.retryMaxMs, this.shutdownMs, this.stuckAttempts].some(value =>
      !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) || this.retryBaseMs > this.retryMaxMs) {
      throw new MemoryError('INVALID', 'Invalid dispatcher timing');
    }
    this.removeDisableListener = registry.onDisable((scope, id) => {
      for (const [key, subscription] of this.subscriptions) {
        if (subscription.providerId === id && scopeKey(subscription.scope) === scopeKey(scope)) this.remove(key);
      }
    });
  }

  subscribe(providerId: string, scope: Scope, subscriber: EventSubscriber): void {
    if (this.closed) throw new MemoryError('PROVIDER_UNAVAILABLE');
    const subscription = validateSubscription(this.registry, providerId, scope, subscriber);
    const identity = subscriberKey(providerId, subscriber.id);
    const key = JSON.stringify([scopeKey(subscription.scope), identity]);
    if (this.subscriptions.has(key)) throw new MemoryError('CONFLICT', 'Subscriber already registered');
    const durable: DurableSubscription = { ...subscription, consumer: this.createConsumer(identity, subscription.scope), failures: 0, requested: false };
    this.subscriptions.set(key, durable);
    if (this.started) void this.kick(key, durable);
  }

  unsubscribe(providerId: string, scope: Scope, id: string): void {
    this.remove(JSON.stringify([scopeKey(scope), subscriberKey(providerId, id)]));
  }

  private remove(key: string): void {
    const subscription = this.subscriptions.get(key);
    if (subscription?.timer) clearTimeout(subscription.timer);
    this.subscriptions.delete(key);
  }

  start(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.started = true;
    return this.trigger();
  }

  /** Call after commit to avoid waiting for the next polling interval. */
  async trigger(scope?: Scope): Promise<void> {
    if (!this.started || this.closed) return;
    await Promise.all([...this.subscriptions.entries()]
      .filter(([, subscription]) => !scope || scopeKey(subscription.scope) === scopeKey(scope))
      .map(([key, subscription]) => this.kick(key, subscription)));
  }

  /** Deliveries stuck past `stuckAttempts` for the currently registered subscribers. */
  async status(): Promise<StuckDelivery[]> {
    const result: StuckDelivery[] = [];
    for (const subscription of [...this.subscriptions.values()]) {
      for (const stuck of await subscription.consumer.stuck?.(this.stuckAttempts) ?? []) {
        result.push({ providerId: subscription.providerId, subscriberId: subscription.subscriber.id,
          scope: structuredClone(subscription.scope), ...stuck });
      }
    }
    return result;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.removeDisableListener();
    for (const key of this.subscriptions.keys()) this.remove(key);
    this.closing = (async () => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all(this.active),
          new Promise<void>(resolve => {
            deadline = setTimeout(() => {
              this.abandoned = true;
              for (const stop of this.heartbeats) stop();
              resolve();
            }, this.shutdownMs);
          }),
        ]);
      } finally { clearTimeout(deadline); }
    })();
    return this.closing;
  }

  private current(key: string, subscription: DurableSubscription): boolean {
    return !this.closed && this.subscriptions.get(key) === subscription;
  }

  private backoff(subscription: DurableSubscription): number {
    const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(subscription.failures, 31));
    subscription.failures++;
    return delay;
  }

  private kick(key: string, subscription: DurableSubscription): Promise<void> {
    if (!this.current(key, subscription)) return Promise.resolve();
    subscription.requested = true;
    if (subscription.running) return subscription.running;
    if (subscription.timer) clearTimeout(subscription.timer);
    const running = (async () => {
      let delay: number;
      do {
        subscription.requested = false;
        try { delay = await this.drain(key, subscription); }
        catch { delay = this.backoff(subscription); }
      } while (subscription.requested && this.current(key, subscription));
      delete subscription.running;
      if (this.current(key, subscription)) {
        subscription.timer = setTimeout(() => { void this.kick(key, subscription); }, delay);
        subscription.timer.unref();
      }
    })();
    subscription.running = running;
    this.active.add(running);
    void running.then(() => {
      this.active.delete(running);
    });
    return running;
  }

  private heartbeat(consumer: DurableOutboxConsumer, lease: OutboxLease): () => void {
    let stopped = false;
    let errors = 0;
    let timer: ReturnType<typeof setTimeout>;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      this.heartbeats.delete(stop);
    };
    const schedule = () => {
      timer = setTimeout(async () => {
        try {
          if (!await consumer.renew(lease, this.clock(), this.leaseMs)) stop();
          else errors = 0;
        } catch {
          // A transient busy or locked error should not end renewal; two in a row do.
          if (++errors > 1) stop();
        }
        if (!stopped) schedule();
      }, Math.max(1, Math.floor(this.leaseMs / 3)));
      timer.unref();
    };
    this.heartbeats.add(stop);
    schedule();
    return stop;
  }

  private async drain(key: string, subscription: DurableSubscription): Promise<number> {
    const { consumer, subscriber, scope, providerId } = subscription;
    const available = async () => this.current(key, subscription) &&
      await this.registry.subscriptionAvailable(scope, providerId) && this.current(key, subscription);
    while (await available()) {
      const claim = await consumer.claimCheckpoint(this.clock(), this.leaseMs);
      if (claim.state === 'empty') {
        subscription.failures = 0;
        return this.pollMs;
      }
      if (claim.state === 'blocked') return Math.max(1, Math.min(this.pollMs, claim.retryAt - this.clock()));
      const { lease } = claim;
      if (this.abandoned) return this.pollMs;
      const stop = this.heartbeat(consumer, lease);
      let handled = false;
      try {
        if (!await available()) throw new MemoryError('PROVIDER_UNAVAILABLE');
        const event = deepFreeze(eventSchema.parse(lease.event));
        if (scopeKey(event.scope) !== scopeKey(scope)) throw new MemoryError('NOT_FOUND');
        if (subscriber.eventVersions[event.type]?.includes(event.version)) {
          voidResultSchema.parse(await subscriber.handle(event));
        }
        handled = true;
        stop();
        if (this.abandoned) return this.pollMs;
        if (!await consumer.markProcessed(lease, this.clock())) return this.backoff(subscription);
        subscription.failures = 0;
      } catch (error) {
        stop();
        if (this.abandoned) return this.pollMs;
        const delay = this.backoff(subscription);
        const now = this.clock();
        // After a successful handler, a failure can only come from recording completion.
        await consumer.release(lease, now, now + delay,
          handled && !(error instanceof MemoryError) ? 'STORAGE_ERROR' : errorCode(error));
        return delay;
      }
    }
    return this.pollMs;
  }
}
