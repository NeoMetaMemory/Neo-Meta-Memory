import type { EventSubscriber } from '../../src/index.js';

const subscriber: EventSubscriber = {
  id: 'readonly',
  eventVersions: {},
  async handle(event) {
    // @ts-expect-error Event fields are readonly
    event.id = 'other';
    // @ts-expect-error Scope fields are readonly
    event.scope.companyId = 'other';
    // @ts-expect-error Record references are readonly
    event.recordRef.revision = 2;
  },
};
export { subscriber };
