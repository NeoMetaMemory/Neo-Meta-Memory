import { manifestSchema, MemoryError } from '@nmm/contracts';
import type { CaptureProvider, SecretScannerProvider } from '@nmm/contracts';
import { extractClaims } from './extract.js';
import { scanJsonSecrets, scanSecrets } from './secrets.js';

export const captureManifest = manifestSchema.parse({
  id: 'capture-deterministic', version: '0.1.0', hostApi: '^0.1.0',
  roles: ['capture'], required: { capture: true }, dependencies: {},
  capabilities: [], eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
});

export const scannerManifest = manifestSchema.parse({
  id: 'capture-secret-scanner', version: '0.1.0', hostApi: '^0.1.0',
  roles: ['secretScanner'], required: { secretScanner: true }, dependencies: {},
  capabilities: [], eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
});

export const deterministicCapture: CaptureProvider = Object.freeze({
  async extract(_context, source) {
    return extractClaims(source, { systemOfRecordKinds: [] });
  },
} satisfies CaptureProvider);

/** Reject findings until an authorized credential store can issue replacement handles. */
export const rejectingSecretScanner: SecretScannerProvider = Object.freeze({
  async scan(_context, source) {
    if (scanSecrets(source.sourceKind).length ||
      (source.payload !== undefined && scanJsonSecrets(source.payload).length) ||
      (source.attachment && scanJsonSecrets(source.attachment).length)) {
      throw new MemoryError('INVALID', 'Source requires secret handling');
    }
    return source;
  },
} satisfies SecretScannerProvider);
