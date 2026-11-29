import { z } from 'zod';
import { credentialRecordSchema, evidenceRefSchema, idSchema, recordRefSchema, scopeSchema } from '@nmm/contracts';

/**
 * Output shapes of the read operations that return source-derived text. Source text is only ever present
 * as a string already wrapped by the untrusted-content formatter (`text`); the structured fields beside it
 * are identifiers and hashes, never raw payloads, claim values, match reasons or redaction reasons.
 */
export const citeOutputSchema = z.object({
  id: idSchema,
  revision: z.number().int().positive(),
  scope: scopeSchema,
  recordedAt: z.string(),
  predecessor: recordRefSchema.optional(),
  hash: z.string(),
  contentKind: z.enum(['payload', 'attachment', 'tombstone']),
  /** The source text, wrapped as untrusted data. */
  text: z.string(),
}).strict();
export type CiteOutput = z.infer<typeof citeOutputSchema>;

export const recallOutputSchema = z.object({
  /** The recalled context, wrapped as untrusted data. */
  text: z.string(),
  tokensUsed: z.number().int().nonnegative(),
  /** Card text and claim values are source-derived, so only references to them are returned. */
  cards: z.array(z.object({
    evidenceRefs: z.array(evidenceRefSchema),
    overviewRef: recordRefSchema.optional(),
  }).strict()),
  omittedRefs: z.array(evidenceRefSchema),
  credentials: z.array(credentialRecordSchema),
}).strict();
export type RecallOutput = z.infer<typeof recallOutputSchema>;
