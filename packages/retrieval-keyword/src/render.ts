import type { EvidenceRef } from '@nmm/contracts';
import { evidenceKey, readAuthorizedMatches, ScopeFilteredRankedMatches } from './ranking.js';
import type { RecallCandidate, RecallEvidence, SourceProvenance } from './ranking.js';

export type TokenizerHint = 'o200k_base' | 'cl100k_base';
export type BudgetMode = 'context' | 'full_response';

export interface RecallOptions {
  tokenizer?: TokenizerHint;
  safetyFactor?: number;
  wrapMetadata?: boolean;
  /**
   * 'context' (default): budgets the rendered `context` string only.
   * 'full_response': budgets the full serialized JSON response, including all accounting fields,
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
  omittedRefsTruncated?: true;
}

// Only the built-in JSON paths and numeric line locators are safe to expose
// directly. Other provider-defined locators receive response-local opaque IDs.
const safeLocator = /^(?:line [1-9][0-9]{0,14}|\$\.(?:value|text|notes\[(?:0|[1-9][0-9]{0,14})\]))(?![\s\S])/;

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
  input: ScopeFilteredRankedMatches, tokenBudget: number, dependencies: RecallRenderingDependencies,
  options?: RecallOptions & { budgetMode?: 'context' },
): RenderedRecall;
export function renderRecall(
  input: ScopeFilteredRankedMatches, tokenBudget: number, dependencies: RecallRenderingDependencies,
  options: RecallOptions,
): RenderedRecall | null;
export function renderRecall(
  input: ScopeFilteredRankedMatches,
  tokenBudget: number,
  dependencies: RecallRenderingDependencies,
  options: RecallOptions = {},
): RenderedRecall | null {
  const matches = readAuthorizedMatches(input);
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 0) throw new RangeError('Invalid token budget');
  const tokenizer = options.tokenizer ?? 'o200k_base';
  const safetyFactor = options.safetyFactor ?? 1.10;
  const budgetMode = options.budgetMode ?? 'context';
  if (!Number.isFinite(safetyFactor) || safetyFactor < 1) throw new RangeError('Invalid safety factor');

  const count = (text: string) => {
    const result = dependencies.countTokens(text, tokenizer);
    if (!Number.isSafeInteger(result) || result < 0) throw new RangeError('Invalid token count');
    return result;
  };
  const wrap = dependencies.wrapUntrustedContent;

  const prepared = matches.flatMap(({ candidate, reason }) => {
    const selected = selectOrderedEvidence(candidate);
    return selected ? [{ candidate, reason, ...selected }] : [];
  });
  const references: Record<number, EvidenceRef> = {};
  const numbers = new Map<string, number>();
  const safeRefs = new Map<string, EvidenceRef>();
  const wrappedLocators = new Map<string, string>();
  for (const item of prepared) {
    for (const ev of item.ordered) {
      const key = evidenceKey(ev.ref);
      const unsafe = !safeLocator.test(ev.ref.locator);
      const ref = safeRefs.get(key) ?? {
        id: ev.ref.id,
        revision: ev.ref.revision,
        locator: unsafe ? 'opaque:' + (wrappedLocators.size + 1) : ev.ref.locator,
      };
      // Scan the original reference even if the source or summary is omitted.
      // For unsafe locators retain the escaped original only within its wrapper.
      const wrapped = wrap(JSON.stringify(unsafe
        ? { ...ev.ref, referenceLocator: ref.locator }
        : ev.ref), ev.source);
      safeRefs.set(key, ref);
      if (unsafe && !wrappedLocators.has(key)) wrappedLocators.set(key, wrapped);
    }
  }
  // Reserve every omitted reference from the outset, including shared evidence.
  const omitted = new Map(safeRefs);
  const skipped = new Set<string>();
  const renderedDetails = new Set<string>();
  let context = '';
  let renderedCount = 0;
  const history: RenderedRecall[] = [];

  function response(
    nextContext: string, nextRefs: Record<number, EvidenceRef>, nextOmitted: EvidenceRef[],
    nextRenderedCount: number, rawTokens: number, truncated = false,
  ): RenderedRecall {
    const tokensUsed = Math.ceil(rawTokens * safetyFactor);
    return {
      context: nextContext,
      tokensUsed,
      references: nextRefs,
      omittedRefs: nextOmitted,
      matchedCount: matches.length,
      renderedCount: nextRenderedCount,
      budget: {
        limit: tokenBudget, rawTokens, remaining: tokenBudget - tokensUsed,
        tokenizer, safetyFactor, mode: budgetMode,
      },
      ...(truncated ? { omittedRefsTruncated: true as const } : {}),
    };
  }

  function fits(
    nextContext: string, nextRefs: Record<number, EvidenceRef>, nextOmitted: EvidenceRef[],
    nextRenderedCount: number, truncated = false,
  ): RenderedRecall | undefined {
    if (budgetMode === 'context') {
      const result = response(nextContext, nextRefs, nextOmitted, nextRenderedCount, count(nextContext), truncated);
      return result.tokensUsed <= tokenBudget ? result : undefined;
    }
    // Accounting numbers themselves occupy tokens. Seek a fixed point on the
    // actual wire object, and reject a candidate if no exact accounting fits.
    const make = (raw: number) => response(nextContext, nextRefs, nextOmitted, nextRenderedCount, raw, truncated);
    let raw = count(JSON.stringify(make(0)));
    const seen = new Set<number>();
    for (let attempt = 0; attempt < 8 && !seen.has(raw); attempt++) {
      seen.add(raw);
      const result = make(raw);
      const actual = count(JSON.stringify(result));
      if (actual === raw) return result.tokensUsed <= tokenBudget ? result : undefined;
      raw = actual;
    }
    // Token boundaries around numeric fields can oscillate. Test nearby
    // counts explicitly before dropping this candidate.
    for (let candidate = Math.max(0, raw - 6); candidate <= raw + 6; candidate++) {
      const result = make(candidate);
      if (result.tokensUsed <= tokenBudget && count(JSON.stringify(result)) === candidate) return result;
    }
    return undefined;
  }

  function tryAppend(
    block: string, nextRefs: Record<number, EvidenceRef>, nextOmitted: Map<string, EvidenceRef>,
    nextRenderedCount: number,
  ): boolean {
    const nextContext = context ? context + '\n\n' + block : block;
    const result = fits(nextContext, nextRefs, [...nextOmitted.values()], nextRenderedCount);
    if (!result) return false;
    context = nextContext;
    history.push(result);
    return true;
  }

  const acceptedEvidence: RecallEvidence[] = [];
  for (const { candidate, reason, primary, ordered } of prepared) {
    const pending = new Map<string, { number: number; ref: EvidenceRef }>();
    const labels = ordered.map(({ ref }) => {
      const key = evidenceKey(ref);
      const existing = numbers.get(key) ?? pending.get(key)?.number;
      if (existing !== undefined) return '[' + existing + ']';
      const number = numbers.size + pending.size + 1;
      pending.set(key, { number, ref: safeRefs.get(key)! });
      return '[' + number + ']';
    });

    let block: string;
    if (candidate.kind === 'card') {
      const cardMeta = JSON.stringify({
        revision: { id: candidate.page.id, revision: candidate.page.version },
      });
      const cardBody = JSON.stringify({
        reasonToOpen: reason, owner: candidate.page.owner, card: candidate.page.card,
      });
      const heading = ['Card ' + [...new Set(labels)].join(' '), '@nmm-meta ' + cardMeta].join('\n');
      block = options.wrapMetadata ? wrap(heading + '\n' + cardBody, primary.source)
        : heading + '\n' + wrap(cardBody, primary.source);
    } else {
      const claim = candidate.claim;
      if (!('value' in claim)) continue;
      const claimMeta = JSON.stringify({
        trustStatus: claim.trustStatus,
        conflicted: claim.conflicted,
        type: claim.type,
        period: claim.validPeriod,
        revision: { id: claim.id, revision: claim.revision },
        evidenceRevision: { id: claim.evidence.id, revision: claim.evidence.revision },
      });
      const claimBody = JSON.stringify({
        reasonToOpen: reason, metric: claim.metric, subject: claim.subject,
        units: claim.units, value: claim.value,
        ...(candidate.alternatives?.length ? { preferred: true } : {}),
      });
      const heading = ['Claim ' + [...new Set(labels)].join(' '), '@nmm-meta ' + claimMeta].join('\n');
      block = options.wrapMetadata ? wrap(heading + '\n' + claimBody, primary.source)
        : heading + '\n' + wrap(claimBody, primary.source);
      if (candidate.alternatives?.length) {
        block += '\n' + wrap('Conflicting sources (preferred value ' + labels[0] + '):', primary.source);
        for (const alternative of candidate.alternatives) {
          const index = ordered.findIndex(item => evidenceKey(item.ref) === evidenceKey(alternative.evidence));
          if (index < 0) continue;
          const body = JSON.stringify({ value: alternative.value, units: alternative.units,
            trustStatus: alternative.trustStatus, preferred: false });
          block += '\n' + wrap(labels[index] + ' ' + body, ordered[index]!.source);
        }
      }
    }

    for (const key of new Set(ordered.map(ev => evidenceKey(ev.ref)))) {
      const wrapped = wrappedLocators.get(key);
      if (wrapped !== undefined) block += '\n' + wrapped;
    }

    const nextRefs = { ...references };
    for (const entry of pending.values()) nextRefs[entry.number] = entry.ref;
    if (!tryAppend(block, nextRefs, omitted, renderedCount + 1)) {
      for (const ev of ordered) skipped.add(evidenceKey(ev.ref));
      continue;
    }
    for (const [key, entry] of pending) {
      numbers.set(key, entry.number);
      references[entry.number] = entry.ref;
    }
    renderedCount++;
    acceptedEvidence.push(...ordered);
  }

  // Prefer cards and claims first, then optional full source details.
  for (const item of acceptedEvidence) {
    const key = evidenceKey(item.ref);
    if (renderedDetails.has(key)) continue;
    const detail = sourceText(item);
    if (detail === undefined) continue;
    const heading = 'Source [' + numbers.get(key) + ']\n';
    const block = options.wrapMetadata ? wrap(heading + detail, item.source) : heading + wrap(detail, item.source);
    const speculativeOmitted = new Map(omitted);
    if (!skipped.has(key)) speculativeOmitted.delete(key);
    if (tryAppend(block, { ...references }, speculativeOmitted, renderedCount)) {
      renderedDetails.add(key);
      if (!skipped.has(key)) omitted.delete(key);
    }
  }

  // Recount the exact returned object. If necessary discard the latest accepted
  // block and restore its previous references, omissions and accounting.
  while (history.length) {
    const result = history.pop()!;
    const raw = count(budgetMode === 'context' ? result.context : JSON.stringify(result));
    if (raw === result.budget.rawTokens && Math.ceil(raw * safetyFactor) <= tokenBudget) return result;
  }

  // No blocks fit. Preserve as many omission references as the envelope allows.
  const remainingRefs = [...safeRefs.values()];
  do {
    const result = fits('', {}, remainingRefs.slice(), 0, remainingRefs.length < safeRefs.size);
    if (result) return result;
  } while (remainingRefs.pop() !== undefined);

  // JSON null is the smallest explicit no-result envelope. A smaller budget
  // cannot carry even this valid JSON value, so reject before returning data.
  if (Math.ceil(count('null') * safetyFactor) <= tokenBudget) return null;
  throw new RangeError('Token budget cannot carry a JSON response');
}
