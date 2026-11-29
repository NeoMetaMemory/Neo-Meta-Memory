import { eventSchema, idSchema, MemoryError, scopeSchema, voidResultSchema } from '@nmm/contracts';
import type { Event, EventSubscriber, Scope, SubscriberCheckpoint } from '@nmm/contracts';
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
    const validated = scopeSchema.parse(scope);
    const manifest = this.registry.subscriptionManifest(validated, providerId);
    if (!manifest) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Provider is unavailable in this scope');
    for (const [type, versions] of Object.entries(subscriber.eventVersions)) {
      if (!versions.every(version => manifest.eventVersions[type]?.includes(version))) {
        throw new MemoryError('INVALID', 'Undeclared event version');
      }
    }
    const key = JSON.stringify([scopeKey(validated), subscriberKey(providerId, subscriber.id)]);
    if (this.subscribers.has(key)) throw new MemoryError('CONFLICT', 'Subscriber already registered');
    this.subscribers.set(key, {
      providerId, scope: validated,
      subscriber: { id: subscriber.id, eventVersions: structuredClone(subscriber.eventVersions), handle: subscriber.handle.bind(subscriber) },
    });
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