import { readFileSync, statSync } from 'node:fs';

/** Supplies the assignment bearer token for the MCP stdio session. Called once per tool call. */
export type TokenSource = () => string | undefined;

/** Longer than any valid assignment token (16 KiB), so a large file is never read into memory. */
const MAX_TOKEN_FILE_BYTES = 64 * 1024;

/**
 * Token source for MCP stdio. The token is never taken from the command line, where every local user can
 * read it from the process list.
 *
 * - `NMM_ASSIGNMENT_FILE` names a file holding the token. It is read on every call, so a token rotated or
 *   narrowed while the session runs takes effect on the next call. It wins over `NMM_ASSIGNMENT`.
 * - `NMM_ASSIGNMENT` holds the token directly.
 *
 * Fails closed: if `NMM_ASSIGNMENT_FILE` is set but the file is missing, unreadable, oversized or empty, no
 * token is returned (callers see the uniform NOT_FOUND) and `NMM_ASSIGNMENT` is not used as a fallback.
 */
export function createEnvTokenSource(env: Readonly<Record<string, string | undefined>> = process.env): TokenSource {
  return () => {
    const file = env.NMM_ASSIGNMENT_FILE;
    if (file !== undefined && file !== '') {
      try {
        if (statSync(file).size > MAX_TOKEN_FILE_BYTES) return undefined;
        return readFileSync(file, 'utf8').trim() || undefined;
      } catch {
        return undefined;
      }
    }
    return env.NMM_ASSIGNMENT?.trim() || undefined;
  };
}
