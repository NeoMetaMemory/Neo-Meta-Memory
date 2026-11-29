import { claimSchema, MemoryError, sourceRevisionSchema, validPeriodSchema } from '@nmm/contracts';
import type { Claim, JsonValue, SourceRevision } from '@nmm/contracts';
import { scanSecrets } from './secrets.js';

/** The persistence layer assigns claim identity, revision and supersession. */
export type ClaimDraft = Omit<Claim, 'id' | 'revision' | 'supersedes' | 'conflicted'>;
const claimDraftSchema = claimSchema.omit({ id: true, revision: true, supersedes: true, conflicted: true });

export interface ExtractionOptions {
  /** Trusted configuration for the source's company, supplied by the caller. */
  readonly systemOfRecordKinds: readonly string[];
}

function invalid(): never {
  throw new MemoryError('INVALID', 'Invalid campaign source payload');
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function containsSecret(value: JsonValue): boolean {
  if (typeof value === 'string') return scanSecrets(value).length > 0;
  if (Array.isArray(value)) return value.some(containsSecret);
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    scanSecrets(key).length > 0 || containsSecret(child)
    || (typeof child === 'string' && scanSecrets(`${key}="${child}"`).length > 0),
  );
}

/** Extract claims from a sanitized, scoped source revision without I/O. */
export function extractClaims(input: SourceRevision, options: ExtractionOptions): ClaimDraft[] {
  const parsed = sourceRevisionSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const source = parsed.data;
  const payload = source.payload;
  if (payload === undefined) return [];
  if (containsSecret(payload) || scanSecrets(JSON.stringify(payload)).length > 0) {
    throw new MemoryError('INVALID', 'Source requires secret handling before extraction');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const format = payload.format;
  if (format !== 'campaign-report' && format !== 'campaign-note' && format !== 'document') return [];

  const { company, campaign, sourceKind, validPeriod, notes } = payload;
  if (company !== source.scope.companyId) throw new MemoryError('NOT_FOUND');
  if (sourceKind !== source.sourceKind || !nonempty(campaign)) return invalid();
  const period = validPeriodSchema.safeParse(validPeriod);
  if (!period.success) return invalid();

  const base = {
    scope: source.scope,
    subject: campaign,
    validPeriod: period.data,
    recordedAt: source.recordedAt,
    author: source.author,
  };
  const evidence = (locator: string) => ({ id: source.id, revision: source.revision, locator });
  const interpretation = (value: string, locator: string): ClaimDraft => ({
    ...base, type: 'interpretation', metric: 'campaign_note', value, units: 'text',
    trustStatus: 'proposed', evidence: evidence(locator),
  });
  const claims: ClaimDraft[] = [];
  if (format === 'campaign-report') {
    if (payload.metric !== 'qualified_inquiries' || payload.units !== 'count'
      || typeof payload.value !== 'number' || !Number.isSafeInteger(payload.value) || payload.value < 0) return invalid();
    claims.push({
      ...base, type: 'outcome', metric: payload.metric, value: payload.value, units: payload.units,
      trustStatus: source.author.kind !== 'agent' && options.systemOfRecordKinds.includes(source.sourceKind)
        ? 'confirmed' : 'proposed',
      evidence: evidence('$.value'),
    });
    if (notes !== undefined) {
      if (!Array.isArray(notes)) return invalid();
      for (const [index, note] of notes.entries()) {
        if (!nonempty(note)) return invalid();
        claims.push(interpretation(note, `$.notes[${index}]`));
      }
    }
  } else {
    if (!nonempty(payload.text)) return invalid();
    claims.push(interpretation(payload.text, '$.text'));
  }
  return claims.map(claim => {
    const validated = claimDraftSchema.safeParse(claim);
    if (!validated.success) return invalid();
    return validated.data;
  });
}
