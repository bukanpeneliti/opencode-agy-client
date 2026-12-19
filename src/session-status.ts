import { MIN_AGY_ACP_VERSION, isVersionAtLeast, parseSemver, scrubSecrets, shortenQuotaGroup, type AgyQuotaBucket } from "./binary.js";
import { formatCooldownDuration, type QuotaBucket, type QuotaErrorKind } from "./prompt-guard.js";

type BridgeAuthSource = "connection" | "option" | "environment" | "cached-login";
type StatusCooldownBucket = "global" | QuotaBucket;
export interface AgyStatusFormatOptions { readonly verbose?: boolean; }
type BridgeEntry<T = {}> = { readonly state: "disabled" } | { readonly state: "unavailable"; readonly warning: string } | ({ readonly state: "enabled" } & T);

export interface AgyStatusSnapshot {
  readonly pluginVersion: string;
  readonly agyVersion?: string;
  readonly agyBinaryPath?: string;
  readonly agyBinaryError?: string;
  readonly nativeCommandCount?: number;
  readonly auth: { readonly method?: string; readonly source: BridgeAuthSource; readonly connectionLabel?: string; readonly tier?: string; readonly warning?: string; readonly apiKeyMissing?: boolean };
  readonly sessions: { readonly tracked: number; readonly liveProcesses: number; readonly activeTurns: number };
  readonly catalog: { readonly total: number; readonly deprecated: number };
  readonly cachedQuota?: { readonly buckets: readonly AgyQuotaBucket[]; readonly ageMs: number };
  readonly bridges: {
    readonly codeMode: BridgeEntry<{
      readonly openCodeTools: readonly string[]; readonly proxiedMcps: readonly string[];
      readonly connectedMcps: readonly string[]; readonly activeExecutions: number;
      readonly activeCalls?: readonly { readonly tool: string; readonly status: "running" | "completed" | "error"; readonly durationMs?: number }[];
      readonly recentExecutions?: readonly { readonly ok: boolean; readonly durationMs: number; readonly toolCount: number; readonly tools: readonly string[]; readonly error?: string }[];
      readonly workerNode?: string; readonly workerPath?: string;
    }>;
    readonly skills: BridgeEntry<{ readonly activeSessions: number }>;
    readonly worktrees: BridgeEntry<{ readonly tools: readonly string[]; readonly activeSessions: number }>;
    readonly subagents:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | { readonly state: "ready" | "running" | "disposed"; readonly serverName: string; readonly activeRuns: number; readonly maxOutputBytes: number; readonly modelResolution: string };
    readonly forwardedMcp: readonly string[];
    readonly quotaBridge: { readonly enabled: boolean; readonly active: boolean; readonly url?: string; readonly fallback: boolean };
  };
  readonly session?: {
    readonly sessionID: string; readonly agent: string; readonly modelId?: string; readonly busy: boolean;
    readonly liveProcess: boolean; readonly acpSessionId?: string; readonly idleMs?: number; readonly cwd: string;
    readonly revertStaged: boolean; readonly lastError?: string;
    readonly skills?: { readonly state: "attached" | "detached" | "none"; readonly count: number };
    readonly subagentsOmittedReason?: "orchestrator" | "child session" | "no eligible subagents";
    readonly contextUsed?: number; readonly contextSize?: number; readonly stepsSummary?: string;
    readonly permissionWaits: readonly { readonly tool: string; readonly durationText: string; readonly outcome: string }[];
  };
  readonly tosDisabled?: { readonly reason: string };
  readonly warnings: readonly { readonly category: string; readonly message: string }[];
  readonly cooldowns: readonly { readonly bucket: StatusCooldownBucket; readonly remainingSec: number; readonly reason: string; readonly kind?: QuotaErrorKind }[];
}

type StatusBridgeKey = "codeMode" | "skills" | "worktrees" | "subagents" | "forwardedMcp";
const BRIDGE_KEYS: readonly StatusBridgeKey[] = ["codeMode", "skills", "worktrees", "subagents", "forwardedMcp"];
const BRIDGE_LABELS: Record<StatusBridgeKey, string> = { codeMode: "Code Mode", skills: "Skills", worktrees: "Worktrees", subagents: "Subagents", forwardedMcp: "Forwarded MCP" };
type Row = readonly [string, string];

const plural = (n: number, s: string, p = `${s}s`) => `${n} ${n === 1 ? s : p}`;
const code = (s: string, md: boolean) => (md ? `\`${s}\`` : s);
const escMd = (v: string) => v.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
const mdTable = (h: readonly string[], rows: readonly (readonly string[])[]) => [`| ${h.join(" | ")} |`, `| ${h.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(escMd).join(" | ")} |`)];
const alignRows = (rows: readonly Row[]) => { const w = Math.max(12, ...rows.map(([l]) => l.length)); return rows.map(([l, v]) => `${l.padEnd(w)}  ${v}`); };

