import crypto from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

export const SUPPORTED_MCP_VERSIONS = ["2026-07-28"] as const;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function wrapMcpResult(
  serverName: string,
  version: string,
  requestedVersion: unknown,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof requestedVersion !== "string") {
    return payload;
  }
  return {
    resultType: "complete",
    ...payload,
    _meta: {
      "io.modelcontextprotocol/serverInfo": {
        name: serverName,
        version,
      },
    },
  };
}

/**
 * Handles standard MCP discovery, initialization, and lifecycle methods shared by HTTP MCP servers.
 */
export async function dispatchBaseMcpMethod(options: {
  readonly serverName: string;
  readonly version: string;
  readonly method: string;
  readonly params: any;
  readonly getInstructions: () => Promise<string> | string;
  readonly ttlMs?: number;
  readonly cacheScope?: string;
}): Promise<unknown | undefined> {
  const { serverName, version, method, params, getInstructions } = options;
  const requestedVersion = params?._meta?.["io.modelcontextprotocol/protocolVersion"];

  if (method === "shutdown" || method === "exit" || method === "ping") {
    return wrapMcpResult(serverName, version, requestedVersion, {});
  }
  if (method === "server/discover") {
    if (typeof requestedVersion !== "string") {
      throw new RpcError(-32602, "Missing MCP protocol version");
    }
    if (!SUPPORTED_MCP_VERSIONS.includes(requestedVersion as (typeof SUPPORTED_MCP_VERSIONS)[number])) {
      throw new RpcError(-32022, "Unsupported protocol version", {
        supported: SUPPORTED_MCP_VERSIONS,
        requested: requestedVersion,
      });
    }
    const instructions = await getInstructions();
    return wrapMcpResult(serverName, version, requestedVersion, {
      supportedVersions: SUPPORTED_MCP_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      instructions,
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.cacheScope !== undefined ? { cacheScope: options.cacheScope } : {}),
    });
  }
  if (method === "initialize") {
    const instructions = await getInstructions();
    return {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: serverName, version },
      instructions,
    };
  }
  return undefined;
}

export interface McpSessionCapability {
  readonly sessionID: string;
  readonly token: string;
  readonly tokenHash: Buffer;
}

export interface LoopbackMcpHttpServerOptions<TCap extends McpSessionCapability> {
  readonly label: string;
  readonly maxBodyBytes?: number;
  readonly formatError: (error: unknown) => string;
  readonly onRpc: (cap: TCap, message: any, signal: AbortSignal) => Promise<unknown>;
  readonly onNotification?: (cap: TCap, message: any) => Promise<void> | void;
}

/**
 * Isolated loopback HTTP MCP transport serving `/mcp/:sessionID` with Bearer token authentication.
 */
export class LoopbackMcpHttpServer<TCap extends McpSessionCapability> {
  private server?: http.Server;
  private boundPort = 0;
  private startPromise?: Promise<void>;
  private isDisposed = false;
  private readonly maxBodyBytes: number;
  private readonly capabilities = new Map<string, TCap>();

  constructor(private readonly options: LoopbackMcpHttpServerOptions<TCap>) {
    this.maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  }

  get port(): number {
    return this.boundPort;
  }

