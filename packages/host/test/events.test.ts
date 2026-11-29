import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Event, Scope, NotificationProvider } from '@nmm/contracts';
import { EventDispatcher, InMemoryCheckpoint, ProviderRegistry } from '../src/index.js';

const event: Event = {
  id: randomUUID(), scope: { level: 'company', companyId: randomUUID() },
  type: 'source.captured', version: 1, recordRef: { id: randomUUID(), revision: 1 },
};
const versions = { 'source.captured': [1] };
const foreignScope: Scope = { level: 'company', companyId: randomUUID() };

function setup(checkpoint = new InMemoryCheckpoint()) {
  const registry = new ProviderRegistry({ wiki: '@nmm/wiki', handoff: '@nmm/handoff', future: '@nmm/future' });
  function register(id: string, scope = event.scope, eventVersions = versions, notification: NotificationProvider = { notifyReview: vi.fn() }, dependencies = {}) {
    registry.register(scope, {
      id, version: '0.1.0', hostApi: '^0.2.0', roles: ['notification'], required: { notification: false },
      dependencies, capabilities: [], eventVersions, stateSchemaVersion: 1, firstParty: true,
    }, { notification }, '@nmm/' + id);
  }
  register('wiki');
  register('handoff');
  register('future', event.scope, { 'source.captured': [2] });
  const dispatcher = new EventDispatcher(registry, checkpoint);
  return { registry, dispatcher, register, checkpoint };
}