function formatAgeShort(ageMs: number): string {
  const s = Math.max(0, Math.floor(ageMs));
  if (s < 5_000) return "just now";
  for (const [lim, div, unit] of [[60_000, 1_000, "s"], [3_600_000, 60_000, "m"], [86_400_000, 3_600_000, "h"]] as const) {
    if (s < lim) return `${Math.floor(s / div)}${unit} ago`;
  }
  return `${Math.floor(s / 86_400_000)}d ago`;
}

function formatCachedQuotaSummary(cached?: AgyStatusSnapshot["cachedQuota"]): string | undefined {
  if (!cached || cached.buckets.length === 0) return undefined;
  const lowest = new Map<string, number>();
  for (const b of cached.buckets) {
    if (!Number.isFinite(b.percentRemaining)) continue;
    const label = shortenQuotaGroup(b.group, "Quota"), pct = Math.min(100, Math.max(0, Math.round(b.percentRemaining)));
    const prev = lowest.get(label);
    if (prev === undefined || pct < prev) lowest.set(label, pct);
  }
  return lowest.size > 0 ? `${[...lowest.entries()].map(([l, p]) => `${l} ${p}%`).join(", ")} (${formatAgeShort(cached.ageMs)})` : undefined;
}

function formatBridgeRow(key: StatusBridgeKey, snap: AgyStatusSnapshot, verbose: boolean) {
  const label = BRIDGE_LABELS[key];
  if (key === "forwardedMcp") {
    const f = snap.bridges.forwardedMcp;
    return { label, status: f.length > 0 ? "enabled" : "disabled", detail: f.length > 0 ? f.join(", ") : "none" };
  }
  const b = snap.bridges[key];
  if (b.state === "disabled") return { label, status: "disabled", detail: "none" };
  if (b.state === "unavailable") return { label, status: "unavailable", detail: b.warning };
  if (key === "codeMode") {
    const cm = b as Extract<AgyStatusSnapshot["bridges"]["codeMode"], { state: "enabled" }>;
    const running = [...new Set((cm.activeCalls ?? []).filter((call) => call.status === "running").map((call) => call.tool))];
    const runningSuffix = running.length > 0 ? `, running: ${running.join(", ")}` : "";
    return { label, status: "enabled", detail: (verbose
      ? `opencode: ${cm.openCodeTools.join(", ") || "none"}; proxied: ${cm.proxiedMcps.join(", ") || "none"}; connected: ${cm.connectedMcps.length}; active runs: ${cm.activeExecutions}`
      : `${plural(cm.openCodeTools.length, "OpenCode tool")}, ${cm.proxiedMcps.length} proxied MCP, ${plural(cm.activeExecutions, "active run")}`) + runningSuffix };
  }
  if (key === "skills") return { label, status: "enabled", detail: plural((b as { activeSessions: number }).activeSessions, "active session") };
  if (key === "worktrees") {
    const wt = b as Extract<AgyStatusSnapshot["bridges"]["worktrees"], { state: "enabled" }>;
    return { label, status: "enabled", detail: wt.tools.length === 0 ? "no host APIs available" : verbose ? `tools: ${wt.tools.join(", ")}; ${plural(wt.activeSessions, "active session")}` : `${plural(wt.tools.length, "tool")}, ${plural(wt.activeSessions, "active session")}` };
  }
  const sa = b as Exclude<AgyStatusSnapshot["bridges"]["subagents"], { state: "disabled" | "unavailable" }>;
  return { label, status: sa.state, detail: verbose ? `${sa.serverName}, ${plural(sa.activeRuns, "active run")}, max ${sa.maxOutputBytes} bytes` : plural(sa.activeRuns, "active run") };
}

