import { activeClaimSchema, evidenceRefSchema, scopeSchema, sourceRevisionSchema, wikiPageSchema } from '@nmm/contracts';
import type { Claim, EvidenceRef, Scope, SourceRevision, ValidPeriod, WikiPage } from '@nmm/contracts';

export type ActiveClaim = Extract<Claim, { value: unknown }>;
export type SourceProvenance = Pick<SourceRevision, 'id' | 'revision' | 'scope' | 'sourceKind' | 'author' | 'recordedAt'>;
export interface RecallEvidence {
  ref: EvidenceRef;
  source: SourceRevision;
  /** Sanitized extracted attachment text, if available. Inline payloads are rendered directly. */
  text?: string;
}

interface Metadata {
  topics?: readonly string[];
  period?: ValidPeriod;
}
export type RecallCandidate = Metadata & (
  | { kind: 'card'; page: WikiPage; evidence: readonly RecallEvidence[] }
  | { kind: 'claim'; claim: Claim; evidence: readonly RecallEvidence[]; alternatives?: readonly ActiveClaim[] }
);
export type KeywordQuery = {
  task: string;
  projectId?: string;
  topics?: readonly string[];
  period?: ValidPeriod;
};
export interface RankedMatch {
  candidate: RecallCandidate;
  score: number;
  reason: string;
}
export type ScopeAuthorizer = (scope: Scope) => boolean;

function allowed(candidate: RecallCandidate, canRead: ScopeAuthorizer): boolean {
  const scopes = candidate.kind === 'card'
    ? [candidate.page.scope, ...candidate.page.contributingScopes]
    : [candidate.claim.scope, ...(candidate.alternatives ?? []).map(claim => claim.scope)];
  return [...scopes, ...candidate.evidence.map(item => item.source.scope)]
    .every(scope => canRead(scopeSchema.parse(scope)));
}

function normalized(candidate: RecallCandidate): RecallCandidate | undefined {
  if (!candidate.evidence.length) return undefined;
  const evidence = candidate.evidence.map(item => ({
    ...item, ref: evidenceRefSchema.parse(item.ref), source: sourceRevisionSchema.parse(item.source),
  }));
  if (evidence.some(({ ref, source }) =>
    ref.id !== source.id || ref.revision !== source.revision || source.tombstone !== undefined)) return undefined;
  if (candidate.kind === 'card') {
    return { ...candidate, page: wikiPageSchema.parse(candidate.page), evidence };
  }
  if (!('value' in candidate.claim)) return undefined;
  const claim = activeClaimSchema.parse(candidate.claim);
  if (!evidence.some(({ ref }) => evidenceKey(ref) === evidenceKey(claim.evidence))) return undefined;
  const alternatives = candidate.alternatives?.map(item => activeClaimSchema.parse(item));
  if (alternatives?.some(item => !evidence.some(({ ref }) => evidenceKey(ref) === evidenceKey(item.evidence)))) return undefined;
  return { ...candidate, claim, evidence, ...(alternatives ? { alternatives } : {}) };
}

export function evidenceKey(ref: EvidenceRef): string {
  return JSON.stringify([ref.id, ref.revision, ref.locator]);
}

