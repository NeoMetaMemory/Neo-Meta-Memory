import type { EvidenceRef } from '@nmm/contracts';
import { evidenceKey, isScopeFilteredRankedMatches, ScopeFilteredRankedMatches } from './ranking.js';
import type { RecallCandidate, RecallEvidence, SourceProvenance } from './ranking.js';

export type TokenizerHint = 'o200k_base' | 'cl100k_base';
export type BudgetMode = 'context' | 'full_response';

export interface RecallOptions {
  tokenizer?: TokenizerHint;
  safetyFactor?: number;
  /**
   * 'context' (default): budgets the rendered `context` string only.
   * 'full_response': budgets the full serialized JSON response (context, references, omittedRefs, counts),
   * intended for MCP tool responses.
   */
  budgetMode?: BudgetMode;
}
export interface RecallRenderingDependencies {
  countTokens(text: string, tokenizer: TokenizerHint): number;
  wrapUntrustedContent(text: string, source: SourceProvenance): string;
}
export interface RenderedRecall {
  context: string;
  tokensUsed: number;
  budget: {
    limit: number;
    rawTokens: number;
    remaining: number;
    tokenizer: TokenizerHint;
    safetyFactor: number;
    mode: BudgetMode;
  };
  references: Readonly<Record<number, EvidenceRef>>;
  omittedRefs: EvidenceRef[];
  matchedCount: number;
  renderedCount: number;
}

/**
 * Neutralize renderer-reserved citation markers (`[digits]`), `@nmm-meta` lines,
 * and XML delimiter characters inside provider-supplied fields.
 */
function neutralizeCitationAndMeta(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replace(/[<＜﹤]/g, '&lt;')
    .replace(/[>＞﹥]/g, '&gt;')
    .replace(/\[(\s*\d+\s*)\]/g, '&#91;$1&#93;')
    .replace(/［(\s*\d+\s*)］/g, '&#91;$1&#93;')
    .replace(/@nmm-meta/gi, '&#64;nmm-meta');
}

function sourceText(item: RecallEvidence): string | undefined {
  if (item.source.payload !== undefined) {
    return typeof item.source.payload === 'string'
      ? item.source.payload
      : JSON.stringify(item.source.payload);
  }
  return item.text;
}

function selectOrderedEvidence(candidate: RecallCandidate): {
  primary: RecallEvidence;
  ordered: RecallEvidence[];
} | undefined {
  if (candidate.evidence.length === 0) return undefined;
  if (candidate.kind === 'card') {
    const primary = candidate.evidence[0];
    return primary ? { primary, ordered: [...candidate.evidence] } : undefined;
  }
  const claim = candidate.claim;
  if (!('value' in claim)) return undefined;
  const targetKey = evidenceKey(claim.evidence);
  const primary = candidate.evidence.find(item => evidenceKey(item.ref) === targetKey);
  if (!primary) return undefined;
  const rest = candidate.evidence.filter(item => evidenceKey(item.ref) !== targetKey);
  return { primary, ordered: [primary, ...rest] };
}

