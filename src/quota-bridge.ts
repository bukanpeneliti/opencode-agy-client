import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  fetchAgyQuotaStructured,
  formatAgyQuotaBuckets,
  normalizeQuotaWindow,
  scrubSecrets,
  shortenQuotaGroup,
  type AgyQuotaBucket,
} from "./binary.js";
import {
  closeNodeHttpServer,
  isAllowedLoopbackOrigin,
  isLoopbackHostHeader,
  sha256,
  verifyBearerAuthorization,
  writeJsonHttpResponse,
} from "./mcp-http.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

export const QUOTA_BRIDGE_PORT_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_PORT";
export const QUOTA_BRIDGE_TOKEN_ENV = "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN";

interface QuotaV1PercentRow {
  readonly kind: "percent";
  readonly name: string;
  readonly resultType: "quota";
  readonly percentRemaining: number;
  readonly label: string;
  readonly resetTimeIso?: string;
}

interface QuotaV1Response {
  readonly version: "quota-v1";
  readonly entries: readonly QuotaV1PercentRow[];
}

interface AgyQuotaBridgeOptions {
  readonly getAgyVersion: () => string | undefined;
  readonly authMethod?: string;
  readonly getAuthMethod?: () => string | undefined;
  readonly resolveAuth?: () => Promise<{ readonly authMethod?: string; readonly apiKey?: string; readonly identity?: string }>;
  readonly getQuotaPauseReason?: (authIdentity?: string) => string | undefined | Promise<string | undefined>;
  readonly onQuotaFetched?: (payload: {
    readonly entries: readonly QuotaV1PercentRow[];
    readonly text: string;
    readonly updatedAt: number;
  }) => void | Promise<void>;
  readonly onQuotaError?: (err: unknown) => void | Promise<void>;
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
  readonly wroteEnvToken: boolean;
  readonly active: boolean;
  readonly close: () => Promise<void>;
}

export function isValidQuotaBridgePort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535;
}

export function parseEnvQuotaBridgePort(raw: string | undefined): number | undefined {
  const text = raw?.trim();
  if (!text) return undefined;
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

export function isValidQuotaBridgeToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= QUOTA_BRIDGE_TOKEN_MIN_LENGTH && value === value.trim();
}

export function toQuotaV1Payload(buckets: readonly AgyQuotaBucket[]): QuotaV1Response {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  const entries: QuotaV1PercentRow[] = buckets.slice(0, 100).map((bucket) => {
    const base = [shortenQuotaGroup(bucket.group), normalizeQuotaWindow(bucket.window)].filter(Boolean).join(" ").trim() || "Quota";
    let count = (counts.get(base) ?? 0) + 1;
    let name = count === 1 ? base : `${base} (${count})`;
    while (used.has(name)) name = `${base} (${++count})`;
    counts.set(base, count);
    used.add(name);
    return {
      kind: "percent",
      name,
      resultType: "quota",
      percentRemaining: Number.isFinite(bucket.percentRemaining) ? Math.min(100, Math.max(0, bucket.percentRemaining)) : 0,
      label: name,
      ...(bucket.resetTimeIso !== undefined ? { resetTimeIso: bucket.resetTimeIso } : {}),
    };
  });
  return { version: "quota-v1", entries };
}

