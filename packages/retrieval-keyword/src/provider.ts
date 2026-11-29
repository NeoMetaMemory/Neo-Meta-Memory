import { manifestSchema } from '@nmm/contracts';
import type { MemoryViewStorage, OperationContext, RetrievalProvider, WikiProvider, Scope } from '@nmm/contracts';
import { getEncoding } from 'js-tiktoken';
import { evidenceKey, rankKeywords, ScopeFilteredRankedMatches } from './ranking.js';
import type { RecallCandidate, SourceProvenance } from './ranking.js';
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

async function candidates(storage: MemoryViewStorage, context: OperationContext): Promise<RecallCandidate[]> {
  const claims = await storage.queryClaims(context);
  const sources = await storage.listSources(context);
  const byRef = new Map(sources.filter(s => !s.tombstone && sameScope(s.scope, context.scope))
    .map(s => [JSON.stringify([s.id, s.revision]), s]));
  return claims.flatMap(claim => {
    if (claim.trustStatus === 'rejected' || !sameScope(claim.scope, context.scope)) return [];
    const source = byRef.get(JSON.stringify([claim.evidence.id, claim.evidence.revision]));
    return source ? [{ kind: 'claim' as const, claim, evidence: [{ ref: claim.evidence, source }] }] : [];
  });
}

export function createKeywordProvider(storage: MemoryViewStorage): RetrievalProvider {
  return {
    async retrieve(context, query) {
      const ranked = rankKeywords(await candidates(storage, context),
        { task: query.task, ...(context.scope.level === 'project' ? { projectId: context.scope.projectId } : {}) },
        scope => sameScope(scope, context.scope));
      return ranked.matches.flatMap(({ candidate, score, reason }) =>
        candidate.evidence.map(({ ref }) => ({ evidenceRef: ref, score, reason })));
    },
  };
}

export function createWikiProvider(storage: MemoryViewStorage,
  wrapUntrustedContent: (text: string, source: SourceProvenance) => string): WikiProvider {
  return {
    async cite(context, ref, asOf) { return storage.cite(context, ref, asOf); },
    async recall(context, matches, tokenBudget) {
      const byRef = new Map(matches.map(match => [evidenceKey(match.evidenceRef), match]));
      const ranked = ScopeFilteredRankedMatches.fromRanked(
        (await candidates(storage, context)).flatMap(candidate => {
          const match = byRef.get(evidenceKey(candidate.evidence[0]!.ref));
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