  get isRunning(): boolean {
    return Boolean(this.server && this.boundPort > 0 && !this.isDisposed);
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  setCapability(sessionID: string, cap: TCap): void {
    this.capabilities.set(sessionID, cap);
  }

  getCapability(sessionID: string): TCap | undefined {
    return this.capabilities.get(sessionID);
  }

  hasCapability(sessionID: string): boolean {
    return this.capabilities.has(sessionID);
  }

  deleteCapability(sessionID: string): boolean {
    return this.capabilities.delete(sessionID);
  }

  clearCapabilities(): void {
    this.capabilities.clear();
  }

  urlForSession(sessionID: string): string {
    if (this.boundPort <= 0) {
      throw new Error(`${this.options.label} HTTP server is not started`);
    }
    return `http://127.0.0.1:${this.boundPort}/mcp/${encodeURIComponent(sessionID)}`;
  }

  async ensureStarted(): Promise<number> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.server && this.boundPort > 0) return this.boundPort;
    if (this.startPromise) {
      await this.startPromise;
      return this.boundPort;
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server = server;

    this.startPromise = new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("close", onClose);
        this.startPromise = undefined;
        if (this.server === server) this.server = undefined;
        reject(err);
      };
      const onClose = () => {
        server.off("error", onError);
        this.startPromise = undefined;
        if (this.server === server) this.server = undefined;
        reject(new Error(`${this.options.label} HTTP server closed during startup`));
      };
      server.once("error", onError);
      server.once("close", onClose);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        server.off("close", onClose);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          this.startPromise = undefined;
          reject(new Error(`${this.options.label} failed to bind ephemeral loopback port`));
          return;
        }
        this.boundPort = addr.port;
        this.startPromise = undefined;
        resolve();
      });
    });

    await this.startPromise;
    return this.boundPort;
  }

  async dispose(): Promise<void> {
    this.isDisposed = true;
    this.capabilities.clear();
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    const server = this.server;
    this.server = undefined;
    this.boundPort = 0;
    this.startPromise = undefined;
    if (!server) return;
    try {
      (server as any).closeIdleConnections?.();
      (server as any).closeAllConnections?.();
    } catch {}
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1_000);
      timer.unref?.();
      try {
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  private writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
    });
    res.end(body);
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const match = /^\/mcp\/([^/]+)$/.exec(pathname);
    if (!match) {
      this.writeJson(res, 404, { error: "Not found" });
      return;
    }

    let sessionID: string;
    try {
      sessionID = decodeURIComponent(match[1]);
    } catch {
      this.writeJson(res, 400, { error: "Invalid session path" });
      return;
    }
    const cap = this.capabilities.get(sessionID);
    const authHeader = req.headers.authorization;
    const bearer =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!cap || !bearer || !crypto.timingSafeEqual(sha256(bearer), cap.tokenHash)) {
      this.writeJson(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method === "DELETE" || req.method === "GET") {
      this.writeJson(res, req.method === "DELETE" ? 200 : 405, {});
      return;
    }
    if (req.method !== "POST") {
      this.writeJson(res, 405, { error: "Method not allowed" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > this.maxBodyBytes) {
        this.writeJson(res, 413, { error: "Payload too large" });
        return;
      }
      chunks.push(buf);
    }

    let message: any;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      this.writeJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      this.writeJson(res, 400, {
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32600, message: "Invalid Request" },
      });
      return;
    }

    if (message.id === undefined || message.id === null) {
      try {
        await this.options.onNotification?.(cap, message);
      } catch {}
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202);
        res.end();
      }
      return;
    }

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) ac.abort();
    };
    res.on("close", onClose);

    try {
      const result = await this.options.onRpc(cap, message, ac.signal);
      this.writeJson(res, 200, { jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const errPayload =
        error instanceof RpcError
          ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
          : { code: -32603, message: this.options.formatError(error) };
      this.writeJson(res, 200, { jsonrpc: "2.0", id: message.id, error: errPayload });
    } finally {
      res.off("close", onClose);
    }
  }
}

/**
 * Decodes newline-delimited JSON chunks while guarding against unbounded partial-line growth.
 */
export function createNdjsonLineParser(
  onLine: (line: string) => void,
  options?: { readonly maxBytes?: number; readonly onOverflow?: () => void },
): { push(chunk: Buffer): void; flush(): string } {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const maxBytes = options?.maxBytes;

  return {
    push(chunk: Buffer) {
      buffer += decoder.write(chunk);
      if (maxBytes !== undefined && buffer.length > maxBytes) {
        buffer = "";
        options?.onOverflow?.();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) onLine(line);
      }
    },
    flush() {
      const tail = `${buffer}${decoder.end()}`.trim();
      buffer = "";
      return tail;
    },
  };
}
