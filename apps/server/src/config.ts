import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { idSchema, MemoryError } from '@nmm/contracts';
import { parseSafeJson } from './errors.js';

export const companyPolicySchema = z.object({
  sourceKinds: z.array(z.string().min(1)).default([]),
  ingestionRoles: z.array(z.string().min(1)).default([]),
  // Custom kinds are allowed; unlisted kinds rank after all listed kinds.
  sourcePrecedence: z.array(z.string().min(1).refine(kind => kind === kind.trim()))
    .refine(kinds => new Set(kinds).size === kinds.length).default([]),
}).strict();

export type CompanyPolicy = Readonly<{
  sourceKinds: readonly string[];
  ingestionRoles: readonly string[];
  sourcePrecedence: readonly string[];
}>;
export type CompanyConfigMap = Readonly<Record<string, CompanyPolicy>>;

const companiesConfigSchema = z.record(idSchema, companyPolicySchema);

export function loadCompanyConfig(dataDir: string, configPath?: string): CompanyConfigMap {
  const filePath = configPath ?? join(dataDir, 'companies.json');
  if (!existsSync(filePath)) {
    if (configPath !== undefined) {
      throw new MemoryError('INVALID', 'Configuration file not found');
    }
    return Object.freeze({});
  }
  const raw = readFileSync(filePath, 'utf8');
  const parsedJson = parseSafeJson(raw);
  const parsed = companiesConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new MemoryError('INVALID', 'Invalid company configuration');
  }
  const normalized: Record<string, CompanyPolicy> = {};
  for (const [id, policy] of Object.entries(parsed.data)) {
    normalized[idSchema.parse(id)] = Object.freeze({
      sourceKinds: Object.freeze([...policy.sourceKinds]),
      ingestionRoles: Object.freeze([...policy.ingestionRoles]),
      sourcePrecedence: Object.freeze([...policy.sourcePrecedence]),
    });
  }
  return Object.freeze(normalized);
}
