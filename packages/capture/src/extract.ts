import { activeClaimSchema, MemoryError, sourceRevisionSchema, validPeriodSchema } from '@nmm/contracts';
import type { Claim, SourceRevision } from '@nmm/contracts';
import { scanJsonSecrets, scanSecrets } from './secrets.js';

/** The persistence layer assigns claim identity, revision and supersession. */
export type ClaimDraft = Omit<Extract<Claim, { type: string }>, 'id' | 'revision' | 'supersedes' | 'conflicted'>;
const claimDraftSchema = activeClaimSchema.omit({ id: true, revision: true, supersedes: true, conflicted: true });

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

/** Extract claims from a sanitized, scoped source revision without I/O. */
export function extractClaims(input: SourceRevision, options: ExtractionOptions): ClaimDraft[] {
  const parsed = sourceRevisionSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const source = parsed.data;
  if (scanSecrets(source.author.subject).length > 0 || scanSecrets(source.sourceKind).length > 0) {
    throw new MemoryError('INVALID', 'Source requires secret handling before extraction');
  }
  const payload = source.payload;
  if (payload === undefined) return [];
  if (scanJsonSecrets(payload).length > 0) {
    throw new MemoryError('INVALID', 'Source requires secret handling before extraction');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const format = payload.format;
  if (format !== 'campaign-report' && format !== 'campaign-note' && format !== 'document') return [];

  const { company, campaign, sourceKind, validPeriod, notes } = payload;
  const normalizedCompany = typeof company === 'string' ? company.toLowerCase() : company;
  if (normalizedCompany !== source.scope.companyId) throw new MemoryError('NOT_FOUND');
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