function collectAlerts(snap: AgyStatusSnapshot): Array<{ readonly prefix: string; readonly tag: string; readonly subtag?: string; readonly body: string }> {
  const setupAlerts: Array<{ readonly prefix: string; readonly tag: string; readonly subtag?: string; readonly body: string }> = [];
  if (snap.agyBinaryError) {
    setupAlerts.push({ prefix: "Setup", tag: "agy", body: snap.agyBinaryError });
  } else if (!snap.agyBinaryPath && !snap.agyVersion) {
    setupAlerts.push({ prefix: "Setup", tag: "agy", body: 'Antigravity CLI ("agy") was not found. Install agy, sign in with "agy", and add it to PATH, set AGY_BIN, or run "opencode service set env AGY_BIN <path>".' });
  }
  if (snap.agyVersion && parseSemver(snap.agyVersion) && !isVersionAtLeast(snap.agyVersion, MIN_AGY_ACP_VERSION)) {
    setupAlerts.push({ prefix: "Setup", tag: "agy", body: `Antigravity CLI v${snap.agyVersion} is unsupported (requires >= 1.5.1). Update agy and run /agy-refresh.` });
  }
  if (snap.auth.apiKeyMissing) {
    setupAlerts.push({ prefix: "Setup", tag: "auth", body: "Gemini API key is missing. Run /connect to add a key or set GEMINI_API_KEY." });
  }
  if (snap.bridges.codeMode.state === "unavailable") {
    setupAlerts.push({ prefix: "Setup", tag: "code-mode", body: snap.bridges.codeMode.warning });
  }
  return [
    ...(snap.tosDisabled ? [{ prefix: "Account disabled", tag: "tos", body: `${snap.tosDisabled.reason}. Switch accounts or API keys with /connect, or reload after appeal.` }] : []),
    ...snap.cooldowns.map((c) => ({ prefix: "Cooldown", tag: c.bucket, ...(c.kind ? { subtag: c.kind } : {}), body: `${formatCooldownDuration(c.remainingSec)} remaining (${c.reason})` })),
    ...setupAlerts,
    ...(snap.auth.warning ? [{ prefix: "Warning", tag: "auth", body: snap.auth.warning }] : []),
    ...snap.warnings.map((w) => ({ prefix: "Warning", tag: w.category, body: w.message })),
  ];
}

function buildRuntimeRows(snap: AgyStatusSnapshot, md: boolean): Row[] {
  const authSource = `${snap.auth.source}${snap.auth.connectionLabel ? `: ${snap.auth.connectionLabel}` : ""}`;
  const authMethod = snap.auth.method ?? "cached agy login", authTier = snap.auth.tier?.trim() || undefined;
  const models = plural(snap.catalog.total, "model") + (snap.catalog.deprecated > 0 ? ` (${snap.catalog.deprecated} deprecated)` : "");
  const quota = formatCachedQuotaSummary(snap.cachedQuota);
  const cli = snap.agyBinaryError ? `error (${snap.agyBinaryError})` : snap.agyVersion ? code(`v${snap.agyVersion}`, md) : snap.agyBinaryPath ? "found" : "not found";
  const sessions = md
    ? `${snap.sessions.tracked} tracked, ${plural(snap.sessions.liveProcesses, "live ACP process", "live ACP processes")}, ${plural(snap.sessions.activeTurns, "active turn")}`
    : `${snap.sessions.tracked} tracked, ${snap.sessions.liveProcesses} live ACP, ${plural(snap.sessions.activeTurns, "turn")}`;
  return [
    ["Plugin", code(snap.pluginVersion, md)],
    ["agy CLI", cli],
    ["Auth", md ? `${code(authMethod, true)}${authTier ? ` · ${code(authTier, true)}` : ""} (source: ${authSource})` : `${authMethod}${authTier ? ` · ${authTier}` : ""} (${authSource})`],
    ["Sessions", sessions],
    ["Models", models],
    ...(quota ? ([[md ? "Quota (cached)" : "Quota", quota]] as const) : []),
  ];
}

function buildSessionRows(s: NonNullable<AgyStatusSnapshot["session"]>, verbose: boolean, md: boolean): Row[] {
  const acpId = s.acpSessionId ? (verbose ? s.acpSessionId : s.acpSessionId.length > 16 ? `${s.acpSessionId.slice(0, 13)}...` : s.acpSessionId) : undefined;
  const stateParts = [s.busy ? "running" : "idle", s.liveProcess ? `live ACP${acpId ? ` (${code(acpId, md)})` : ""}` : md ? "no live ACP process" : "no live ACP", ...(!s.busy && s.idleMs !== undefined ? [md ? `last active ${formatAgeShort(s.idleMs)}` : formatAgeShort(s.idleMs)] : [])];
  const rows: Row[] = [
    ...(md ? [] : ([["Session", s.sessionID]] as const)),
    ["State", stateParts.join(md ? " · " : ", ")],
    [md ? "Model / Agent" : "Model", md ? `${code(s.modelId ?? "unknown", true)} · ${code(s.agent, true)}` : `${s.modelId ?? "unknown"} (${s.agent})`],
  ];
  if (s.contextUsed !== undefined) rows.push(["Context", typeof s.contextSize === "number" && s.contextSize > 0 ? `${s.contextUsed.toLocaleString("en-US")} / ${s.contextSize.toLocaleString("en-US")} (${Math.round((s.contextUsed / s.contextSize) * 100)}%)` : `${s.contextUsed.toLocaleString("en-US")} tokens`]);
  if (s.skills) rows.push(["Skills", s.skills.state === "none" ? "none" : `${s.skills.state} (${s.skills.count})`]);
  if (s.subagentsOmittedReason) rows.push(["Subagents", `omitted (${s.subagentsOmittedReason === "no eligible subagents" ? "no eligible subagents configured" : s.subagentsOmittedReason})`]);
  if (s.stepsSummary) rows.push(["Steps", s.stepsSummary]);
  if (verbose) {
    rows.push(["Workspace", code(s.cwd, md)]);
    if (s.revertStaged) rows.push(["Revert", "staged"]);
    if (s.lastError) rows.push(["Last error", s.lastError]);
    if (s.permissionWaits.length > 0) rows.push([md ? "Permission waits" : "Perm waits", s.permissionWaits.map((w) => `${w.tool} ${w.durationText} (${w.outcome})`).join(", ")]);
  }
  return rows;
}

