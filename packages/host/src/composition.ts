import type { Scope } from '@nmm/contracts';
import { captureManifest, deterministicCapture, rejectingSecretScanner, scannerManifest } from '@nmm/capture';
import { LibsqlStorage, storageManifest } from '@nmm/storage-libsql';
import { ProviderRegistry } from './registry.js';

/** First-party composition root. Only the capture pipeline receives the attestation identity. */
export function createCaptureHost(directory: string, companySystemOfRecordKinds: Readonly<Record<string, readonly string[]>>) {
  const kinds = new Map(Object.entries(companySystemOfRecordKinds).map(([id, values]) => [id, Object.freeze([...values])]));
  const systemOfRecordKinds = (companyId: string): readonly string[] => kinds.get(companyId) ?? [];
  const capability = Object.freeze(Object.create(null) as object);
  const storage = new LibsqlStorage(directory, { systemOfRecordKinds, systemCaptureCapability: capability });
  const registry = new ProviderRegistry({
    [storageManifest.id]: '@nmm/storage-libsql',
    [captureManifest.id]: '@nmm/capture',
    [scannerManifest.id]: '@nmm/capture',
  }, undefined, undefined, { capability, deterministicProvider: deterministicCapture, storage, systemOfRecordKinds });
  const registerScope = (scope: Scope) => {
    registry.register(scope, storageManifest, { storage }, '@nmm/storage-libsql');
    registry.register(scope, captureManifest, { capture: deterministicCapture }, '@nmm/capture');
    registry.register(scope, scannerManifest, { secretScanner: rejectingSecretScanner }, '@nmm/capture');
  };
  return { registry, storage, registerScope };
}
