import type { ActiveClaim, Claim, Event, OperationContext, SourceRevision, StorageProvider } from '../../src/index.js';

declare const storage: StorageProvider;
declare const context: OperationContext;
declare const source: SourceRevision;
declare const event: Event;
declare const active: ActiveClaim;
declare const tombstone: Exclude<Claim, ActiveClaim>;

storage.capture(context, source, event, 'key', []);
storage.capture(context, source, event, 'key', [active]);
storage.correct(context, 1, source, event, []);
storage.correct(context, 1, source, event, [active]);
// @ts-expect-error capture requires claims
storage.capture(context, source, event, 'key');
// @ts-expect-error correct requires claims
storage.correct(context, 1, source, event);
// @ts-expect-error capture accepts only active claims
storage.capture(context, source, event, 'key', [tombstone]);
// @ts-expect-error correct accepts only active claims
storage.correct(context, 1, source, event, [tombstone]);
