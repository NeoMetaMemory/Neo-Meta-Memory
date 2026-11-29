import type { EvidenceRef } from '@nmm/contracts';
import { evidenceKey, ScopeFilteredRankedMatches } from './ranking.js';
import type { RecallEvidence, SourceProvenance } from './ranking.js';

export type TokenizerHint = 'o200k_base' | 'cl100k_base';
export interface RecallOptions {
  tokenizer?: TokenizerHint;
  safetyFactor?: number;
}
export interface RecallRenderingDependencies {
  countTokens(text: string, tokenizer: TokenizerHint): number;
  wrapUntrustedContent(text: string, source: SourceProvenance): string;
}
export interface RenderedRecall {
  context: string;
  tokensUsed: number;
  budget: { limit: number; rawTokens: number; remaining: number; tokenizer: TokenizerHint; safetyFactor: number };
  references: Readonly<Record<number, EvidenceRef>>;
  omittedRefs: EvidenceRef[];
  matchedCount: number;
  renderedCount: number;
}

/** Pure renderer, with tokenizer and source-safety services supplied by the composition root. */
export function renderRecall(input: ScopeFilteredRankedMatches, tokenBudget: number,
  dependencies: RecallRenderingDependencies, options: RecallOptions = {}): RenderedRecall {
  if (!(input instanceof ScopeFilteredRankedMatches)) throw new TypeError('Scope-filtered matches required');
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new RangeError('Invalid token budget');
  const tokenizer = options.tokenizer ?? 'o200k_base';
  const safetyFactor = options.safetyFactor ?? 1.10;
  if (!Number.isFinite(safetyFactor) || safetyFactor < 1) throw new RangeError('Invalid safety factor');
  const count = (text: string) => {
    const result = dependencies.countTokens(text, tokenizer);
    if (!Number.isSafeInteger(result) || result < 0) throw new RangeError('Invalid token count');
    return result;
  };
  const wrap = dependencies.wrapUntrustedContent;
  const references: Record<number, EvidenceRef> = {};
  const numbers = new Map<string, number>();
  const omitted = new Map<string, EvidenceRef>();
  const renderedDetails = new Set<string>();
  let context = '';
  let rawTokens = 0;
  let renderedCount = 0;

  function omit(ref: EvidenceRef) { omitted.set(evidenceKey(ref), ref); }
  function append(text: string): boolean {
    const next = context ? context + '\n\n' + text : text;
    const raw = count(next);
    if (Math.ceil(raw * safetyFactor) > tokenBudget) return false;
    context = next;
    rawTokens = raw;
    return true;
  }

  function sourceText(item: RecallEvidence): string | undefined {
    if (item.source.payload !== undefined) return typeof item.source.payload === 'string'
      ? item.source.payload : JSON.stringify(item.source.payload);
    return item.text;
  }

  const matches = input.matches;
  const acceptedEvidence: RecallEvidence[] = [];
  for (const { candidate, reason } of matches) {
    const first = candidate.evidence[0];
    if (!first) continue;
    const pending = new Map<string, { number: number; ref: EvidenceRef }>();
    const labels = candidate.evidence.map(({ ref }) => {
      const key = evidenceKey(ref);
      const existing = numbers.get(key) ?? pending.get(key)?.number;
      if (existing !== undefined) return '[' + existing + ']';
      const number = numbers.size + pending.size + 1;
      pending.set(key, { number, ref });
      return '[' + number + ']';
    });
    const claim = candidate.kind === 'claim' ? candidate.claim : undefined;
    if (claim && !('value' in claim)) continue;
    const summary = candidate.kind === 'card'
      ? JSON.stringify({ card: candidate.page.card, revision: { id: candidate.page.id, revision: candidate.page.version } })
      : claim && 'value' in claim ? JSON.stringify({
        metric: claim.metric, subject: claim.subject, value: claim.value, units: claim.units,
        period: claim.validPeriod, trustStatus: claim.trustStatus, conflicted: claim.conflicted,
        revision: { id: claim.id, revision: claim.revision },
        evidenceRevision: { id: claim.evidence.id, revision: claim.evidence.revision },
      }) : '';
    // All user-derived strings go through the existing source wrapper, including derived summaries.
    const block = (candidate.kind === 'card' ? 'Card' : 'Claim') + ' ' + [...new Set(labels)].join(' ') +
      '\nReason to open: ' + reason + '\n' + wrap(summary, first.source);
    // Validate all referenced source locators as data before returning structured references.
    for (const item of candidate.evidence) wrap(JSON.stringify(item.ref), item.source);
    if (!append(block)) {
      for (const item of candidate.evidence) omit(item.ref);
      continue;
    }
    for (const [key, entry] of pending) {
      numbers.set(key, entry.number);
      references[entry.number] = entry.ref;
    }
    renderedCount++;
    acceptedEvidence.push(...candidate.evidence);
  }

  // Prefer cards and claims first, then optional full source details.
  for (const item of acceptedEvidence) {
    const key = evidenceKey(item.ref);
    if (renderedDetails.has(key)) continue;
    const detail = sourceText(item);
    if (detail === undefined) { omit(item.ref); continue; }
    const block = 'Source [' + numbers.get(key) + ']\n' + wrap(detail, item.source);
    if (append(block)) renderedDetails.add(key);
    else omit(item.ref);
  }
  const tokensUsed = Math.ceil(rawTokens * safetyFactor);
  return {
    context, tokensUsed, references, omittedRefs: [...omitted.values()],
    matchedCount: matches.length, renderedCount,
    budget: { limit: tokenBudget, rawTokens, remaining: tokenBudget - tokensUsed, tokenizer, safetyFactor },
  };
}
