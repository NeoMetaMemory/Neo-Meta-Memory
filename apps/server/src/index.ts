import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMemoryRuntime } from './composition.js';
import type { MemoryRuntime, RuntimeOptions } from './composition.js';
import { startHttpServer } from './http.js';
import type { HttpServerHandle } from './http.js';
import { createMcpServer } from './mcp.js';
import { createEnvTokenSource } from './token-source.js';
import type { TokenSource } from './token-source.js';

export * from './config.js';
export * from './errors.js';
export * from './http.js';
export * from './mcp.js';
export * from './outputs.js';
export * from './service.js';
export * from './token-source.js';
export * from './tokens.js';
export * from './untrusted.js';
export { createMemoryRuntime } from './composition.js';
export type { MemoryRuntime, RuntimeOptions } from './composition.js';

export interface StartServerOptions extends RuntimeOptions {
  httpPort?: number;
  enableHttp?: boolean;
  enableMcp?: boolean;
  /** Supplies the MCP stdio bearer token on every call. Defaults to NMM_ASSIGNMENT_FILE / NMM_ASSIGNMENT. */
  tokenSource?: TokenSource;
}

export interface RunningServer {
  readonly runtime: MemoryRuntime;
  readonly http?: HttpServerHandle;
  readonly mcp?: McpServer;
  close(): Promise<void>;
}

export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const runtime = await createMemoryRuntime(options);
  let http: HttpServerHandle | undefined;
  let mcp: McpServer | undefined;
  let transport: StdioServerTransport | undefined;

  try {
    if (options.enableHttp !== false && options.httpPort !== undefined) {
      http = await startHttpServer(runtime.service, options.httpPort);
    }
    if (options.enableMcp) {
      mcp = createMcpServer(runtime.service, options.tokenSource ?? createEnvTokenSource());
      transport = new StdioServerTransport();
      await mcp.connect(transport);
    }
  } catch (error) {
    await mcp?.close().catch(() => undefined);
    await http?.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    throw error;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await mcp?.close().catch(() => undefined);
    await http?.close().catch(() => undefined);
    await runtime.close();
  };

  return {
    runtime,
    ...(http ? { http } : {}),
    ...(mcp ? { mcp } : {}),
    close,
  };
}
