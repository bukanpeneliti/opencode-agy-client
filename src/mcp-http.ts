import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { AcpHttpMcpServer } from "./code-mode-config.js";
import { scrubDeepValue, scrubSecrets } from "./security.mjs";

export const MCP_SERVER_VERSION = "0.12.6";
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

export function mcpErrorResult(text: string, secrets?: readonly string[]): McpTextToolResult {
  return mcpTextResult(scrubSecrets(text, secrets ? [...secrets] : undefined), true);
}

export function mcpJsonResult(value: unknown, secrets?: readonly string[]): McpTextToolResult {
  return mcpTextResult(JSON.stringify(scrubDeepValue(value, secrets ? [...secrets] : undefined), null, 2));
}

export function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  while (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
  map.set(key, value);
}

export function singleFlight<K, T>(map: Map<K, Promise<T>>, key: K, fn: () => Promise<T>): Promise<T> {
  let promise = map.get(key);
  if (promise) return promise;
  promise = fn().finally(() => { if (map.get(key) === promise) map.delete(key); });
  map.set(key, promise);
  return promise;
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

const isEnoent = (err: unknown): boolean =>
  Boolean(err && typeof err === "object" && (err as NodeJS.ErrnoException).code === "ENOENT");

function stepParent(cur: string, missing: string[]): string | undefined {
  const parent = path.dirname(cur);
  if (parent === cur) return undefined;
  missing.unshift(path.basename(cur));
  return parent;
}

let cachedRealpathNative: typeof fs.realpath.native | undefined;
let cachedRealpathNativeAsync: ((value: string) => Promise<string>) | undefined;
function realpathAsync(value: string): Promise<string> {
  const native = fs.realpath.native;
  if (typeof native !== "function") return fs.promises.realpath(value);
  if (native !== cachedRealpathNative || !cachedRealpathNativeAsync) {
    cachedRealpathNative = native;
    cachedRealpathNativeAsync = promisify(native) as (p: string) => Promise<string>;
  }
  return cachedRealpathNativeAsync(value);
}

/** Resolves symlinks while preserving missing trailing path segments under the nearest existing ancestor. */
export function canonicalizePath(value: string): string {
  const resolved = path.resolve(value);
  const missing: string[] = [];
  for (let cur: string | undefined = resolved; cur !== undefined; cur = stepParent(cur, missing)) {
    try {
      const real = fs.realpathSync.native(cur);
      return missing.length === 0 ? real : path.join(real, ...missing);
    } catch (err) {
      if (!isEnoent(err)) return resolved;
    }
  }
  return resolved;
}

export async function canonicalizePathAsync(value: string): Promise<string> {
  const resolved = path.resolve(value);
  const missing: string[] = [];
  for (let cur: string | undefined = resolved; cur !== undefined; cur = stepParent(cur, missing)) {
    try {
      const real = await realpathAsync(cur);
      return missing.length === 0 ? real : path.join(real, ...missing);
    } catch (err) {
      if (!isEnoent(err)) return resolved;
    }
  }
  return resolved;
}

export const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const nonEmpty = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function readToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {};
  return isPlainRecord(raw) ? raw : undefined;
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
  onDisposed: (() => Error) | string,
  onRevoked?: (() => Error) | string,
): void {
  if (registry.disposed) throw typeof onDisposed === "function" ? onDisposed() : new Error(onDisposed);
  const current = registry.capabilities.get(capability.sessionID);
  if (current && current.token === capability.token) return;
  throw typeof onRevoked === "function" ? onRevoked() : new Error(typeof onRevoked === "string" ? onRevoked : String(onDisposed));
}

