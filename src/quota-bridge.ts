import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { fetchAgyQuotaStructured, formatAgyQuotaBuckets, scrubSecrets, type AgyQuotaBucket } from "./binary.js";
import { isAllowedLoopbackOrigin, isLoopbackHostHeader, sha256 } from "./mcp-http.js";

export const DEFAULT_QUOTA_BRIDGE_PORT = 0;
export const QUOTA_BRIDGE_PORT_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_PORT";
export const QUOTA_BRIDGE_TOKEN_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN";

export interface QuotaV1PercentRow {
  readonly kind: "percent";
  readonly name: string;
  readonly resultType: "quota";
  readonly percentRemaining: number;
  readonly label: string;
  readonly resetTimeIso?: string;
}

export interface QuotaV1Response {
  readonly version: "quota-v1";
  readonly entries: readonly QuotaV1PercentRow[];
}

export interface AgyQuotaBridgeOptions {
  readonly getAgyVersion: () => string | undefined;
  readonly authMethod?: string;
  readonly resolveAuth?: () => Promise<{ readonly authMethod?: string; readonly apiKey?: string; readonly identity?: string }>;
  readonly getQuotaPauseReason?: (authIdentity?: string) => string | undefined | Promise<string | undefined>;
  readonly onQuotaFetched?: (payload: {
    readonly entries: readonly QuotaV1PercentRow[];
    readonly text: string;
    readonly updatedAt: number;
  }) => void | Promise<void>;
  readonly cwd?: string;
  readonly port?: number;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
}

export interface AgyQuotaBridgeHandle {
  readonly url: string;
  readonly port: number;
  readonly requestedPort: number;
  readonly token: string;
  readonly active: boolean;
  readonly close: () => Promise<void>;
}

function shortenGroup(group: string): string {
  if (/gemini/i.test(group)) return "Gemini";
  if (/claude|gpt/i.test(group)) return "Claude/GPT";
  return group.trim();
}

function normalizeWindow(window: string): string {
  const stripped = window.trim().replace(/\s+Remaining$/i, "").trim();
  if (/five\s*hour|5\s*h(?:our)?/i.test(stripped)) return "5h";
  if (/week/i.test(stripped)) return "Weekly";
  return stripped;
}

function clampPercentRemaining(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** Converts structured agy quota buckets into a strict `quota-v1` payload. */
export function toQuotaV1Payload(buckets: readonly AgyQuotaBucket[]): QuotaV1Response {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  const entries: QuotaV1PercentRow[] = buckets.slice(0, 100).map((bucket) => {
    const shortGroup = shortenGroup(bucket.group);
    const shortWindow = normalizeWindow(bucket.window);
    const base = [shortGroup, shortWindow].filter((part) => part.length > 0).join(" ").trim() || "Quota";
    let count = (counts.get(base) ?? 0) + 1;
    let name = count === 1 ? base : `${base} (${count})`;
    while (used.has(name)) {
      count += 1;
      name = `${base} (${count})`;
    }
    counts.set(base, count);
    used.add(name);
    return {
      kind: "percent",
      name,
      resultType: "quota",
      percentRemaining: clampPercentRemaining(bucket.percentRemaining),
      label: name,
      ...(bucket.resetTimeIso !== undefined ? { resetTimeIso: bucket.resetTimeIso } : {}),
    };
  });
  return { version: "quota-v1", entries };
}

/** Resolves the quota bridge port: explicit option, then env, then ephemeral default 0. */
function resolvePort(optionsPort: number | undefined): number {
  if (optionsPort !== undefined && Number.isInteger(optionsPort) && optionsPort >= 0 && optionsPort <= 65535) {
    return optionsPort;
  }
  const raw = process.env[QUOTA_BRIDGE_PORT_ENV];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  return DEFAULT_QUOTA_BRIDGE_PORT; // 0 = ephemeral fallback
}

function listenOnce(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function resolveToken(optionsToken: string | undefined): { readonly token: string; readonly wroteEnvToken: boolean } {
  if (typeof optionsToken === "string" && optionsToken.length >= 32) return { token: optionsToken, wroteEnvToken: false };
  const fromEnv = process.env[QUOTA_BRIDGE_TOKEN_ENV];
  if (typeof fromEnv === "string" && fromEnv.length >= 32) return { token: fromEnv, wroteEnvToken: false };
  const token = randomBytes(32).toString("hex");
  process.env[QUOTA_BRIDGE_TOKEN_ENV] = token;
  return { token, wroteEnvToken: true };
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
  });
  res.end(body);
}

