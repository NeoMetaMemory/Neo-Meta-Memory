import { getEncoding } from 'js-tiktoken';
import type { Tiktoken } from 'js-tiktoken';

let encoder: Tiktoken | undefined;

function getEncoder(): Tiktoken {
  if (!encoder) {
    encoder = getEncoding('o200k_base');
  }
  return encoder;
}

/** Cross-model safety margin as an exact ratio (1.10), so integer budgets never hit float rounding. */
const MARGIN_NUMERATOR = 11;
const MARGIN_DENOMINATOR = 10;

/**
 * Raw o200k_base token count. Special tokens such as `<|endoftext|>` are untrusted text like any other,
 * so they are encoded as plain text instead of throwing (the library default disallows all of them).
 */
export function rawTokenCount(text: string): number {
  if (!text) return 0;
  return getEncoder().encode(text, [], []).length;
}

/** Count tokens conservatively using o200k_base with a 1.10 cross-model safety margin. */
export function countTokens(text: string): number {
  return Math.ceil((rawTokenCount(text) * MARGIN_NUMERATOR) / MARGIN_DENOMINATOR);
}

/**
 * Budget handed to providers. The server counts with a 1.10 margin, so a provider that counts exactly
 * (raw tokens) up to this value always passes the server check: countTokens(x) <= budget.
 */
export function providerBudget(budget: number): number {
  return Math.floor((budget * MARGIN_DENOMINATOR) / MARGIN_NUMERATOR);
}
