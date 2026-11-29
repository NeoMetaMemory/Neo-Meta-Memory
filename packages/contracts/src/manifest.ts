import { z } from 'zod';

export const providerRoleSchema = z.enum([
  'storage', 'capture', 'secretScanner', 'retrieval', 'wiki', 'handoff',
  'decisionReview', 'credentials', 'notification', 'sharingPolicy', 'learningExport',
]);
export type ProviderRole = z.infer<typeof providerRoleSchema>;

export const manifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  hostApi: z.string().min(1),
  roles: z.array(providerRoleSchema).min(1),
  required: z.record(providerRoleSchema, z.boolean()),
  dependencies: z.record(z.string().min(1), z.string().min(1)),
  capabilities: z.array(z.string().min(1)),
  providedCapabilities: z.record(providerRoleSchema, z.array(z.string().min(1))).optional(),
  eventVersions: z.record(z.string().min(1), z.array(z.number().int().positive()).min(1)),
  stateSchemaVersion: z.number().int().nonnegative(),
  firstParty: z.boolean(),
}).strict().superRefine((manifest, context) => {
  const roles = new Set(manifest.roles);
  if (roles.size !== manifest.roles.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['roles'], message: 'Duplicate role' });
  }
  for (const role of roles) {
    if (manifest.required[role] === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['required', role], message: 'Required flag missing for role' });
    }
  }
  for (const role of Object.keys(manifest.providedCapabilities ?? {})) {
    if (!roles.has(role as ProviderRole)) context.addIssue({ code: z.ZodIssueCode.custom, path: ['providedCapabilities', role], message: 'Role is not declared' });
  }
  for (const role of Object.keys(manifest.required)) {
    if (!roles.has(role as ProviderRole)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['required', role], message: 'Role is not declared' });
    }
  }
});
export type Manifest = z.infer<typeof manifestSchema>;
