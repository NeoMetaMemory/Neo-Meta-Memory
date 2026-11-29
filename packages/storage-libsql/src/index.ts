import { manifestSchema } from '@nmm/contracts';

export const storageManifest = manifestSchema.parse({
  id: 'storage-libsql', version: '0.1.0', hostApi: '^0.1.0',
  roles: ['storage'], required: { storage: true }, dependencies: {},
  capabilities: [], eventVersions: {}, stateSchemaVersion: 2, firstParty: true,
});

export * from './storage.js';
