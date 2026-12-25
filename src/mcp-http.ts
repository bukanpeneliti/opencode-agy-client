import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AcpHttpMcpServer } from "./code-mode-config.js";

export const MCP_SERVER_VERSION = "0.12.2";
const MCP_MAX_STRING_ARG_CHARS = 512;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const MCP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface McpTextToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly isError?: boolean;
}

type ValidatedMcpInput<T> = { readonly value: T } | { readonly error: string };

export interface McpSessionCapability {
  readonly sessionID: string;
  readonly token: string;
  readonly tokenHash: Buffer;
}

type IssueCapabilityOptions<TCap extends McpSessionCapability> = {
  readonly sessionID: string;
  readonly canReuse?: (existing: TCap) => boolean;
  readonly onBeforeRotate?: (existing: TCap) => Promise<void> | void;
  readonly tokenEncoding?: "hex" | "base64url";
  readonly create: (base: McpSessionCapability) => TCap;
};

interface McpCapabilityRegistry<TCap extends McpSessionCapability> {
  readonly disposed: boolean;
  readonly capabilities: ReadonlyMap<string, TCap>;
}

export const sha256 = (value: string): Buffer => crypto.createHash("sha256").update(value, "utf8").digest();

export function mcpTextResult(text: string, isError?: boolean): McpTextToolResult {
  return isError === undefined ? { content: [{ type: "text", text }] } : { content: [{ type: "text", text }], isError };
}

export function mcpObjectSchema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required: [...required] } : {}),
    additionalProperties: false,
  };
}

export function normalizePathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Resolves symlinks while preserving missing trailing path segments under the nearest existing ancestor. */
export function canonicalizePath(value: string): string {
  const resolved = path.resolve(value);
  const isEnoent = (err: unknown) => Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
  try {
    return fs.realpathSync.native(resolved);
  } catch (err) {
    if (!isEnoent(err)) return resolved;
  }
  const missing: string[] = [];
  let cur = resolved;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    missing.unshift(path.basename(cur));
    cur = parent;
    try {
      return path.join(fs.realpathSync.native(cur), ...missing);
    } catch (err) {
      if (!isEnoent(err)) return resolved;
    }
  }
}

export async function canonicalizePathAsync(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const isEnoent = (err: unknown) => Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");
  try {
    return await fs.promises.realpath(resolved);
  } catch (err) {
    if (!isEnoent(err)) return resolved;
  }
  const missing: string[] = [];
  let cur = resolved;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    missing.unshift(path.basename(cur));
    cur = parent;
    try {
      return path.join(await fs.promises.realpath(cur), ...missing);
    } catch (err) {
      if (!isEnoent(err)) return resolved;
    }
  }
}

export function readToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {};
  return typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
}

export function validateMcpStringArg(raw: unknown, field: string): ValidatedMcpInput<string> {
  if (typeof raw !== "string") return { error: `Parameter "${field}" must be a string.` };
  const value = raw.trim();
  if (!value) return { error: `Parameter "${field}" must be a non-empty string.` };
  if (value.length > MCP_MAX_STRING_ARG_CHARS) {
    return { error: `Parameter "${field}" exceeds the ${MCP_MAX_STRING_ARG_CHARS}-character limit.` };
  }
  return MCP_CONTROL_CHARS_RE.test(value) ? { error: `Parameter "${field}" contains control characters.` } : { value };
}

export function validateOptionalBooleanArg(raw: unknown, field: string): ValidatedMcpInput<boolean | undefined> {
  if (raw === undefined) return { value: undefined };
  if (typeof raw === "boolean") return { value: raw };
  return { error: `Parameter "${field}" must be a boolean.` };
}

export function validateMcpArgumentKeys(
  args: Record<string, unknown>,
  allowed: readonly string[],
): ValidatedMcpInput<Record<string, unknown>> {
  const unknownKey = Object.keys(args).find((key) => !allowed.includes(key));
  return unknownKey
    ? { error: `Unknown argument "${unknownKey}". Accepted arguments: ${allowed.length > 0 ? allowed.join(", ") : "none"}.` }
    : { value: args };
}