function words(text: string): Set<string> {
  // Include combining marks (\p{M}) so scripts like Devanagari (कार vs कीर) stay distinct.
  return new Set(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
}
function overlap(left: Set<string>, right: Set<string>): number {
  return [...left].filter(word => right.has(word)).length;
}
function score(candidate: RecallCandidate, query: KeywordQuery): RankedMatch | undefined {
  const record = candidate.kind === 'card' ? candidate.page : candidate.claim;
  const body = candidate.kind === 'card'
    ? candidate.page.card
    : 'value' in candidate.claim ? JSON.stringify({
      metric: candidate.claim.metric, subject: candidate.claim.subject,
      value: candidate.claim.value, units: candidate.claim.units,
      alternatives: candidate.alternatives?.map(claim => claim.value),
    }) : '';
  const topics = words((candidate.topics ?? []).join(' '));
  const task = words(query.task);
  const keywordHits = overlap(task, words(body));
  const topicHits = overlap(words((query.topics ?? []).join(' ')), topics) + overlap(task, topics);
  const project = query.projectId !== undefined && record.scope.level === 'project' &&
    record.scope.projectId === query.projectId.toLowerCase();
  const period = candidate.kind === 'claim' && 'value' in candidate.claim
    ? candidate.claim.validPeriod : candidate.period;
  const date = !!(period && query.period && Date.parse(period.start) <= Date.parse(query.period.end) &&
    Date.parse(query.period.start) <= Date.parse(period.end));
  const total = keywordHits * 3 + topicHits * 2 + Number(project) * 4 + Number(date) * 2;
  if (!total) return undefined;
  const reasons = [
    keywordHits && 'keyword match', topicHits && 'topic match',
    project && 'project match', date && 'date overlap',
  ].filter(Boolean);
  return { candidate, score: total, reason: reasons.join(', ') };
}

function compareRankedMatches(a: RankedMatch, b: RankedMatch): number {
  const left = a.candidate.kind === 'card' ? a.candidate.page : a.candidate.claim;
  const right = b.candidate.kind === 'card' ? b.candidate.page : b.candidate.claim;
  const leftRevision = 'version' in left ? left.version : left.revision;
  const rightRevision = 'version' in right ? right.version : right.revision;
  return b.score - a.score || left.id.localeCompare(right.id) ||
    rightRevision - leftRevision || a.candidate.kind.localeCompare(b.candidate.kind);
}

const constructToken = Symbol('ScopeFilteredRankedMatches');
const authorizedMatches = new WeakMap<ScopeFilteredRankedMatches, RankedMatch[]>();

export function isScopeFilteredRankedMatches(value: unknown): value is ScopeFilteredRankedMatches {
  return value instanceof ScopeFilteredRankedMatches && authorizedMatches.has(value);
}

/** A trusted host supplies the scope authorizer; all filtering precedes scoring. */
export class ScopeFilteredRankedMatches {
  declare private readonly authorizedBrand: void;
  private constructor(matches: RankedMatch[], token?: symbol) {
    if (token !== constructToken) {
      throw new TypeError('Use ScopeFilteredRankedMatches.rank()');
    }
    authorizedMatches.set(this, structuredClone(matches));
    Object.freeze(this);
  }

  static rank(candidates: readonly RecallCandidate[], query: KeywordQuery, canRead: ScopeAuthorizer): ScopeFilteredRankedMatches {
    const matches: RankedMatch[] = [];
    for (const candidate of candidates) {
      if (!allowed(candidate, canRead)) continue;
      const safe = normalized(candidate);
      if (!safe) continue;
      const match = score(safe, query);
      if (match) matches.push(match);
    }
    matches.sort(compareRankedMatches);
    return new ScopeFilteredRankedMatches(matches, constructToken);
  }

  static fromRanked(input: readonly RankedMatch[], canRead: ScopeAuthorizer): ScopeFilteredRankedMatches {
    const matches = input.flatMap(match => {
      if (!allowed(match.candidate, canRead)) return [];
      const candidate = normalized(match.candidate);
      return candidate ? [{ ...match, candidate }] : [];
    }).sort(compareRankedMatches);
    return new ScopeFilteredRankedMatches(matches, constructToken);
  }

  /** Return an isolated snapshot so callers cannot change the authorized contents. */
  get matches(): readonly RankedMatch[] {
    return readAuthorizedMatches(this);
  }
}

export function rankKeywords(candidates: readonly RecallCandidate[], query: KeywordQuery, canRead: ScopeAuthorizer): ScopeFilteredRankedMatches {
  return ScopeFilteredRankedMatches.rank(candidates, query, canRead);
}

/** Read a detached copy directly from the private authorization store. */
export function readAuthorizedMatches(input: ScopeFilteredRankedMatches): readonly RankedMatch[] {
  const matches = authorizedMatches.get(input);
  if (!matches) throw new TypeError('Scope-filtered matches required');
  return structuredClone(matches);
}
