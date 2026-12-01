import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { MemoryError } from '@nmm/contracts';
import { parseSafeJson, toPublicError } from './errors.js';
import type { MemoryService, ServerOperationName } from './service.js';

export const LOOPBACK_HOST = '127.0.0.1' as const;
export const MAX_BODY_BYTES = 1024 * 1024;

export interface HttpLimits {
  /** Simultaneous connections; further connections are dropped. */
  maxConnections: number;
  /** Time a client has to send the complete request headers, in milliseconds. */
  headersTimeout: number;
  /** Time a client has to send the complete request, in milliseconds. Must not be below headersTimeout. */
  requestTimeout: number;
}

export const DEFAULT_HTTP_LIMITS: Readonly<HttpLimits> = Object.freeze({
  maxConnections: 64,
  headersTimeout: 10_000,
  requestTimeout: 30_000,
});

export const HTTP_METHOD = 'POST' as const;

export const HTTP_ROUTES: Readonly<Record<ServerOperationName, string>> = Object.freeze({
  capture: '/v1/capture',
  recall: '/v1/recall',
  cite: '/v1/cite',
  recordWork: '/v1/record-work',
  correct: '/v1/correct',
  recordDecision: '/v1/record-decision',
  handoff: '/v1/handoff',
  listReviews: '/v1/list-reviews',
  updateReview: '/v1/update-review',
  confirmClaim: '/v1/confirm-claim',
});

const ROUTE_TO_OPERATION = new Map<string, ServerOperationName>(
  Object.entries(HTTP_ROUTES).map(([operation, route]) => [route, operation as ServerOperationName]),
);
/** Operations only a person may call. Their caller is checked before the request body is parsed. */
const PERSON_ONLY_OPERATIONS: ReadonlySet<ServerOperationName> = new Set<ServerOperationName>(['confirmClaim']);

function extractBearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

/** Only the loopback names of this listener are accepted, which defeats DNS rebinding. */
function allowedHosts(port: number): ReadonlySet<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

/** `application/json`, optionally with a UTF-8 charset parameter. */
function isJsonContentType(value: string | undefined): boolean {
  if (typeof value !== 'string') return false;
  const [type, ...params] = value.split(';');
  if (type!.trim().toLowerCase() !== 'application/json') return false;
  for (const param of params) {
    const separator = param.indexOf('=');
    const name = (separator < 0 ? param : param.slice(0, separator)).trim().toLowerCase();
    if (name !== 'charset') continue;
    const charset = (separator < 0 ? '' : param.slice(separator + 1)).trim().replace(/^"(.*)"$/, '$1').toLowerCase();
    if (charset !== 'utf-8' && charset !== 'utf8') return false;
  }
  return true;
}

type Body = { readonly kind: 'ok'; readonly bytes: Buffer } | { readonly kind: 'too-large' } | { readonly kind: 'aborted' };

/** How much of an oversized upload is discarded, and for how long, before answering anyway. */
const DISCARD_LIMIT_BYTES = 64 * 1024 * 1024;
const DISCARD_WAIT_MS = 2000;

/**
 * Collect the request body up to the limit. An oversized body is read and thrown away, and only then is
 * the request reported as too large. Answering while the client is still uploading would let the server
 * close the socket on unread data, which the client sees as a connection reset instead of the response.
 * A client that keeps sending past the discard limit, or stalls, gets its answer regardless.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Body> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let oversized = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (body: Body) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      req.off('data', onData);
      resolve(body);
    };
    const markOversized = () => {
      if (oversized) return;
      oversized = true;
      chunks.length = 0;
      timer = setTimeout(() => settle({ kind: 'too-large' }), DISCARD_WAIT_MS);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) markOversized();
      if (oversized) {
        if (size > DISCARD_LIMIT_BYTES) settle({ kind: 'too-large' });
        return;
      }
      chunks.push(chunk);
    };
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) markOversized();
    req.on('data', onData);
    req.once('end', () => settle(oversized ? { kind: 'too-large' } : { kind: 'ok', bytes: Buffer.concat(chunks) }));
    req.once('error', () => settle({ kind: 'aborted' }));
    req.once('close', () => settle(req.complete ? (oversized ? { kind: 'too-large' } : { kind: 'ok', bytes: Buffer.concat(chunks) }) : { kind: 'aborted' }));
  });
}

/** Why the body cannot be used, or the parsed JSON. Strict UTF-8; an empty body is invalid, not `{}`. */
function parseBody(req: IncomingMessage, bytes: Buffer): { readonly value: unknown } | { readonly error: MemoryError } {
  if (!isJsonContentType(req.headers['content-type'])) {
    return { error: new MemoryError('INVALID', 'Content-Type must be application/json') };
  }
  if (bytes.length === 0) return { error: new MemoryError('INVALID', 'Empty request body') };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { error: new MemoryError('INVALID', 'Request body is not valid UTF-8') };
  }
  if (!text.trim()) return { error: new MemoryError('INVALID', 'Empty request body') };
  try {
    return { value: parseSafeJson(text) };
  } catch (error) {
    return { error: error instanceof MemoryError ? error : new MemoryError('INVALID', 'Invalid JSON body') };
  }
}