function listenOnce(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => { server.off("listening", onListening); reject(err); };
    const onListening = () => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function resolveToken(optionsToken: string | undefined): { readonly token: string; readonly wroteEnvToken: boolean } {
  if (isValidQuotaBridgeToken(optionsToken)) return { token: optionsToken, wroteEnvToken: false };
  const fromEnv = process.env[QUOTA_BRIDGE_TOKEN_ENV];
  if (isValidQuotaBridgeToken(fromEnv)) return { token: fromEnv, wroteEnvToken: false };
  const token = randomBytes(32).toString("hex");
  process.env[QUOTA_BRIDGE_TOKEN_ENV] = token;
  return { token, wroteEnvToken: true };
}

export async function startAgyQuotaBridge(options: AgyQuotaBridgeOptions): Promise<AgyQuotaBridgeHandle> {
  const requestedPort =
    isValidQuotaBridgePort(options.port) && options.port >= 1
      ? options.port
      : parseEnvQuotaBridgePort(process.env[QUOTA_BRIDGE_PORT_ENV]) ?? 0;
  const { token, wroteEnvToken } = resolveToken(options.token);
  const tokenHash = sha256(token);
  const clearGeneratedEnvToken = () => {
    if (wroteEnvToken && process.env[QUOTA_BRIDGE_TOKEN_ENV] === token) delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
  };

  let closed = false;
  let lastEmittedSnapshot: unknown;
  const fireCallback = <T>(cb: ((arg: T) => void | Promise<void>) | undefined, arg: T) => {
    if (typeof cb !== "function" || closed) return;
    void (async () => {
      if (closed) return;
      try { await cb(arg); } catch {}
    })();
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, payload: unknown) => writeJsonHttpResponse(res, status, payload, true);
    try {
      if (!isLoopbackHostHeader(req.headers.host)) return send(403, { error: "Forbidden host" });
      if (!isAllowedLoopbackOrigin(req.headers.origin)) return send(403, { error: "Forbidden origin" });
      if (!verifyBearerAuthorization(req.headers.authorization, tokenHash)) return send(401, { error: "Unauthorized" });

      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        return send(404, { error: "Not found" });
      }
      if (pathname !== "/quota") return send(404, { error: "Not found" });
      if (req.method !== "GET") return send(405, { error: "Method not allowed" });

      const liveAuth = typeof options.getAuthMethod === "function" ? options.getAuthMethod() : undefined;
      let authMethod = liveAuth ?? options.authMethod;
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
        let pauseReason: string | undefined;
        try {
          pauseReason = await options.getQuotaPauseReason(authIdentity);
        } catch {
          return send(503, { error: "Quota bridge paused: could not verify whether a quota cooldown or account block is active." });
        }
        if (typeof pauseReason === "string" && pauseReason.trim()) {
          return send(503, { error: scrubSecrets(pauseReason.trim(), apiKey ? [apiKey] : undefined) });
        }
      }
      if (closed) return send(503, { error: "Quota bridge is closing." });
      try {
        const cacheTtlMs = options.cacheTtlMs ?? 60_000;
        const snapshot = await fetchAgyQuotaStructured({
          authMethod,
          apiKey,
          cwd: options.cwd,
          agyVersion: options.getAgyVersion(),
          timeoutMs: options.timeoutMs ?? 10_000,
          cacheTtlMs,
          staleWhileRevalidateMs: cacheTtlMs > 0 ? 120_000 : 0,
          canBackgroundRefresh: () => !closed,
        });
        if (snapshot.buckets.length === 0) return send(503, { error: "No quota buckets returned by agy usage" });
        const payload = toQuotaV1Payload(snapshot.buckets);
        if (snapshot !== lastEmittedSnapshot) {
          lastEmittedSnapshot = snapshot;
          fireCallback(options.onQuotaFetched, { entries: payload.entries, text: snapshot.text ?? formatAgyQuotaBuckets(snapshot.buckets), updatedAt: Date.now() });
        }
        return send(200, payload);
      } catch (err) {
        lastEmittedSnapshot = undefined;
        fireCallback(options.onQuotaError, err);
        return send(502, { error: scrubSecrets(err instanceof Error ? err.message : String(err), apiKey ? [apiKey] : undefined) });
      }
    } catch {
      send(500, { error: "Internal server error" });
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
  let closePromise: Promise<void> | undefined;

  return {
    url: `http://127.0.0.1:${boundPort}/quota`,
    port: boundPort,
    requestedPort,
    token,
    wroteEnvToken,
    get active(): boolean { return !closed; },
    close: () => (closePromise ??= ((closed = true), clearGeneratedEnvToken(), closeNodeHttpServer(server, 1_000))),
  };
}