export function revokeSessionCapability<TCap extends McpSessionCapability>(
  server: { readonly capabilities: Map<string, TCap>; readonly revokeSession?: (sessionID: string) => boolean },
  sessionID: string,
): void {
  if (typeof server.revokeSession === "function") {
    server.revokeSession(sessionID);
    return;
  }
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

export function listenLoopback(server: http.Server, port: number, label = "Loopback HTTP server"): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const done = (fn: () => void) => { server.off("error", onErr); server.off("close", onClose); server.off("listening", onListen); fn(); };
    const onErr = (err: Error) => done(() => reject(err));
    const onClose = () => done(() => reject(new Error(`${label} HTTP server closed during startup`)));
    const onListen = () => done(() => {
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error(`${label} failed to bind loopback port`));
      else resolve(addr.port);
    });
    server.once("error", onErr).once("close", onClose).once("listening", onListen).listen(port, "127.0.0.1");
  });
}

type Timer = ReturnType<typeof setTimeout>;
export const clearTimers = (...timers: Array<Timer | undefined>): undefined => { for (const timer of timers) if (timer) clearTimeout(timer); return undefined; };
export const armTimer = (timer: Timer | undefined, fn: () => void, ms: number): Timer => {
  if (timer) return timer;
  const armed = setTimeout(fn, ms);
  armed.unref?.();
  return armed;
};

