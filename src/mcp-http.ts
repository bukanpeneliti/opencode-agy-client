import crypto from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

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

/** Handles standard MCP initialization and lifecycle methods shared by HTTP MCP servers. */
export async function dispatchBaseMcpMethod(options: {
  readonly serverName: string;
  readonly version: string;
  readonly method: string;
  readonly params: any;
  readonly getInstructions: () => Promise<string> | string;
}): Promise<unknown | undefined> {
  const { serverName, version, method, params, getInstructions } = options;
  if (method === "shutdown" || method === "exit" || method === "ping") return {};
  if (method === "initialize") {
    return {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: serverName, version },
      instructions: await getInstructions(),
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

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function extractHostHeaderHostname(host: string): string | undefined {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket <= 1) return undefined;
    const after = trimmed.slice(endBracket + 1);
    if (after && !/^:\d+$/.test(after)) return undefined;
    return trimmed.slice(1, endBracket);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) return trimmed;
  if (trimmed.indexOf(":", colonIdx + 1) !== -1) return trimmed === "::1" ? "::1" : undefined;
  const port = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(port)) return undefined;
  return trimmed.slice(0, colonIdx);
}

/** Validates that an explicit Host header targets a loopback hostname regardless of port. Missing Host headers are rejected. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  const hostname = extractHostHeaderHostname(host);
  return Boolean(hostname && ALLOWED_LOOPBACK_HOSTS.has(hostname));
}

/** Validates that an Origin header, if present, is an http/https loopback origin. */
export function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === "") return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return ALLOWED_LOOPBACK_HOSTS.has(hostname);
}

/** Isolated loopback HTTP MCP transport serving `/mcp/:sessionID` with Bearer token authentication. */
export class LoopbackMcpHttpServer<TCap extends McpSessionCapability> {
  readonly capabilities = new Map<string, TCap>();
  private server?: http.Server;
  private boundPort = 0;
  private startPromise?: Promise<void>;
  private isDisposed = false;
  private readonly maxBodyBytes: number;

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

  urlForSession(sessionID: string): string {
    if (this.boundPort <= 0) throw new Error(`${this.options.label} HTTP server is not started`);
    return `http://127.0.0.1:${this.boundPort}/mcp/${encodeURIComponent(sessionID)}`;
  }

  async ensureStarted(): Promise<number> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.server && this.boundPort > 0) return this.boundPort;
    if (!this.startPromise) {
      const server = http.createServer((req, res) => void this.handleHttpRequest(req, res));
      this.server = server;
      this.startPromise = new Promise<void>((resolve, reject) => {
        const fail = (err: Error) => {
          server.off("error", fail);
          server.off("close", onClose);
          this.startPromise = undefined;
          if (this.server === server) this.server = undefined;
          reject(err);
        };
        const onClose = () => fail(new Error(`${this.options.label} HTTP server closed during startup`));
        server.once("error", fail);
        server.once("close", onClose);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", fail);
          server.off("close", onClose);
          const addr = server.address();
          this.startPromise = undefined;
          if (!addr || typeof addr === "string") {
            reject(new Error(`${this.options.label} failed to bind ephemeral loopback port`));
            return;
          }
          this.boundPort = addr.port;
          resolve();
        });
      });
    }
    await this.startPromise;
    return this.boundPort;
  }

  async dispose(): Promise<void> {
    this.isDisposed = true;
    this.capabilities.clear();
    if (this.startPromise) await this.startPromise.catch(() => {});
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

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
      if (!isLoopbackHostHeader(hostHeader)) return this.writeJson(res, 403, { error: "Forbidden host" });
      const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
      if (!isAllowedLoopbackOrigin(originHeader)) return this.writeJson(res, 403, { error: "Forbidden origin" });

      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        return this.writeJson(res, 400, { error: "Invalid request URL" });
      }
      const match = /^\/mcp\/([^/]+)$/.exec(pathname);
      if (!match) return this.writeJson(res, 404, { error: "Not found" });

      let sessionID: string;
      try {
        sessionID = decodeURIComponent(match[1]);
      } catch {
        return this.writeJson(res, 400, { error: "Invalid session path" });
      }

      const cap = this.capabilities.get(sessionID);
      const auth = req.headers.authorization;
      const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!cap || !bearer || !crypto.timingSafeEqual(sha256(bearer), cap.tokenHash)) {
        return this.writeJson(res, 401, { error: "Unauthorized" });
      }
      if (req.method === "DELETE" || req.method === "GET") {
        return this.writeJson(res, req.method === "DELETE" ? 200 : 405, {});
      }
      if (req.method !== "POST") return this.writeJson(res, 405, { error: "Method not allowed" });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let payloadTooLarge = false;
      try {
        for await (const chunk of req) {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > this.maxBodyBytes) {
            payloadTooLarge = true;
            break;
          }
          chunks.push(buf);
        }
      } catch {
        return this.writeJson(res, 400, { error: "Request stream error" });
      }
      if (payloadTooLarge) return this.writeJson(res, 413, { error: "Payload too large" });

      let message: any;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return this.writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        return this.writeJson(res, 400, {
          jsonrpc: "2.0",
          id: message?.id ?? null,
          error: { code: -32600, message: "Invalid Request" },
        });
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
    } catch {
      this.writeJson(res, 500, { error: "Internal server error" });
    }
  }
}

/** Decodes newline-delimited JSON chunks while guarding against unbounded partial-line growth. */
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
