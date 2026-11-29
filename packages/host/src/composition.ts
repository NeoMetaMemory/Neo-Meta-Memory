import type { Scope } from '@nmm/contracts';
import { captureManifest, deterministicCapture, rejectingSecretScanner, scannerManifest } from '@nmm/capture';
import { LibsqlStorage, storageManifest } from '@nmm/storage-libsql';
import { ProviderRegistry } from './registry.js';

/** First-party composition root. Only the capture pipeline receives the attestation identity. */
export function createCaptureHost(directory: string, companySystemOfRecord: Readonly<Record<string, { readonly sourceKinds: readonly string[]; readonly ingestionRoles: readonly string[] }>>) {
  const policies = new Map(Object.entries(companySystemOfRecord).map(([id, policy]) => [id, Object.freeze({
    sourceKinds: Object.freeze([...policy.sourceKinds]), ingestionRoles: Object.freeze([...policy.ingestionRoles]),
  })]));
  const systemOfRecordKinds = (companyId: string): readonly string[] => policies.get(companyId)?.sourceKinds ?? [];
  const ingestionRoles = (companyId: string): readonly string[] => policies.get(companyId)?.ingestionRoles ?? [];
  const capability = Object.freeze(Object.create(null) as object);
  const storage = new LibsqlStorage(directory, { systemOfRecordKinds, ingestionRoles, systemCaptureCapability: capability });
  const registry = new ProviderRegistry({
    [storageManifest.id]: '@nmm/storage-libsql',
    [captureManifest.id]: '@nmm/capture',
    [scannerManifest.id]: '@nmm/capture',
  }, undefined, undefined, { capability, deterministicProvider: deterministicCapture, storage, systemOfRecordKinds, ingestionRoles });
  const registerScope = (scope: Scope) => {
    registry.register(scope, storageManifest, { storage }, '@nmm/storage-libsql');
    registry.register(scope, captureManifest, { capture: deterministicCapture }, '@nmm/capture');
    registry.register(scope, scannerManifest, { secretScanner: rejectingSecretScanner }, '@nmm/capture');
  };
  return { registry, storage, registerScope };
}