export async function closeNodeHttpServer(server: http.Server, timeoutMs = 1_000): Promise<void> {
  const closeAll = () => { try { server.closeAllConnections?.(); } catch {} };
  try { server.closeIdleConnections?.(); } catch {}
  await new Promise<void>((resolve) => {
    const timers = [armTimer(undefined, closeAll, Math.max(0, Math.min(100, timeoutMs))), armTimer(undefined, () => { closeAll(); resolve(); }, timeoutMs)];
    const finish = () => { clearTimers(...timers); resolve(); };
    try { server.close(finish); } catch { finish(); }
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
  private readonly inFlightRequests = new Map<string, Set<AbortController>>();
  private readonly issueLocks = new Map<string, Promise<unknown>>();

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

  issueCapability(options: IssueCapabilityOptions<TCap>): Promise<TCap> {
    if (this.isDisposed) return Promise.reject(new Error(`${this.options.label} has been disposed`));
    const next = (this.issueLocks.get(options.sessionID) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.issueCapabilityLocked(options));
    this.issueLocks.set(options.sessionID, next);
    const cleanup = () => { if (this.issueLocks.get(options.sessionID) === next) this.issueLocks.delete(options.sessionID); };
    void next.then(cleanup, cleanup);
    return next;
  }

  private async issueCapabilityLocked(options: IssueCapabilityOptions<TCap>): Promise<TCap> {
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

  revokeSession(sessionID: string): boolean {
    const removed = this.capabilities.delete(sessionID);
    this.abortSessionInFlightRequests(sessionID);
    return removed;
  }

  async issueCwdServer(
    options: {
      readonly sessionID: string;
      readonly cwd: string;
      readonly serverName: string;
      readonly returnUndefinedOnDisposed?: boolean;
      readonly canReuse?: (existing: TCap) => boolean;
      readonly onBeforeRotate?: (existing: TCap) => Promise<void> | void;
      readonly tokenEncoding?: "hex" | "base64url";
      readonly create?: (base: McpSessionCapability & { readonly cwd: string }) => TCap;
    },
  ): Promise<AcpHttpMcpServer | undefined> {
    const cwd = path.resolve(options.cwd);
    const { sessionID, serverName, canReuse, create, ...rest } = options;
    return this.issueSessionServer({
      ...rest,
      sessionID,
      serverName,
      canReuse: canReuse ?? ((existing) => {
        const existingCwd = (existing as { readonly cwd?: unknown }).cwd;
        return typeof existingCwd === "string" && normalizePathKey(existingCwd) === normalizePathKey(cwd);
      }),
      create: (base) => (create ? create({ ...base, cwd }) : ({ ...base, cwd } as unknown as TCap)),
    });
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
      cap = await this.issueCapability(options);
    } catch (err) {
      if (options.returnUndefinedOnDisposed && this.isDisposed) return undefined;
      throw err;
    }
    if (this.isDisposed) return failOrUndefined();
    return { type: "http", name: options.serverName, url: this.urlForSession(options.sessionID), headers: [{ name: "Authorization", value: `Bearer ${cap.token}` }] };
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
      this.startPromise = listenLoopback(server, 0, this.options.label).then(
        (port) => { this.startPromise = undefined; this.boundPort = port; },
        (err) => { this.startPromise = undefined; if (this.server === server) this.server = undefined; throw err; },
      );
    }
    await this.startPromise;
    if (this.isDisposed || !this.server || this.boundPort <= 0) throw new Error(`${this.options.label} has been disposed`);
    return this.boundPort;
  }

  private requestKey = (sessionID: string, id: string | number) => `${sessionID}\0${typeof id}:${String(id)}`;

  private abortSessionInFlightRequests(sessionID: string): void {
    const prefix = `${sessionID}\0`;
    for (const [key, controllers] of [...this.inFlightRequests]) {
      if (!key.startsWith(prefix)) continue;
      this.inFlightRequests.delete(key);
      for (const ac of [...controllers]) ac.abort();
    }
  }

  private abortInFlightRequests(): void {
    for (const [key, controllers] of [...this.inFlightRequests]) { this.inFlightRequests.delete(key); for (const ac of [...controllers]) ac.abort(); }
  }

  dispose(): Promise<void> {
    this.isDisposed = true;
    this.capabilities.clear();
    this.issueLocks.clear();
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
      if (req.method === "DELETE") {
        this.revokeSession(sessionID);
        return writeJsonHttpResponse(res, 200, {});
      }
      if (req.method === "GET") return writeJsonHttpResponse(res, 405, {});
      if (req.method !== "POST") return jsonErr(405, "Method not allowed");

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      try {
        for await (const chunk of req) {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          if ((totalBytes += buf.byteLength) > this.maxBodyBytes) {
            res.setHeader("Connection", "close");
            return jsonErr(413, "Payload too large");
          }
          chunks.push(buf);
        }
      } catch {
        return jsonErr(400, "Request stream error");
      }

      const active = this.capabilities.get(sessionID);
      if (!active || active.token !== cap.token || !verifyBearerAuthorization(req.headers.authorization, active.tokenHash)) {
        return jsonErr(401, "Unauthorized");
      }

      const bodyBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
      let message: any;
      try { message = JSON.parse(bodyBuf.toString("utf8")); } catch { return rpcErr(400, null, -32700, "Parse error"); }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcErr(400, message?.id, -32600, "Invalid Request");
      if (message.id === undefined || message.id === null) {
        if (message.method === "notifications/cancelled" && message.params && typeof message.params === "object") {
          const requestId = (message.params as { requestId?: unknown }).requestId;
          if (typeof requestId === "string" || typeof requestId === "number") {
            const controllers = this.inFlightRequests.get(this.requestKey(sessionID, requestId));
            for (const ac of [...(controllers ?? [])]) ac.abort();
          }
        }
        if (!res.writableEnded && !res.destroyed) { res.writeHead(202); res.end(); }
        return;
      }

      const ac = new AbortController();
      const reqKey = typeof message.id === "string" || typeof message.id === "number" ? this.requestKey(sessionID, message.id) : undefined;
      let reqSet: Set<AbortController> | undefined;
      if (reqKey) {
        reqSet = this.inFlightRequests.get(reqKey);
        if (!reqSet) {
          reqSet = new Set();
          this.inFlightRequests.set(reqKey, reqSet);
        }
        reqSet.add(ac);
      }
      const onClose = () => { if (!res.writableFinished) ac.abort(); };
      res.on("close", onClose);
      try {
        writeJsonHttpResponse(res, 200, { jsonrpc: "2.0", id: message.id, result: await this.options.onRpc(cap, message, ac.signal) });
      } catch (err) {
        if (err instanceof RpcError) rpcErr(200, message.id, err.code, err.message, err.data);
        else rpcErr(200, message.id, -32603, this.options.formatError(err));
      } finally {
        res.off("close", onClose);
        if (reqKey && reqSet) {
          reqSet.delete(ac);
          if (reqSet.size === 0 && this.inFlightRequests.get(reqKey) === reqSet) this.inFlightRequests.delete(reqKey);
        }
      }
    } catch {
      jsonErr(500, "Internal server error");
    }
  }
}

