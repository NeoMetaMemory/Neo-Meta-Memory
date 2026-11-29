import { eventSchema, MemoryError } from '@nmm/contracts';
import type { Event, EventSubscriber, SubscriberCheckpoint } from '@nmm/contracts';

export class InMemoryCheckpoint implements SubscriberCheckpoint {
  private readonly processed = new Set<string>();

  async hasProcessed(subscriberId: string, eventId: string): Promise<boolean> {
    return this.processed.has(JSON.stringify([subscriberId, eventId]));
  }

  async markProcessed(subscriberId: string, eventId: string): Promise<void> {
    this.processed.add(JSON.stringify([subscriberId, eventId]));
  }
}

export class EventDispatcher {
  private readonly subscribers = new Map<string, EventSubscriber>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly checkpoint: SubscriberCheckpoint = new InMemoryCheckpoint()) {}

  subscribe(subscriber: EventSubscriber): void {
    if (this.subscribers.has(subscriber.id)) throw new MemoryError('CONFLICT', 'Subscriber already registered');
    this.subscribers.set(subscriber.id, subscriber);
  }

  unsubscribe(id: string): void {
    this.subscribers.delete(id);
  }

  private deliver(subscriber: EventSubscriber, event: Event): Promise<void> {
    const previous = this.queues.get(subscriber.id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (await this.checkpoint.hasProcessed(subscriber.id, event.id)) return;
      await subscriber.handle(event);
      await this.checkpoint.markProcessed(subscriber.id, event.id);
    });
    this.queues.set(subscriber.id, next);
    return next.finally(() => {
      if (this.queues.get(subscriber.id) === next) this.queues.delete(subscriber.id);
    });
  }

  async dispatch(input: Event): Promise<void> {
    const event = eventSchema.parse(input);
    const deliveries = [...this.subscribers.values()]
      .filter(subscriber => subscriber.eventVersions[event.type]?.includes(event.version))
      .map(subscriber => this.deliver(subscriber, event));
    const results = await Promise.allSettled(deliveries);
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length > 0) {
      throw new AggregateError(failures.map(result => result.reason), 'Event delivery failed');
    }
  }
}