describe('event dispatch', () => {
  it('skips duplicate deliveries even when dispatched concurrently', async () => {
    const { dispatcher } = setup();
    const handle = vi.fn(async () => {});
    dispatcher.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle });
    await Promise.all([dispatcher.dispatch(event), dispatcher.dispatch(event)]);
    await dispatcher.dispatch({ ...event, id: event.id.toUpperCase() });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith(event);
  });

  it('checkpoints independently and dispatches only subscribed event versions', async () => {
    const { dispatcher, registry, checkpoint } = setup();
    const wiki = vi.fn(async () => {});
    const handoff = vi.fn(async () => {});
    const incompatible = vi.fn(async () => {});
    dispatcher.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle: wiki });
    dispatcher.subscribe('handoff', event.scope, { id: 'handoff', eventVersions: versions, handle: handoff });
    dispatcher.subscribe('future', event.scope, { id: 'future', eventVersions: { 'source.captured': [2] }, handle: incompatible });
    await dispatcher.dispatch(event);
    expect(wiki).toHaveBeenCalledTimes(1);
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(incompatible).not.toHaveBeenCalled();
    expect(await checkpoint.hasProcessed(JSON.stringify(['wiki', 'wiki']), event.id, event.scope)).toBe(true);
    const replay = new EventDispatcher(registry, checkpoint);
    replay.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle: wiki });
    await replay.dispatch(event);
    expect(wiki).toHaveBeenCalledTimes(1);
  });

  it('retries failed deliveries without replaying successful subscribers', async () => {
    const { dispatcher } = setup();
    const failsOnce = vi.fn(async () => {}).mockRejectedValueOnce(new Error('temporary failure'));
    const healthy = vi.fn(async () => {});
    dispatcher.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle: failsOnce });
    dispatcher.subscribe('handoff', event.scope, { id: 'handoff', eventVersions: versions, handle: healthy });
    await expect(dispatcher.dispatch(event)).rejects.toThrow('Event delivery failed');
    await dispatcher.dispatch(event);
    expect(failsOnce).toHaveBeenCalledTimes(2);
    expect(healthy).toHaveBeenCalledTimes(1);
  });

  it('delivers independent deep-frozen copies and checkpoints the original scope and ID', async () => {
    const { dispatcher, checkpoint, register } = setup();
    const copies: Event[] = [];
    dispatcher.subscribe('wiki', event.scope, { id: 'same', eventVersions: versions, async handle(copy) {
      copies.push(copy);
      expect(Object.isFrozen(copy)).toBe(true);
      expect(Object.isFrozen(copy.scope)).toBe(true);
      expect(Object.isFrozen(copy.recordRef)).toBe(true);
      expect(Reflect.set(copy, 'id', randomUUID())).toBe(false);
      expect(Reflect.set(copy.scope, 'companyId', randomUUID())).toBe(false);
    } });
    dispatcher.subscribe('handoff', event.scope, { id: 'same', eventVersions: versions, async handle(copy) { copies.push(copy); } });
    await dispatcher.dispatch(event);
    expect(copies).toEqual([event, event]);
    expect(copies[0]).not.toBe(copies[1]);
    expect(copies[0]?.scope).not.toBe(copies[1]?.scope);
    const identity = JSON.stringify(['wiki', 'same']);
    expect(await checkpoint.hasProcessed(identity, event.id.toUpperCase(), event.scope)).toBe(true);
    expect(await checkpoint.hasProcessed(identity, event.id, foreignScope)).toBe(false);
    register('wiki', foreignScope);
    const foreign = vi.fn(async () => {});
    dispatcher.subscribe('wiki', foreignScope, { id: 'same', eventVersions: versions, handle: foreign });
    await dispatcher.dispatch({ ...event, scope: foreignScope });
    expect(foreign).toHaveBeenCalledTimes(1);
  });

  it('binds subscriptions to enabled provider scopes and removes them on disable', async () => {
    const { dispatcher, registry, register } = setup();
    const handle = vi.fn(async () => {});
    const subscriber = { id: 'wiki', eventVersions: versions, handle };
    expect(() => dispatcher.subscribe('unknown', event.scope, subscriber)).toThrow(/unavailable/);
    expect(() => dispatcher.subscribe('wiki', foreignScope, subscriber)).toThrow(/unavailable/);
    expect(() => dispatcher.subscribe('future', event.scope, subscriber)).toThrow(/Undeclared event version/);
    dispatcher.subscribe('wiki', event.scope, subscriber);
    await dispatcher.dispatch({ ...event, scope: foreignScope });
    expect(handle).not.toHaveBeenCalled();
    registry.disable(event.scope, 'wiki');
    register('wiki');
    await dispatcher.dispatch(event);
    expect(handle).not.toHaveBeenCalled();
    dispatcher.subscribe('wiki', event.scope, subscriber);
    await dispatcher.dispatch(event);
    expect(handle).toHaveBeenCalledTimes(1);
  });
});
describe('event availability regression', () => {
  it('leaves unavailable providers and dependencies unchecked until replay succeeds', async () => {
    const { registry, dispatcher, register, checkpoint } = setup();
    registry.disable(event.scope, 'wiki');
    registry.disable(event.scope, 'handoff');
    let dependencyAvailable = false;
    let subscriberAvailable = false;
    register('handoff', event.scope, versions, { notifyReview: vi.fn(), isAvailable: () => dependencyAvailable });
    register('wiki', event.scope, versions, { notifyReview: vi.fn(), isAvailable: () => subscriberAvailable }, { handoff: '^0.1.0' });
    const handle = vi.fn(async () => {});
    dispatcher.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle });
    const identity = JSON.stringify(['wiki', 'wiki']);
    await dispatcher.dispatch(event);
    expect(handle).not.toHaveBeenCalled();
    expect(await checkpoint.hasProcessed(identity, event.id, event.scope)).toBe(false);
    dependencyAvailable = true;
    await dispatcher.dispatch(event);
    expect(handle).not.toHaveBeenCalled();
    expect(await checkpoint.hasProcessed(identity, event.id, event.scope)).toBe(false);
    subscriberAvailable = true;
    await dispatcher.dispatch(event);
    await dispatcher.dispatch(event);
    expect(handle).toHaveBeenCalledOnce();
    expect(await checkpoint.hasProcessed(identity, event.id, event.scope)).toBe(true);
  });
});

it('does not checkpoint an event if the subscriber becomes unavailable during delivery', async () => {
  const { registry, dispatcher, register, checkpoint } = setup();
  registry.disable(event.scope, 'wiki');
  let available = true;
  register('wiki', event.scope, versions, { notifyReview: vi.fn(), isAvailable: () => available });
  const handle = vi.fn(async () => { available = false; });
  dispatcher.subscribe('wiki', event.scope, { id: 'wiki', eventVersions: versions, handle });
  await dispatcher.dispatch(event);
  expect(handle).toHaveBeenCalledOnce();
  expect(await checkpoint.hasProcessed(JSON.stringify(['wiki', 'wiki']), event.id, event.scope)).toBe(false);
});
