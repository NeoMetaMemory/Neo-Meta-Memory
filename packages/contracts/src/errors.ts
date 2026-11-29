import { z } from 'zod';

export const errorCodeSchema = z.enum([
  'NOT_FOUND', 'CONFLICT', 'INVALID', 'BUDGET_EXCEEDED', 'PROVIDER_UNAVAILABLE',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export class MemoryError extends Error {
  constructor(public readonly code: ErrorCode, message = code as string) {
    super(code === 'NOT_FOUND' ? 'Not found' : message);
    this.name = 'MemoryError';
  }
}