export async function dispatchMcpRpc(options: {
  readonly serverName: string;
  readonly message: any;
  readonly getInstructions: () => Promise<string> | string;
  readonly listTools: () => Promise<ReadonlyArray<Record<string, unknown>>> | ReadonlyArray<Record<string, unknown>>;
  readonly callTool: (toolName: string, rawArgs: unknown) => Promise<unknown> | unknown;
}): Promise<unknown> {
  const method = String(options.message.method);
  const params = options.message.params ?? {};
  if (method === "shutdown" || method === "exit" || method === "ping") return {};
  if (method === "initialize") {
    return {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: options.serverName, version: MCP_SERVER_VERSION },
      instructions: await options.getInstructions(),
    };
  }
  if (method === "tools/list") return { tools: await options.listTools() };
  if (method === "tools/call") return options.callTool(typeof params?.name === "string" ? params.name : "", params?.arguments);
  throw new RpcError(-32601, `Method not found: ${method}`);
}

export function assertCapabilityActive<TCap extends McpSessionCapability>(
  registry: McpCapabilityRegistry<TCap>,
  capability: TCap,
  onDisposed: () => Error,
  onRevoked: () => Error,
): void {
  if (registry.disposed) throw onDisposed();
  const current = registry.capabilities.get(capability.sessionID);
  if (!current || current.token !== capability.token) throw onRevoked();
}

export function revokeSessionCapability<TCap extends McpSessionCapability>(
  server: { readonly capabilities: Map<string, TCap> },
  sessionID: string,
): void {
  server.capabilities.delete(sessionID);
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  const t = host?.trim().toLowerCase() ?? "";
  if (!t) return false;
  if (t.startsWith("[")) {
    const end = t.indexOf("]");
    const after = end > 1 ? t.slice(end + 1) : "";
    return end > 1 && (!after || /^:\d+$/.test(after)) && ALLOWED_LOOPBACK_HOSTS.has(t.slice(1, end));
  }
  const colon = t.indexOf(":");
  const name = colon === -1 ? t : t.indexOf(":", colon + 1) === -1 && /^\d+$/.test(t.slice(colon + 1)) ? t.slice(0, colon) : t;
  return ALLOWED_LOOPBACK_HOSTS.has(name);
}

export function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin?.trim()) return true;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase());
  } catch {
    return false;
  }
}

export function verifyBearerAuthorization(authHeader: unknown, expectedHash: Buffer): boolean {
  const bearer = typeof authHeader === "string" && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  return Boolean(bearer && crypto.timingSafeEqual(sha256(bearer), expectedHash));
}

export function writeJsonHttpResponse(res: http.ServerResponse, status: number, payload: unknown, utf8ContentType = false): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": utf8ContentType ? "application/json; charset=utf-8" : "application/json",
    "Content-Length": String(body.byteLength),
  });
  res.end(body);
}

