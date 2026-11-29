import { MemoryError, errorCodeSchema } from '@nmm/contracts';
import { z } from 'zod';
import type { ErrorCode } from '@nmm/contracts';

export const publicErrorBodySchema = z.object({
  error: z.object({
    code: z.union([errorCodeSchema, z.literal('INTERNAL_ERROR')]),
    message: z.string(),
  }).strict(),
}).strict();
export type PublicErrorBody = Readonly<{ error: Readonly<z.infer<typeof publicErrorBodySchema>['error']> }>;

export const HTTP_STATUS_BY_CODE: Record<ErrorCode, number> = {
  NOT_FOUND: 404,
  INVALID: 400,
  CONFLICT: 409,
  BUDGET_EXCEEDED: 422,
  PROVIDER_UNAVAILABLE: 503,
};

const SAFE_MESSAGES: Record<ErrorCode, string> = {
  NOT_FOUND: 'Not found',
  INVALID: 'Invalid request',
  CONFLICT: 'Conflict',
  BUDGET_EXCEEDED: 'Token budget exceeded',
  PROVIDER_UNAVAILABLE: 'Provider unavailable',
};

const UNSAFE_MESSAGE_PATTERN = /(?:nmm1\.|ghp_|gho_|ghu_|ghs_|github_pat_|sk-|xox[baprs]-|AKIA|[A-Za-z]:\\|\/(?:Users|home|var|tmp|etc)\/|\bat\s+\S+\s+\()/i;

export function sanitizeErrorMessage(code: ErrorCode, message: string): string {
  if (code === 'NOT_FOUND') return SAFE_MESSAGES.NOT_FOUND;
  if (!message || message.length > 160 || message.includes('\n') || UNSAFE_MESSAGE_PATTERN.test(message)) {
    return SAFE_MESSAGES[code];
  }
  return message;
}

export function toPublicError(error: unknown): { status: number; body: PublicErrorBody } {
  if (error instanceof MemoryError) {
    return {
      status: HTTP_STATUS_BY_CODE[error.code],
      body: {
        error: {
          code: error.code,
          message: sanitizeErrorMessage(error.code, error.message),
        },
      },
    };
  }
  return {
    status: 500,
    body: {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal error',
      },
    },
  };
}

export function parseSafeJson(raw: string): unknown {
  try {
    return JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new MemoryError('INVALID', 'Forbidden JSON property');
      }
      return value;
    });
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    throw new MemoryError('INVALID', 'Invalid JSON body');
  }
}
