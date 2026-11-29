import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { MemoryError } from '@nmm/contracts';
import { parseSafeJson, toPublicError } from './errors.js';
import type { MemoryService, ServerOperationName } from './service.js';

export const LOOPBACK_HOST = '127.0.0.1' as const;
const MAX_BODY_BYTES = 1024 * 1024;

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
});

const ROUTE_TO_OPERATION = new Map<string, ServerOperationName>(
  Object.entries(HTTP_ROUTES).map(([operation, route]) => [route, operation as ServerOperationName]),
);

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

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new MemoryError('INVALID', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(parseSafeJson(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new MemoryError('INVALID', 'Failed to read request body'));
    });
  });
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
  }
}

export interface HttpServerHandle {
  readonly server: Server;
  readonly port: number;
  readonly address: string;
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function startHttpServer(service: MemoryService, port = 4310): Promise<HttpServerHandle> {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new MemoryError('INVALID', 'Invalid HTTP port');
  }

  const server = createServer(async (req, res) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        throw new MemoryError('NOT_FOUND');
      }
      const pathname = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}`).pathname;
      const operation = req.method === 'POST' ? ROUTE_TO_OPERATION.get(pathname) : undefined;
      if (!operation) {
        throw new MemoryError('NOT_FOUND');
      }
      const body = await readJsonBody(req);
      const result = await dispatchOperation(service, operation, token, body);
      writeJson(res, 200, result);
    } catch (error) {
      const { status, body } = toPublicError(error);
      writeJson(res, status, body);
    }
  });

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