export async function closeNodeHttpServer(server: http.Server, timeoutMs = 1_000): Promise<void> {
  try {
    (server as any).closeIdleConnections?.();
  } catch {}
  await new Promise<void>((resolve) => {
    const graceMs = Math.max(0, Math.min(100, timeoutMs));
    const graceTimer = setTimeout(() => {
      try {
        (server as any).closeAllConnections?.();
      } catch {}
    }, graceMs);
    graceTimer.unref?.();
    const timer = setTimeout(() => {
      try {
        (server as any).closeAllConnections?.();
      } catch {}
      resolve();
    }, timeoutMs);
    timer.unref?.();
    try {
      server.close(() => {
        clearTimeout(graceTimer);
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(graceTimer);
      clearTimeout(timer);
      resolve();
    }
  });
}

export class LoopbackMcpHttpServer<TCap extends McpSessionCapability> {
  readonly capabilities = new Map<string, TCap>();
  private server?: http.Server;
  private boundPort = 0;
  private startPromise?: Promise<void>;
  private disposePromise?: Promise<void>;
  private isDisposed = false;
  private readonly maxBodyBytes: number;
  private readonly inFlightRequests = new Map<string, AbortController>();

  constructor(
    private readonly options: {
      readonly label: string;
      readonly maxBodyBytes?: number;
      readonly formatError: (error: unknown) => string;
      readonly onRpc: (cap: TCap, message: any, signal: AbortSignal) => Promise<unknown>;
    },
  ) {
    this.maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  urlForSession(sessionID: string): string {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.boundPort <= 0) throw new Error(`${this.options.label} HTTP server is not started`);
    return `http://127.0.0.1:${this.boundPort}/mcp/${encodeURIComponent(sessionID)}`;
  }

  async issueCapability(options: IssueCapabilityOptions<TCap>): Promise<TCap> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    const existing = this.capabilities.get(options.sessionID);
    if (existing && (options.canReuse ? options.canReuse(existing) : true)) {
      const reused = options.create({ sessionID: options.sessionID, token: existing.token, tokenHash: existing.tokenHash });
      this.capabilities.set(options.sessionID, reused);
      return reused;
    }
    if (existing && options.onBeforeRotate) {
      await options.onBeforeRotate(existing);
      if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    }
    const token = crypto.randomBytes(32).toString(options.tokenEncoding ?? "hex");
    const created = options.create({ sessionID: options.sessionID, token, tokenHash: sha256(token) });
    this.capabilities.set(options.sessionID, created);
    return created;
  }

  async issueSessionServer(
    options: IssueCapabilityOptions<TCap> & { readonly serverName: string; readonly returnUndefinedOnDisposed?: boolean },
  ): Promise<AcpHttpMcpServer | undefined> {
    const failOrUndefined = () => {
      if (options.returnUndefinedOnDisposed) return undefined;
      throw new Error(`${this.options.label} has been disposed`);
    };
    if (this.isDisposed) return failOrUndefined();
    let cap: TCap;
    try {
      await this.ensureStarted();
      if (this.isDisposed) return failOrUndefined();
      cap = await this.issueCapability(options);
    } catch (err) {
      if (options.returnUndefinedOnDisposed && this.isDisposed) return undefined;
      throw err;
    }
    if (this.isDisposed) return failOrUndefined();
    return {
      type: "http",
      name: options.serverName,
      url: this.urlForSession(options.sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${cap.token}` }],
    };
  }

  async ensureStarted(): Promise<number> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.server && this.boundPort > 0) return this.boundPort;
    if (!this.startPromise) {
      const server = http.createServer((req, res) => void this.handleHttpRequest(req, res));
      // Keep idle sockets open past Go's 90s DefaultTransport IdleConnTimeout and leave RPC deadlines to onRpc/AbortSignal.
      server.keepAliveTimeout = 120_000;
      server.headersTimeout = 125_000;
      server.requestTimeout = 0;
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
    if (this.isDisposed || !this.server || this.boundPort <= 0) throw new Error(`${this.options.label} has been disposed`);
    return this.boundPort;
  }

  private abortInFlightRequests(): void {
    for (const [key, ac] of [...this.inFlightRequests]) {
      this.inFlightRequests.delete(key);
      ac.abort();
    }
  }

  dispose(): Promise<void> {
    this.isDisposed = true;
    this.capabilities.clear();
    this.abortInFlightRequests();
    return (this.disposePromise ??= (async () => {
      if (this.startPromise) await this.startPromise.catch(() => {});
      const server = this.server;
      this.server = undefined;
      this.boundPort = 0;
      this.startPromise = undefined;
      if (server) await closeNodeHttpServer(server, 1_000);
    })());
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const jsonErr = (status: number, error: string) => writeJsonHttpResponse(res, status, { error });
    const rpcErr = (status: number, id: unknown, code: number, message: string, data?: unknown) =>
      writeJsonHttpResponse(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
    try {
      const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
      if (!isLoopbackHostHeader(host)) return jsonErr(403, "Forbidden host");
      const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
      if (!isAllowedLoopbackOrigin(origin)) return jsonErr(403, "Forbidden origin");
      let pathname: string;
      try { pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname; } catch { return jsonErr(400, "Invalid request URL"); }
      const match = /^\/mcp\/([^/]+)$/.exec(pathname);
      if (!match) return jsonErr(404, "Not found");
      let sessionID: string;
      try { sessionID = decodeURIComponent(match[1]); } catch { return jsonErr(400, "Invalid session path"); }
      const cap = this.capabilities.get(sessionID);
      if (!cap || !verifyBearerAuthorization(req.headers.authorization, cap.tokenHash)) return jsonErr(401, "Unauthorized");
      if (req.method === "DELETE" || req.method === "GET") return writeJsonHttpResponse(res, req.method === "DELETE" ? 200 : 405, {});
      if (req.method !== "POST") return jsonErr(405, "Method not allowed");

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      try {
        for await (const chunk of req) {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          if ((totalBytes += buf.byteLength) > this.maxBodyBytes) return jsonErr(413, "Payload too large");
          chunks.push(buf);
        }
      } catch {
        return jsonErr(400, "Request stream error");
      }

      const bodyBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      let message: any;
      try { message = JSON.parse(bodyBuf.toString("utf8")); } catch { return rpcErr(400, null, -32700, "Parse error"); }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcErr(400, message?.id, -32600, "Invalid Request");
      if (message.id === undefined || message.id === null) {
        if (message.method === "notifications/cancelled" && message.params && typeof message.params === "object") {
          const requestId = (message.params as { requestId?: unknown }).requestId;
          if (typeof requestId === "string" || typeof requestId === "number") {
            this.inFlightRequests.get(`${sessionID}\0${String(requestId)}`)?.abort();
          }
        }
        if (!res.writableEnded && !res.destroyed) { res.writeHead(202); res.end(); }
        return;
      }

      const ac = new AbortController();
      const reqKey = typeof message.id === "string" || typeof message.id === "number" ? `${sessionID}\0${String(message.id)}` : undefined;
      if (reqKey) this.inFlightRequests.set(reqKey, ac);
      const onClose = () => { if (!res.writableFinished) ac.abort(); };
      res.on("close", onClose);
      try {
        writeJsonHttpResponse(res, 200, { jsonrpc: "2.0", id: message.id, result: await this.options.onRpc(cap, message, ac.signal) });
      } catch (err) {
        if (err instanceof RpcError) rpcErr(200, message.id, err.code, err.message, err.data);
        else rpcErr(200, message.id, -32603, this.options.formatError(err));
      } finally {
        res.off("close", onClose);
        if (reqKey && this.inFlightRequests.get(reqKey) === ac) this.inFlightRequests.delete(reqKey);
      }
    } catch {
      jsonErr(500, "Internal server error");
    }
  }
}

export function createNdjsonLineParser(
  onLine: (line: string) => void,
  options?: { readonly maxBytes?: number; readonly onOverflow?: () => void },
): { push(chunk: Buffer): void } {
  const decoder = new StringDecoder("utf8");
  let chunks: string[] = [];
  let pendingBytes = 0;
  const maxBytes = options?.maxBytes;
  const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");
  const exceedsMax = (s: string, limit: number) =>
    s.length > limit || (s.length * 3 > limit && utf8Bytes(s) > limit);
  const reset = () => {
    chunks = [];
    pendingBytes = 0;
  };
  return {
    push(chunk: Buffer) {
      const decoded = decoder.write(chunk);
      if (decoded.length === 0) return;
      let cursor = 0;
      let nl = decoded.indexOf("\n", cursor);
      if (nl === -1) {
        chunks.push(decoded);
        pendingBytes += utf8Bytes(decoded);
        if (maxBytes !== undefined && pendingBytes > maxBytes) {
          reset();
          options?.onOverflow?.();
        }
        return;
      }
      while (nl !== -1) {
        const segment = decoded.slice(cursor, nl);
        cursor = nl + 1;
        const rawLine = chunks.length > 0 ? (chunks.push(segment), chunks.join("")) : segment;
        reset();
        const line = rawLine.trim();
        if (maxBytes !== undefined && exceedsMax(line, maxBytes)) {
          options?.onOverflow?.();
          return;
        }
        if (line.length > 0) onLine(line);
        nl = decoded.indexOf("\n", cursor);
      }
      if (cursor < decoded.length) {
        const tail = decoded.slice(cursor);
        chunks.push(tail);
        pendingBytes = utf8Bytes(tail);
        if (maxBytes !== undefined && pendingBytes > maxBytes) {
          reset();
          options?.onOverflow?.();
        }
      }
    },
  };
}