export abstract class LoopbackMcpBridgeHost<TCap extends McpSessionCapability & { cwd: string }> {
  protected readonly httpServer: LoopbackMcpHttpServer<TCap>;
  constructor(
    protected readonly serverName: string,
    onRpc: (cap: TCap, message: any, signal: AbortSignal) => Promise<unknown>,
    protected enabled = true,
  ) {
    this.httpServer = new LoopbackMcpHttpServer<TCap>({
      label: serverName, maxBodyBytes: 1024 * 1024,
      formatError: (err) => scrubSecrets(err instanceof Error ? err.message : String(err)),
      onRpc,
    });
  }
  get isEnabled(): boolean { return this.enabled; }
  protected issueBridgeServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    return this.httpServer.issueCwdServer({ sessionID, cwd, serverName: this.serverName, returnUndefinedOnDisposed: true });
  }
  async revokeSession(sessionID: string): Promise<void> { this.httpServer.revokeSession(sessionID); }
  protected assertCapabilityActive(cap: TCap): void {
    assertCapabilityActive(this.httpServer, cap, `${this.serverName} host has been shut down`, `${this.serverName} session access was revoked`);
  }
  protected getBaseStatusInfo(): { readonly enabled: boolean; readonly activeSessions: number } {
    return { enabled: this.enabled, activeSessions: this.httpServer.capabilities.size };
  }
  protected async disposeBridge(): Promise<void> {
    this.enabled = false;
    await this.httpServer.dispose();
  }
}

export function createNdjsonLineParser(
  onLine: (line: string) => void,
  options?: { readonly maxBytes?: number; readonly onOverflow?: () => void; readonly raw?: boolean; readonly maxLineChars?: number },
): { push(chunk: Buffer): void; flush(): void } {
  const decoder = new StringDecoder("utf8"), maxBytes = options?.maxBytes, raw = options?.raw === true, maxChars = options?.maxLineChars;
  let chunks: string[] = [], pendingBytes = 0;
  const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");
  const exceedsMax = (s: string, limit: number) => s.length > limit || (s.length * 3 > limit && utf8Bytes(s) > limit);
  const reset = () => { chunks = []; pendingBytes = 0; };
  const capTail = (s: string) => (maxChars !== undefined && s.length > maxChars ? s.slice(-maxChars) : s);
  const append = (s: string, accumulate = true) => {
    chunks.push(s);
    pendingBytes = accumulate ? pendingBytes + utf8Bytes(s) : utf8Bytes(s);
    if (raw) { const joined = capTail(chunks.join("")); chunks = joined ? [joined] : []; pendingBytes = utf8Bytes(joined); }
    if (maxBytes !== undefined && pendingBytes > maxBytes) { reset(); options?.onOverflow?.(); }
  };
  const writeLine = (rawLine: string): boolean => {
    const line = raw ? capTail(rawLine.replace(/\r$/, "")) : rawLine.trim();
    if (raw) { if (line.trim()) onLine(line); return true; }
    if (maxBytes !== undefined && exceedsMax(line, maxBytes)) { options?.onOverflow?.(); return false; }
    if (line.length > 0) onLine(line);
    return true;
  };
  return {
    push(chunk: Buffer) {
      const decoded = decoder.write(chunk);
      if (decoded.length === 0) return;
      let cursor = 0, nl = decoded.indexOf("\n");
      if (nl === -1) return append(decoded);
      while (nl !== -1) {
        const segment = decoded.slice(cursor, nl);
        cursor = nl + 1;
        const rawLine = chunks.length > 0 ? (chunks.push(segment), chunks.join("")) : segment;
        reset();
        if (!writeLine(rawLine)) return;
        nl = decoded.indexOf("\n", cursor);
      }
      if (cursor < decoded.length) append(decoded.slice(cursor), false);
    },
    flush() {
      const rest = decoder.end();
      if (raw) { const line = chunks.join("") + rest; reset(); if (line.length > 0) onLine(line); return; }
      if (rest) append(rest, false);
    },
  };
}
