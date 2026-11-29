import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Event } from '@nmm/contracts';
import { EventDispatcher, InMemoryCheckpoint } from '../src/index.js';

const event: Event = {
  id: randomUUID(), scope: { level: 'company', companyId: randomUUID() },
  type: 'source.captured', version: 1, recordRef: { id: randomUUID(), revision: 1 },
};
const versions = { 'source.captured': [1] };

describe('event dispatch', () => {
  it('skips duplicate deliveries even when dispatched concurrently', async () => {
    const dispatcher = new EventDispatcher();
    const handle = vi.fn(async () => {});
    dispatcher.subscribe({ id: 'wiki', eventVersions: versions, handle });
    await Promise.all([dispatcher.dispatch(event), dispatcher.dispatch(event)]);
    await dispatcher.dispatch(event);
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith(event);
  });

  it('checkpoints independently and dispatches only subscribed event versions', async () => {
    const checkpoint = new InMemoryCheckpoint();
    const dispatcher = new EventDispatcher(checkpoint);
    const wiki = vi.fn(async () => {});
    const handoff = vi.fn(async () => {});
    const incompatible = vi.fn(async () => {});
    dispatcher.subscribe({ id: 'wiki', eventVersions: versions, handle: wiki });
    dispatcher.subscribe({ id: 'handoff', eventVersions: versions, handle: handoff });
    dispatcher.subscribe({ id: 'future', eventVersions: { 'source.captured': [2] }, handle: incompatible });
    await dispatcher.dispatch(event);
    expect(wiki).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(incompatible).not.toHaveBeenCalled();
    expect(await checkpoint.hasProcessed('wiki', event.id)).toBe(true);
    expect(await checkpoint.hasProcessed('handoff', event.id)).toBe(true);
    expect(await checkpoint.hasProcessed('future', event.id)).toBe(false);
    const replay = new EventDispatcher(checkpoint);
    replay.subscribe({ id: 'wiki', eventVersions: versions, handle: wiki });
    await replay.dispatch(event);
    expect(wiki).toHaveBeenCalledTimes(1);
  });

  it('retries failed deliveries without replaying successful subscribers', async () => {
    const checkpoint = new InMemoryCheckpoint();
    const dispatcher = new EventDispatcher(checkpoint);
    const failsOnce = vi.fn(async () => {}).mockRejectedValueOnce(new Error('temporary failure'));
    const healthy = vi.fn(async () => {});
    dispatcher.subscribe({ id: 'wiki', eventVersions: versions, handle: failsOnce });
    dispatcher.subscribe({ id: 'handoff', eventVersions: versions, handle: healthy });
    await expect(dispatcher.dispatch(event)).rejects.toThrow('Event delivery failed');
    expect(await checkpoint.hasProcessed('wiki', event.id)).toBe(false);
    await dispatcher.dispatch(event);
    expect(failsOnce).toHaveBeenCalledTimes(2);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(await checkpoint.hasProcessed('wiki', event.id)).toBe(true);
  });
});
