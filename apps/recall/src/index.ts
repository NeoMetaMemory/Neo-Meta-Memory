import { wrapUntrustedContent } from '@nmm/capture';
import { renderRecall, countRecallTokens } from '@nmm/retrieval-keyword';
import type { RecallOptions, RenderedRecall, ScopeFilteredRankedMatches } from '@nmm/retrieval-keyword';

export { countRecallTokens };

export function renderMemoryRecall(matches: ScopeFilteredRankedMatches, tokenBudget: number, options?: RecallOptions & { budgetMode?: 'context' }): RenderedRecall;
export function renderMemoryRecall(matches: ScopeFilteredRankedMatches, tokenBudget: number, options: RecallOptions): RenderedRecall | null;
export function renderMemoryRecall(matches: ScopeFilteredRankedMatches, tokenBudget: number, options: RecallOptions = {}): RenderedRecall | null {
  return renderRecall(matches, tokenBudget, { countTokens: countRecallTokens, wrapUntrustedContent }, options);
}