/** Starts a loopback HTTP bridge serving agy quota data as `quota-v1` JSON at `/quota`. */
export async function startAgyQuotaBridge(options: AgyQuotaBridgeOptions): Promise<AgyQuotaBridgeHandle> {
  const requestedPort = resolvePort(options.port);
  const { token, wroteEnvToken } = resolveToken(options.token);
  const tokenHash = sha256(token);

  const clearGeneratedEnvToken = (): void => {
    if (wroteEnvToken && process.env[QUOTA_BRIDGE_TOKEN_ENV] === token) {
      delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
    if (!isLoopbackHostHeader(req.headers.host)) return writeJson(res, 403, { error: "Forbidden host" });
    if (!isAllowedLoopbackOrigin(req.headers.origin)) return writeJson(res, 403, { error: "Forbidden origin" });

    const auth = req.headers.authorization;
    const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!bearer || !timingSafeEqual(sha256(bearer), tokenHash)) {
      return writeJson(res, 401, { error: "Unauthorized" });
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      return writeJson(res, 404, { error: "Not found" });
    }
    if (pathname !== "/quota") return writeJson(res, 404, { error: "Not found" });
    if (req.method !== "GET") return writeJson(res, 405, { error: "Method not allowed" });

    let authMethod = options.authMethod;
    let apiKey: string | undefined;
    let authIdentity: string | undefined;
    if (typeof options.resolveAuth === "function") {
      const resolved = await options.resolveAuth().catch(() => undefined);
      if (resolved) {
        authMethod = resolved.authMethod ?? authMethod;
        apiKey = resolved.apiKey;
        authIdentity = resolved.identity;
      }
    }
    if (typeof options.getQuotaPauseReason === "function") {
      const pauseReason = await Promise.resolve(options.getQuotaPauseReason(authIdentity)).catch(() => undefined);
      if (typeof pauseReason === "string" && pauseReason.trim()) {
        return writeJson(res, 503, { error: scrubSecrets(pauseReason.trim(), apiKey ? [apiKey] : undefined) });
      }
    }
    try {
      const snapshot = await fetchAgyQuotaStructured({
        authMethod,
        apiKey,
        cwd: options.cwd,
        agyVersion: options.getAgyVersion(),
        timeoutMs: options.timeoutMs ?? 10_000,
        cacheTtlMs: options.cacheTtlMs ?? 60_000,
      });
      if (snapshot.buckets.length === 0) {
        return writeJson(res, 503, { error: "No quota buckets returned by agy usage" });
      }
      const payload = toQuotaV1Payload(snapshot.buckets);
      if (typeof options.onQuotaFetched === "function") {
        const text = formatAgyQuotaBuckets(snapshot.buckets);
        void Promise.resolve(
          options.onQuotaFetched({
            entries: payload.entries,
            text,
            updatedAt: Date.now(),
          }),
        ).catch(() => {});
      }
      return writeJson(res, 200, payload);
    } catch (err) {
      return writeJson(res, 502, {
        error: scrubSecrets(err instanceof Error ? err.message : String(err), apiKey ? [apiKey] : undefined),
      });
    }
    } catch {
      writeJson(res, 500, { error: "Internal server error" });
    }
  };

  const server: Server = createServer((req, res) => void handleRequest(req, res));

  try {
    await listenOnce(server, requestedPort);
  } catch (err) {
    if ((err as { readonly code?: unknown })?.code === "EADDRINUSE" && requestedPort !== 0) {
      try {
        await listenOnce(server, 0);
      } catch (fallbackErr) {
        clearGeneratedEnvToken();
        throw fallbackErr;
      }
    } else {
      clearGeneratedEnvToken();
      throw err;
    }
  }

  server.unref();

  const address = server.address();
  const boundPort = address && typeof address === "object" ? address.port : requestedPort;

  let closed = false;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    clearGeneratedEnvToken();
    closePromise = (async () => {
      try {
        server.closeIdleConnections?.();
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
    })();
    return closePromise;
  };

  return {
    url: `http://127.0.0.1:${boundPort}/quota`,
    port: boundPort,
    requestedPort,
    token,
    get active(): boolean {
      return !closed;
    },
    close,
  };
}
