import { getEncoding } from 'js-tiktoken';
import type { Tiktoken } from 'js-tiktoken';

let encoder: Tiktoken | undefined;

function getEncoder(): Tiktoken {
  if (!encoder) {
    encoder = getEncoding('o200k_base');
  }
  return encoder;
}

/** Count tokens conservatively using o200k_base with a 1.10 cross-model safety margin. */
export function countTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(getEncoder().encode(text).length * 1.10);
}
