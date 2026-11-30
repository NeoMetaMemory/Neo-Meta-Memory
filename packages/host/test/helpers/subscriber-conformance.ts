import type { Event, EventSubscriber } from '@nmm/contracts';
import { expect } from 'vitest';

/** Read a detached snapshot of all durable effects, including their counts. */
export async function assertSubscriberIdempotency(
  subscriber: EventSubscriber,
  events: readonly Event[],
  effects: () => Promise<unknown>,
): Promise<void> {
  for (const event of events) {
    await subscriber.handle(structuredClone(event));
    const expected = structuredClone(await effects());
    await subscriber.handle(structuredClone(event));
    expect(await effects()).toEqual(expected);
    await Promise.all([
      subscriber.handle(structuredClone(event)),
      subscriber.handle(structuredClone(event)),
    ]);
    expect(await effects()).toEqual(expected);
  }
}