function buildDiagnosticRows(snap: AgyStatusSnapshot, md: boolean): Row[] {
  const qb = snap.bridges.quotaBridge, rows: Row[] = [
    ["agy binary", snap.agyBinaryError ? `error: ${snap.agyBinaryError}` : snap.agyBinaryPath ? code(snap.agyBinaryPath, md) : "not found"],
    ["ACP commands", snap.nativeCommandCount !== undefined ? `${snap.nativeCommandCount} discovered` : "not discovered yet"],
    ["Quota bridge", !qb.enabled ? "disabled" : qb.active && qb.url ? `active ${qb.url}${qb.fallback ? " (auto port fallback)" : ""}` : "inactive"],
  ];
  if (snap.bridges.codeMode.state === "enabled") {
    const cm = snap.bridges.codeMode;
    rows.push([md ? "Code Mode worker" : "Code worker", cm.workerNode && cm.workerPath ? (md ? `${code(cm.workerNode, true)} · ${code(cm.workerPath, true)}` : `${cm.workerNode}; ${cm.workerPath}`) : "not built yet"]);
    if (cm.activeCalls?.length) rows.push(["Code Mode active", cm.activeCalls.map((call) => `${call.tool} (${call.status})`).join(", ")]);
    if (cm.recentExecutions?.length) rows.push(["Code Mode recent", cm.recentExecutions.map((r) => `${r.ok ? "ok" : "err"} ${Math.round(r.durationMs)}ms (${r.tools.join(", ") || "no tool calls"})`).join("; ")]);
  }
  if (snap.bridges.subagents.state !== "disabled" && snap.bridges.subagents.state !== "unavailable") rows.push([md ? "Subagent models" : "Subagents", snap.bridges.subagents.modelResolution]);
  return rows;
}

/** Formats a structured bridge status snapshot as Markdown for `/agy-status`. */
export function formatStatusMarkdown(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true, alerts = collectAlerts(snapshot);
  const lines: string[] = ["## Antigravity Status", ""];
  if (alerts.length > 0) lines.push("> **Alerts**", ...alerts.map((a) => `> - ${a.prefix} (\`${a.tag}\`${a.subtag ? `, ${a.subtag}` : ""}): ${a.body}`), "");
  lines.push(...mdTable(["Runtime", "Value"], buildRuntimeRows(snapshot, true)));
  if (snapshot.session) lines.push("", `### Current Session (\`${snapshot.session.sessionID}\`)`, ...buildSessionRows(snapshot.session, verbose, true).map(([l, v]) => `- **${l}**: ${v}`));
  lines.push("", "### Bridges", ...mdTable(["Bridge", "Status", "Details"], BRIDGE_KEYS.map((k) => { const r = formatBridgeRow(k, snapshot, verbose); return [r.label, r.status, r.detail]; })));
  if (verbose) lines.push("", "### Diagnostics", ...mdTable(["Item", "Value"], buildDiagnosticRows(snapshot, true)));
  return scrubSecrets(lines.join("\n"));
}

/** Formats a structured bridge status snapshot as aligned plain text for TUI dialogs and plain callers. */
export function formatStatusPlain(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true, alerts = collectAlerts(snapshot), sections: string[] = [];
  if (alerts.length > 0) sections.push(["Alerts", ...alerts.map((a) => `${a.prefix} [${a.tag}${a.subtag ? ` ${a.subtag}` : ""}]: ${a.body}`)].join("\n"));
  sections.push(alignRows(buildRuntimeRows(snapshot, false)).join("\n"));
  if (snapshot.session) sections.push(alignRows(buildSessionRows(snapshot.session, verbose, false)).join("\n"));
  sections.push(["Bridges", ...alignRows(BRIDGE_KEYS.map((k) => {
    const r = formatBridgeRow(k, snapshot, verbose);
    return [k === "forwardedMcp" ? "Forwarded" : r.label, r.status === "disabled" && r.detail === "none" ? "disabled" : `${r.status} (${r.detail})`] as const;
  }))].join("\n"));
  if (verbose) sections.push(["Diagnostics", ...alignRows(buildDiagnosticRows(snapshot, false))].join("\n"));
  return scrubSecrets(sections.join("\n\n"));
}
