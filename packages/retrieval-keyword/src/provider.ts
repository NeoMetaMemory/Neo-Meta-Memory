import { manifestSchema, claimCellKey, compareClaimRecency, compareClaimTrust } from '@nmm/contracts';
import type { MemoryViewStorage, OperationContext, RetrievalProvider, WikiProvider, Scope } from '@nmm/contracts';
import { getEncoding } from 'js-tiktoken';
import { evidenceKey, rankKeywords, ScopeFilteredRankedMatches } from './ranking.js';
import type { ActiveClaim, RecallCandidate, RecallEvidence, SourceProvenance } from './ranking.js';
import { renderRecall } from './render.js';
import type { TokenizerHint } from './render.js';

const encodings = new Map<TokenizerHint, ReturnType<typeof getEncoding>>();
export function countRecallTokens(text: string, tokenizer: TokenizerHint = 'o200k_base'): number {
  let encoding = encodings.get(tokenizer);
  if (!encoding) {
    encoding = getEncoding(tokenizer);
    encodings.set(tokenizer, encoding);
  }
  return encoding.encode(text, [], []).length;
}

export const retrievalManifest = manifestSchema.parse({
  id: 'retrieval-keyword', version: '0.1.0', hostApi: '^0.2.0',
  roles: ['retrieval'], required: { retrieval: true }, dependencies: {},
  capabilities: [], providedCapabilities: { retrieval: ['keyword'] },
  eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
});
export const wikiManifest = manifestSchema.parse({
  id: 'wiki-recall', version: '0.1.0', hostApi: '^0.2.0',
  roles: ['wiki'], required: { wiki: false }, dependencies: {},
  capabilities: [], eventVersions: {}, stateSchemaVersion: 1, firstParty: true,
});

function sameScope(a: Scope, b: Scope): boolean {
  return a.companyId === b.companyId && a.level === b.level &&
    (a.level === 'company' || (b.level !== 'company' && a.teamId === b.teamId &&
      (a.level === 'team' || (b.level === 'project' && a.projectId === b.projectId))));
}

type SourcePrecedence = (companyId: string) => readonly string[];

async function candidates(storage: MemoryViewStorage, context: OperationContext, precedence: readonly string[]): Promise<RecallCandidate[]> {
  const claims = await storage.queryClaims(context);
  const sources = await storage.listSources(context);
  const byRef = new Map(sources.filter(s => !s.tombstone && sameScope(s.scope, context.scope))
    .map(s => [JSON.stringify([s.id, s.revision]), s]));
  const cells = new Map<string, { claim: ActiveClaim; evidence: RecallEvidence }[]>();
  for (const claim of claims) {
    if (claim.trustStatus === 'rejected' || !sameScope(claim.scope, context.scope)) continue;
    const source = byRef.get(JSON.stringify([claim.evidence.id, claim.evidence.revision]));
    if (!source) continue;
    const key = claimCellKey(claim);
    const cell = cells.get(key) ?? [];
    cell.push({ claim, evidence: { ref: claim.evidence, source } });
    cells.set(key, cell);
  }
  const rank = (kind: string) => {
    const index = precedence.indexOf(kind);
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const result: RecallCandidate[] = [];
  for (const cell of cells.values()) {
    if (!cell.some(item => item.claim.conflicted)) {
      result.push(...cell.map(({ claim, evidence }) => ({ kind: 'claim' as const, claim, evidence: [evidence] })));
      continue;
    }
    cell.sort((a, b) => compareClaimTrust(a.claim, b.claim) || rank(a.evidence.source.sourceKind) - rank(b.evidence.source.sourceKind) ||
      compareClaimRecency(a.claim, b.claim));
    const preferred = cell[0]!;
    result.push({ kind: 'claim', claim: preferred.claim, evidence: cell.map(item => item.evidence),
      alternatives: cell.slice(1).map(item => item.claim) });
  }
  return result;
}

export function createKeywordProvider(storage: MemoryViewStorage, sourcePrecedence: SourcePrecedence = () => []): RetrievalProvider {
  return {
    async retrieve(context, query) {
      const ranked = rankKeywords(await candidates(storage, context, sourcePrecedence(context.scope.companyId)),
        { task: query.task, ...(context.scope.level === 'project' ? { projectId: context.scope.projectId } : {}) },
        scope => sameScope(scope, context.scope));
      return ranked.matches.flatMap(({ candidate, score, reason }) =>
        candidate.evidence.map(({ ref }) => ({ evidenceRef: ref, score, reason })));
    },
  };
}

export function createWikiProvider(storage: MemoryViewStorage,
  wrapUntrustedContent: (text: string, source: SourceProvenance) => string,
  sourcePrecedence: SourcePrecedence = () => []): WikiProvider {
  return {
    async cite(context, ref, asOf) { return storage.cite(context, ref, asOf); },
    async recall(context, matches, tokenBudget) {
      const byRef = new Map(matches.map(match => [evidenceKey(match.evidenceRef), match]));
      const ranked = ScopeFilteredRankedMatches.fromRanked(
        (await candidates(storage, context, sourcePrecedence(context.scope.companyId))).flatMap(candidate => {
          const match = candidate.evidence.map(item => byRef.get(evidenceKey(item.ref)))
            .filter(item => item !== undefined).sort((a, b) => b.score - a.score)[0];
          return match ? [{ candidate, score: match.score, reason: match.reason }] : [];
        }), scope => sameScope(scope, context.scope));
      const rendered = renderRecall(ranked, tokenBudget, { countTokens: countRecallTokens, wrapUntrustedContent },
        { safetyFactor: 1, wrapMetadata: true });
      return {
        context: rendered.context, tokensUsed: rendered.tokensUsed, omittedRefs: rendered.omittedRefs,
        cards: Object.values(rendered.references).map(ref => ({
          text: '', claims: [], evidenceRefs: [ref], matchReasons: [],
        })), credentials: [],
      };
    },
  };
}