async function dispatchOperation(
  service: MemoryService,
  operation: ServerOperationName,
  token: string | undefined,
  body: unknown,
): Promise<unknown> {
  switch (operation) {
    case 'capture': return service.capture(token, body);
    case 'recall': return service.recall(token, body);
    case 'cite': return service.cite(token, body);
    case 'recordWork': return service.recordWork(token, body);
    case 'correct': return service.correct(token, body);
    case 'recordDecision': return service.recordDecision(token, body);
    case 'handoff': return service.handoff(token, body);
    case 'listReviews': return service.listReviews(token, body);
    case 'updateReview': return service.updateReview(token, body);
    case 'confirmClaim': return service.confirmClaim(token, body);
  }
}

export interface HttpServerHandle {
  readonly server: Server;
  readonly port: number;
  readonly address: string;
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function startHttpServer(
  service: MemoryService,
  port = 4310,
  limits: Partial<HttpLimits> = {},
): Promise<HttpServerHandle> {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new MemoryError('INVALID', 'Invalid HTTP port');
  }
  const effective: HttpLimits = { ...DEFAULT_HTTP_LIMITS, ...limits };
  let hosts: ReadonlySet<string> = new Set();

  const server = createServer({
    // Node only evaluates the timeouts at this interval; the default of 30 s would make them far too loose.
    connectionsCheckingInterval: Math.max(100, Math.min(1000, effective.headersTimeout)),
  }, async (req, res) => {
    try {
      // Read the body before deciding anything, so that every answer, including a denial, reaches a client
      // that is still uploading instead of racing a close of the socket on unread data.
      const body = await readBody(req, MAX_BODY_BYTES);
      if (body.kind === 'aborted') return;

      // Browsers (and anything rebinding DNS to this listener) are not clients of this API.
      if (req.headers.origin !== undefined || !hosts.has((req.headers.host ?? '').toLowerCase())) {
        throw new MemoryError('NOT_FOUND');
      }
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        throw new MemoryError('NOT_FOUND');
      }
      const pathname = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`).pathname;
      const operation = req.method === HTTP_METHOD ? ROUTE_TO_OPERATION.get(pathname) : undefined;
      if (!operation) {
        throw new MemoryError('NOT_FOUND');
      }

      // A person-only operation checks the caller before the body is read at all.
      if (PERSON_ONLY_OPERATIONS.has(operation) && !await service.authenticates(token, operation)) throw new MemoryError('NOT_FOUND');
      // Whatever is wrong with the request, only a caller whose token verifies may be told about it.
      if (body.kind === 'too-large') {
        if (!await service.authenticates(token, operation)) throw new MemoryError('NOT_FOUND');
        writeJson(res, 413, { error: { code: 'INVALID', message: 'Request body too large' } });
        return;
      }
      const parsed = parseBody(req, body.bytes);
      if ('error' in parsed) {
        if (!await service.authenticates(token, operation)) throw new MemoryError('NOT_FOUND');
        throw parsed.error;
      }

      const result = await dispatchOperation(service, operation, token, parsed.value);
      writeJson(res, 200, result);
    } catch (error) {
      const { status, body } = toPublicError(error);
      writeJson(res, status, body);
    }
  });

  server.maxConnections = effective.maxConnections;
  server.headersTimeout = effective.headersTimeout;
  server.requestTimeout = effective.requestTimeout;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, LOOPBACK_HOST);
  });

  const info = server.address();
  if (!info || typeof info === 'string') {
    server.close();
    throw new MemoryError('PROVIDER_UNAVAILABLE', 'HTTP listener failed to bind');
  }
  hosts = allowedHosts(info.port);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeIdleConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections?.();
    });
  };

  return {
    server,
    port: info.port,
    address: info.address,
    baseUrl: `http://${info.address}:${info.port}`,
    close,
  };
}