/** Pure renderer, with tokenizer and source-safety services supplied by the composition root. */
export function renderRecall(
  input: ScopeFilteredRankedMatches,
  tokenBudget: number,
  dependencies: RecallRenderingDependencies,
  options: RecallOptions = {},
): RenderedRecall {
  if (!isScopeFilteredRankedMatches(input)) throw new TypeError('Scope-filtered matches required');
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new RangeError('Invalid token budget');
  const tokenizer = options.tokenizer ?? 'o200k_base';
  const safetyFactor = options.safetyFactor ?? 1.10;
  const budgetMode: BudgetMode = options.budgetMode ?? 'context';
  if (!Number.isFinite(safetyFactor) || safetyFactor < 1) throw new RangeError('Invalid safety factor');

  const count = (text: string) => {
    const result = dependencies.countTokens(text, tokenizer);
    if (!Number.isSafeInteger(result) || result < 0) throw new RangeError('Invalid token count');
    return result;
  };
  const wrap = dependencies.wrapUntrustedContent;

  const matches = input.matches;
  const prepared: Array<{
    candidate: RecallCandidate;
    reason: string;
    primary: RecallEvidence;
    ordered: RecallEvidence[];
  }> = [];
  for (const { candidate, reason } of matches) {
    const selected = selectOrderedEvidence(candidate);
    if (selected) prepared.push({ candidate, reason, ...selected });
  }

  const references: Record<number, EvidenceRef> = {};
  const numbers = new Map<string, number>();
  const omitted = new Map<string, EvidenceRef>();
  const unrenderedDetails = new Map<string, EvidenceRef>();
  const renderedDetails = new Set<string>();
  let context = '';
  let rawTokens = 0;
  let renderedCount = 0;

  function serializeForBudget(
    nextContext: string,
    nextRefs: Record<number, EvidenceRef>,
    nextOmitted: Map<string, EvidenceRef>,
    nextRenderedCount: number,
  ): string {
    if (budgetMode === 'context') return nextContext;
    return JSON.stringify({
      context: nextContext,
      references: nextRefs,
      omittedRefs: [...nextOmitted.values()],
      matchedCount: matches.length,
      renderedCount: nextRenderedCount,
    });
  }

  function tryAppend(
    block: string,
    nextRefs: Record<number, EvidenceRef>,
    nextOmitted: Map<string, EvidenceRef>,
    nextRenderedCount: number,
  ): boolean {
    const nextContext = context ? context + '\n\n' + block : block;
    const raw = count(serializeForBudget(nextContext, nextRefs, nextOmitted, nextRenderedCount));
    if (Math.ceil(raw * safetyFactor) > tokenBudget) return false;
    context = nextContext;
    rawTokens = raw;
    return true;
  }

  const acceptedEvidence: RecallEvidence[] = [];
  for (let index = 0; index < prepared.length; index++) {
    const item = prepared[index]!;
    const { candidate, reason, primary, ordered } = item;

    const pending = new Map<string, { number: number; ref: EvidenceRef }>();
    const labels = ordered.map(({ ref }) => {
      const key = evidenceKey(ref);
      const existing = numbers.get(key) ?? pending.get(key)?.number;
      if (existing !== undefined) return '[' + existing + ']';
      const number = numbers.size + pending.size + 1;
      pending.set(key, { number, ref });
      return '[' + number + ']';
    });

    const safeReason = neutralizeCitationAndMeta(reason).replace(/[\r\n]+/g, ' ');
    let block: string;
    if (candidate.kind === 'card') {
      const cardMeta = JSON.stringify({
        revision: { id: candidate.page.id, revision: candidate.page.version },
        owner: neutralizeCitationAndMeta(candidate.page.owner),
      });
      const cardBody = JSON.stringify({ card: neutralizeCitationAndMeta(candidate.page.card) });
      block = [
        'Card ' + [...new Set(labels)].join(' '),
        '@nmm-meta ' + cardMeta,
        'Reason to open: ' + safeReason,
        wrap(cardBody, primary.source),
      ].join('\n');
    } else {
      const claim = candidate.claim;
      if (!('value' in claim)) continue;
      const claimMeta = JSON.stringify({
        trustStatus: claim.trustStatus,
        conflicted: claim.conflicted,
        type: claim.type,
        metric: neutralizeCitationAndMeta(claim.metric),
        subject: neutralizeCitationAndMeta(claim.subject),
        units: neutralizeCitationAndMeta(claim.units),
        period: claim.validPeriod,
        revision: { id: claim.id, revision: claim.revision },
        evidenceRevision: { id: claim.evidence.id, revision: claim.evidence.revision },
      });
      const safeValue = typeof claim.value === 'string' ? neutralizeCitationAndMeta(claim.value) : claim.value;
      const claimBody = JSON.stringify({ value: safeValue });
      block = [
        'Claim ' + [...new Set(labels)].join(' '),
        '@nmm-meta ' + claimMeta,
        'Reason to open: ' + safeReason,
        wrap(claimBody, primary.source),
      ].join('\n');
    }

    // Validate all referenced source locators as data before returning structured references.
    for (const ev of ordered) wrap(JSON.stringify(ev.ref), ev.source);

    const nextRefs = { ...references };
    for (const entry of pending.values()) nextRefs[entry.number] = entry.ref;

    const speculativeOmitted = new Map([...omitted, ...unrenderedDetails]);
    if (budgetMode === 'full_response') {
      for (const ev of ordered) speculativeOmitted.set(evidenceKey(ev.ref), ev.ref);
      for (let later = index + 1; later < prepared.length; later++) {
        for (const ev of prepared[later]!.ordered) {
          speculativeOmitted.set(evidenceKey(ev.ref), ev.ref);
        }
      }
    }

    if (!tryAppend(block, nextRefs, speculativeOmitted, renderedCount + 1)) {
      for (const ev of ordered) omitted.set(evidenceKey(ev.ref), ev.ref);
      continue;
    }

    for (const [key, entry] of pending) {
      numbers.set(key, entry.number);
      references[entry.number] = entry.ref;
    }
    for (const ev of ordered) {
      const key = evidenceKey(ev.ref);
      if (!renderedDetails.has(key)) unrenderedDetails.set(key, ev.ref);
    }
    renderedCount++;
    acceptedEvidence.push(...ordered);
  }

  // Prefer cards and claims first, then optional full source details.
  for (const item of acceptedEvidence) {
    const key = evidenceKey(item.ref);
    if (renderedDetails.has(key)) continue;
    const detail = sourceText(item);
    if (detail === undefined) {
      unrenderedDetails.delete(key);
      omitted.set(key, item.ref);
      continue;
    }
    const block = 'Source [' + numbers.get(key) + ']\n' + wrap(detail, item.source);
    const speculativeOmitted = new Map([...omitted, ...unrenderedDetails]);
    speculativeOmitted.delete(key);
    if (tryAppend(block, references, speculativeOmitted, renderedCount)) {
      renderedDetails.add(key);
      unrenderedDetails.delete(key);
    } else {
      unrenderedDetails.delete(key);
      omitted.set(key, item.ref);
    }
  }

  for (const [key, ref] of unrenderedDetails) omitted.set(key, ref);

  if (budgetMode === 'full_response') {
    rawTokens = count(serializeForBudget(context, references, omitted, renderedCount));
  }
  const tokensUsed = Math.ceil(rawTokens * safetyFactor);
  return {
    context,
    tokensUsed,
    references,
    omittedRefs: [...omitted.values()],
    matchedCount: matches.length,
    renderedCount,
    budget: {
      limit: tokenBudget,
      rawTokens,
      remaining: tokenBudget - tokensUsed,
      tokenizer,
      safetyFactor,
      mode: budgetMode,
    },
  };
}
