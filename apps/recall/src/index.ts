import { getEncoding } from 'js-tiktoken';
import { wrapUntrustedContent } from '@nmm/capture';
import { renderRecall } from '@nmm/retrieval-keyword';
import type { RecallOptions, ScopeFilteredRankedMatches, TokenizerHint } from '@nmm/retrieval-keyword';

const encodings = new Map<TokenizerHint, ReturnType<typeof getEncoding>>();
export function countRecallTokens(text: string, tokenizer: TokenizerHint = 'o200k_base'): number {
  let encoding = encodings.get(tokenizer);
  if (!encoding) {
    encoding = getEncoding(tokenizer);
    encodings.set(tokenizer, encoding);
  }
  return encoding.encode(text, [], []).length;
}

export function renderMemoryRecall(matches: ScopeFilteredRankedMatches, tokenBudget: number, options?: RecallOptions) {
  return renderRecall(matches, tokenBudget, { countTokens: countRecallTokens, wrapUntrustedContent }, options);
}
