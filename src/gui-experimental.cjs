var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// src/gui.ts
var exports_gui = {};
__export(exports_gui, {
  default: () => gui_default
});
module.exports = __toCommonJS(exports_gui);
var import_gui = require("@opencode/plugin/gui");
var import_solid_js = require("solid-js");

// src/rpc.ts
var import_rpc = require("@opencode/plugin/rpc");
var AGY_RPC_ID = "agy-client";
var AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`
};
var QUOTA_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    percentRemaining: { type: "number" },
    label: { type: "string" },
    resetTimeIso: { type: "string" }
  },
  required: ["name", "percentRemaining", "label"],
  additionalProperties: false
};
var BLOCK_KIND_SCHEMA = {
  type: "string",
  enum: ["cooldown", "tos_disabled", "none"]
};
var BLOCK_STATE_SCHEMA = {
  type: "object",
  properties: {
    kind: BLOCK_KIND_SCHEMA,
    untilMs: { type: "number" },
    message: { type: "string" }
  },
  required: ["kind"],
  additionalProperties: false
};
var AgyRpc = import_rpc.Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          verbose: { type: "boolean" }
        },
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          summary: { type: "string" },
          markdown: { type: "string" },
          agyVersion: { type: "string" },
          modelCount: { type: "number" },
          activeSessionCount: { type: "number" },
          apiKeyAuth: { type: "boolean" },
          tui: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              commands: { type: "boolean" },
              quotaIndicator: { anyOf: [{ type: "boolean" }, { type: "string", enum: ["auto"] }] },
              sidebar: { type: "boolean" }
            },
            required: ["enabled", "commands", "quotaIndicator"],
            additionalProperties: false
          },
          block: BLOCK_STATE_SCHEMA
        },
        required: ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"],
        additionalProperties: false
      }
    },
    quota: {
      input: {
        type: "object",
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA
          }
        },
        required: ["text", "entries"],
        additionalProperties: false
      },
      errors: {
        quota_failed: {
          type: "object",
          properties: {
            message: { type: "string" },
            kind: BLOCK_KIND_SCHEMA,
            untilMs: { type: "number" }
          },
          required: ["message"],
          additionalProperties: false
        }
      }
    },
    reset: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          reset: { type: "boolean" },
          sessionID: { type: "string" }
        },
        required: ["reset", "sessionID"],
        additionalProperties: false
      }
    }
  },
  events: {
    quota_updated: {
      schema: {
        type: "object",
        properties: {
          count: { type: "number" },
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA
          },
          updatedAt: { type: "number" }
        },
        required: ["count", "text", "entries", "updatedAt"],
        additionalProperties: false
      }
    },
    state_changed: {
      schema: BLOCK_STATE_SCHEMA
    },
    session_reset: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false
      }
    }
  }
});

// src/tui-helpers.ts
var TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
var COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function normalizeSingleLine(text) {
  return text.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(" ");
}
function isBlockKind(value) {
  return value === "cooldown" || value === "tos_disabled" || value === "none";
}
function parseQuotaEntries(raw) {
  if (!Array.isArray(raw))
    return [];
  const entries = [];
  for (const item of raw) {
    if (!isRecord(item))
      continue;
    if (typeof item.name !== "string" || typeof item.label !== "string")
      continue;
    if (typeof item.percentRemaining !== "number" || !Number.isFinite(item.percentRemaining))
      continue;
    entries.push({
      name: item.name,
      label: item.label,
      percentRemaining: item.percentRemaining,
      ...typeof item.resetTimeIso === "string" ? { resetTimeIso: item.resetTimeIso } : {}
    });
  }
  return entries;
}
function parseQuotaUpdatedEventData(raw, nowMs = Date.now()) {
  if (!isRecord(raw))
    return;
  const payload = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(payload.entries))
    return;
  const entries = parseQuotaEntries(payload.entries);
  const text = typeof payload.text === "string" ? payload.text : "";
  const updatedAt = typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0 ? payload.updatedAt : nowMs;
  return { entries, text, updatedAt };
}
function parseBlockState(raw) {
  if (!isRecord(raw))
    return;
  const payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind))
    return;
  const untilMs = typeof payload.untilMs === "number" && Number.isFinite(payload.untilMs) && payload.untilMs > 0 ? payload.untilMs : undefined;
  const message = typeof payload.message === "string" && payload.message.trim() ? normalizeSingleLine(payload.message) : undefined;
  return {
    kind: payload.kind,
    ...untilMs !== undefined ? { untilMs } : {},
    ...message !== undefined ? { message } : {}
  };
}
function isBlockActive(block, nowMs = Date.now()) {
  if (!block || block.kind === "none")
    return false;
  if (block.kind === "tos_disabled")
    return true;
  if (typeof block.untilMs === "number" && Number.isFinite(block.untilMs)) {
    return nowMs < block.untilMs;
  }
  return true;
}
function extractBlockStateFromRpcError(err) {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind)) {
    const untilMs = typeof err.data.untilMs === "number" && Number.isFinite(err.data.untilMs) && err.data.untilMs > 0 ? err.data.untilMs : undefined;
    return {
      kind: err.data.kind,
      ...untilMs !== undefined ? { untilMs } : {},
      message
    };
  }
  if (TOS_DISABLED_PATTERN.test(message)) {
    return { kind: "tos_disabled", message };
  }
  if (COOLDOWN_PAUSE_PATTERN.test(message)) {
    return { kind: "cooldown", message };
  }
  return { kind: "none", message };
}
function formatCompactCooldown(untilMs, nowMs = Date.now()) {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs))
    return "";
  const remainingMs = untilMs - nowMs;
  if (remainingMs <= 0)
    return "";
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60)
    return ` · ${totalSec}s`;
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin >= 1440)
    return ` · ${Math.floor(totalMin / 1440)}d${Math.floor(totalMin % 1440 / 60)}h`;
  if (totalMin >= 60)
    return ` · ${Math.floor(totalMin / 60)}h${totalMin % 60}m`;
  return ` · ${totalMin}m`;
}
function formatBadgeReset(entry, roundedPct, nowMs) {
  if (roundedPct >= 100)
    return "";
  const iso = entry.resetTimeIso;
  if (typeof iso !== "string" || iso.trim() === "")
    return "";
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs))
    return "";
  const diffMin = Math.floor((resetMs - nowMs) / 60000);
  if (diffMin <= 0)
    return " · now";
  if (diffMin >= 1440)
    return ` · ${Math.floor(diffMin / 1440)}d${Math.floor(diffMin % 1440 / 60)}h`;
  if (diffMin >= 60)
    return ` · ${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return ` · ${diffMin}m`;
}
function selectModelEntries(entries, modelID) {
  const id = (modelID ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) {
    const filtered = entries.filter((entry) => /claude|gpt/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  if (id.includes("gemini") || id.includes("orchestrator")) {
    const filtered = entries.filter((entry) => /gemini/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  return entries;
}
var BAR_CELLS = 5;
var DIALOG_BAR_CELLS = 10;
var SIDEBAR_ALERT_MAX_CHARS = 160;
function quotaLevel(pct) {
  return pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
}
function buildBarCells(pct, cells) {
  const filledCount = Math.max(0, Math.min(cells, Math.round(pct / 100 * cells)));
  return {
    filled: "█".repeat(filledCount),
    empty: "░".repeat(cells - filledCount)
  };
}
function resolveActiveBlockForBadge(alertInput, nowMs = Date.now()) {
  if (!alertInput)
    return;
  const block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled")
      return { kind: "tos_disabled" };
    if (block.kind === "cooldown" && isBlockActive(block, nowMs)) {
      return { kind: "cooldown", ...block.untilMs !== undefined ? { untilMs: block.untilMs } : {} };
    }
    if (block.kind === "cooldown") {
      return;
    }
  }
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  if (!raw)
    return;
  if (TOS_DISABLED_PATTERN.test(raw))
    return { kind: "tos_disabled" };
  if (COOLDOWN_PAUSE_PATTERN.test(raw))
    return { kind: "cooldown" };
  return;
}
function formatQuotaBadge(entries, modelID, nowMs = Date.now(), alertInput) {
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  if (activeBlock?.kind === "tos_disabled") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " disabled",
      resetText: "",
      level: "low"
    };
  }
  if (activeBlock?.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactCooldown(activeBlock.untilMs, nowMs),
      level: "warn"
    };
  }
  if (!Array.isArray(entries))
    return;
  let lowestPct;
  let lowestEntry;
  for (const entry of selectModelEntries(entries, modelID)) {
    if (!entry || typeof entry.percentRemaining !== "number")
      continue;
    if (!Number.isFinite(entry.percentRemaining))
      continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    if (lowestPct === undefined || clamped < lowestPct) {
      lowestPct = clamped;
      lowestEntry = entry;
    }
  }
  if (lowestPct === undefined || lowestEntry === undefined)
    return;
  const pct = Math.round(lowestPct);
  const level = quotaLevel(pct);
  const { filled, empty } = buildBarCells(pct, BAR_CELLS);
  const prefix = "AGY ";
  const pctText = ` ${pct}%`;
  const resetText = formatBadgeReset(lowestEntry, pct, nowMs);
  return { prefix, filled, empty, pctText, resetText, level };
}
var EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";
function fallbackQuotaMessage(fallbackText) {
  return fallbackText.trim() || EMPTY_QUOTA_MESSAGE;
}
function formatResetCountdown(resetMs, nowMs, prefix = "resets in") {
  const diffMin = Math.floor((resetMs - nowMs) / 60000);
  if (diffMin <= 0)
    return "resetting";
  if (diffMin >= 1440) {
    return `${prefix} ${Math.floor(diffMin / 1440)}d ${Math.floor(diffMin % 1440 / 60)}h`;
  }
  if (diffMin >= 60)
    return `${prefix} ${Math.floor(diffMin / 60)}h ${diffMin % 60}m`;
  return `${prefix} ${diffMin}m`;
}
function formatResetCell(entry, roundedPct, nowMs, prefix = "resets in") {
  const iso = entry.resetTimeIso;
  if (typeof iso === "string" && iso.trim() !== "") {
    const resetMs = Date.parse(iso);
    if (Number.isFinite(resetMs))
      return formatResetCountdown(resetMs, nowMs, prefix);
    return iso.trim();
  }
  return roundedPct >= 100 ? "full" : "";
}
function formatQuotaDialogMessage(entries, fallbackText, nowMs = Date.now()) {
  if (!Array.isArray(entries) || entries.length === 0)
    return fallbackQuotaMessage(fallbackText);
  const rows = [];
  for (const entry of entries) {
    if (!entry || typeof entry.percentRemaining !== "number")
      continue;
    if (!Number.isFinite(entry.percentRemaining))
      continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    const roundedPct = Math.round(clamped);
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    const { filled, empty } = buildBarCells(roundedPct, DIALOG_BAR_CELLS);
    const bar = `${filled}${empty}`;
    rows.push({
      label,
      bar,
      pct: `${roundedPct}%`,
      reset: formatResetCell(entry, roundedPct, nowMs)
    });
  }
  if (rows.length === 0)
    return fallbackQuotaMessage(fallbackText);
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  return rows.map((row) => `${row.label.padEnd(labelWidth)}  ${row.bar}  ${row.pct.padStart(4)}${row.reset ? `  ${row.reset}` : ""}`).join(`
`);
}
function truncateAlert(line) {
  return line.length > SIDEBAR_ALERT_MAX_CHARS ? `${line.slice(0, SIDEBAR_ALERT_MAX_CHARS - 1).trimEnd()}…` : line;
}
function formatSidebarAlert(rawAlert, block, nowMs = Date.now()) {
  if (block) {
    if (block.kind === "tos_disabled") {
      const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity access is disabled on this account for a Terms of Service violation.");
      return line ? { level: "low", text: truncateAlert(line) } : undefined;
    }
    if (block.kind === "cooldown") {
      if (!isBlockActive(block, nowMs))
        return;
      const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity cooldown active.");
      return line ? { level: "warn", text: truncateAlert(line) } : undefined;
    }
  }
  if (typeof rawAlert !== "string")
    return;
  const line = normalizeSingleLine(rawAlert);
  if (!line)
    return;
  const text = truncateAlert(line);
  const isTosOrDisabled = TOS_DISABLED_PATTERN.test(line);
  const isCooldownOrPause = COOLDOWN_PAUSE_PATTERN.test(line);
  const level = isTosOrDisabled ? "low" : isCooldownOrPause ? "warn" : "low";
  return { level, text };
}
function formatRpcError(err) {
  let message = "";
  if (err instanceof Error && err.message.trim()) {
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) {
      message = err.message;
    } else if (isRecord(err.data) && typeof err.data.message === "string") {
      message = err.data.message;
    }
  }
  const line = normalizeSingleLine(message);
  return line || "Antigravity request failed.";
}
function subscribeServerReconnect(data, onReconnect) {
  if (typeof data?.on !== "function")
    return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => {
    if (!active)
      return;
    onReconnect();
  });
  return () => {
    if (!active)
      return;
    active = false;
    if (typeof dispose === "function")
      dispose();
  };
}
function subscribeAgyRpcEvents(data, handlers) {
  if (!data)
    return () => {};
  let active = true;
  const cleanups = [];
  const handleQuotaEvent = (event) => {
    if (!active || !handlers.onQuotaUpdated)
      return;
    const payload = parseQuotaUpdatedEventData(event);
    if (payload)
      handlers.onQuotaUpdated(payload);
  };
  const handleStateEvent = (event) => {
    if (!active || !handlers.onStateChanged)
      return;
    const state = parseBlockState(event);
    if (state)
      handlers.onStateChanged(state);
  };
  if (typeof data.on === "function") {
    if (handlers.onQuotaUpdated) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.quotaUpdated, handleQuotaEvent);
      if (typeof dispose === "function")
        cleanups.push(dispose);
    }
    if (handlers.onStateChanged) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.stateChanged, handleStateEvent);
      if (typeof dispose === "function")
        cleanups.push(dispose);
    }
  } else if (typeof data.listen === "function") {
    const dispose = data.listen((entry) => {
      if (!active)
        return;
      const details = entry?.details;
      const type = typeof details?.type === "string" ? details.type : entry?.name;
      if (type === AGY_RPC_EVENT_TYPES.quotaUpdated) {
        handleQuotaEvent(details);
      } else if (type === AGY_RPC_EVENT_TYPES.stateChanged) {
        handleStateEvent(details);
      }
    });
    if (typeof dispose === "function")
      cleanups.push(dispose);
  }
  return () => {
    if (!active)
      return;
    active = false;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {}
    }
  };
}

// src/gui-helpers.ts
var GUI_PROVIDER_ID = "agy-client";
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseStatusResponse(raw) {
  const record = isRecord2(raw) ? raw : {};
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const markdown = typeof record.markdown === "string" && record.markdown.trim() ? record.markdown : undefined;
  const block = parseBlockState(record.block);
  return {
    summary: summary || "No Antigravity status summary returned.",
    ...markdown !== undefined ? { markdown } : {},
    ...block !== undefined ? { block } : {}
  };
}
function parseQuotaResponse(raw) {
  const record = isRecord2(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  const entries = parseQuotaEntries(record.entries);
  return { text, entries };
}
function resolveGuiOptions(rawOptions) {
  const root = isRecord2(rawOptions) ? rawOptions : {};
  const rawGui = root.gui;
  if (rawGui === false) {
    return { enabled: false, commands: false, quotaPill: false };
  }
  const gui = isRecord2(rawGui) ? rawGui : {};
  const enabled = gui.enabled !== false;
  const commands = enabled && gui.commands !== false;
  const quotaPill = enabled && gui.quotaPill !== false;
  return { enabled, commands, quotaPill };
}
function resolveGuiSessionDirectory(session) {
  const candidates = [session?.location?.directory, session?.directory];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return;
}
function resolveGuiServerConnection(session, servers, fallbackClient) {
  if (!session)
    return;
  const sessionServer = session.server;
  const rawId = typeof sessionServer?.id === "string" && sessionServer.id.trim() !== "" ? sessionServer.id.trim() : "";
  const liveServer = (rawId ? servers?.get(rawId) : undefined) ?? sessionServer;
  if (!liveServer || liveServer.connected !== true)
    return;
  const serverId = typeof liveServer.id === "string" && liveServer.id.trim() !== "" ? liveServer.id.trim() : rawId || "default";
  const client = liveServer.client ?? sessionServer?.client ?? fallbackClient;
  const data = liveServer.data ?? sessionServer?.data;
  return {
    serverId,
    connected: true,
    client,
    ...data ? { data } : {}
  };
}
function isSameGuiServerConnection(previous, next) {
  return previous.serverId === next.serverId && previous.connected === next.connected && previous.client === next.client && previous.data === next.data;
}
function combineAbortSignals(...signals) {
  const active = signals.filter((signal) => signal !== undefined);
  if (active.length === 0)
    return;
  if (active.length === 1)
    return active[0];
  const alreadyAborted = active.find((signal) => signal.aborted);
  if (alreadyAborted)
    return alreadyAborted;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return AbortSignal.any(active);
  }
  return active[0];
}
function resolveGuiRpcTarget(session, fallbackClient, signal) {
  const client = session?.server?.client ?? fallbackClient;
  const serverId = typeof session?.server?.id === "string" && session.server.id.trim() !== "" ? session.server.id.trim() : "default";
  const sessionID = typeof session?.id === "string" && session.id.trim() !== "" ? session.id.trim() : undefined;
  const directory = resolveGuiSessionDirectory(session);
  const options = directory || signal ? {
    ...directory ? { location: { directory } } : {},
    ...signal ? { signal } : {}
  } : undefined;
  return {
    client,
    serverId,
    ...sessionID ? { sessionID } : {},
    ...directory ? { directory } : {},
    ...options ? { options } : {}
  };
}
var KEY_SEP = "\x00";
function buildQuotaRequestKey(providerID, serverId, directory, refreshTick) {
  if (providerID !== GUI_PROVIDER_ID)
    return;
  const server = typeof serverId === "string" && serverId.trim() !== "" ? serverId.trim() : "default";
  const dir = typeof directory === "string" ? directory.trim() : "";
  return `${server}${KEY_SEP}${dir}${KEY_SEP}${refreshTick}`;
}
function parseQuotaRequestKey(key) {
  const [serverId = "default", rawDir = "", rawTick = "0"] = key.split(KEY_SEP);
  const directory = rawDir.trim() || undefined;
  const parsedTick = Number(rawTick);
  return {
    serverId: serverId || "default",
    ...directory ? { directory } : {},
    refreshTick: Number.isFinite(parsedTick) ? parsedTick : 0
  };
}
function selectServerQuotaEntries(serverId, fetched, manual, ...extra) {
  const candidates = [fetched, manual, ...extra].filter((snapshot) => snapshot !== undefined && snapshot.serverId === serverId);
  if (candidates.length === 0)
    return [];
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0].entries;
}
function quotaLevelToPillTone(level) {
  if (level === "low")
    return "danger";
  if (level === "warn")
    return "warning";
  return "success";
}
function quotaLevelToPillIcon(level) {
  if (level === "low")
    return "circle-exclamation";
  if (level === "warn")
    return "warning";
  return "status";
}
function formatGuiPillLabel(badge) {
  return `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
}
function formatGuiQuotaRowDetail(badge) {
  return `${badge.pctText.trim()}${badge.resetText}`;
}
function formatBucketDetail(entry, pct, nowMs) {
  if (pct >= 100)
    return "100%";
  const iso = entry.resetTimeIso;
  if (typeof iso !== "string" || iso.trim() === "")
    return `${pct}%`;
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs))
    return `${pct}%`;
  const diffMin = Math.floor((resetMs - nowMs) / 60000);
  if (diffMin <= 0)
    return `${pct}% · now`;
  if (diffMin >= 1440)
    return `${pct}% · ${Math.floor(diffMin / 1440)}d${Math.floor(diffMin % 1440 / 60)}h`;
  if (diffMin >= 60)
    return `${pct}% · ${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return `${pct}% · ${diffMin}m`;
}
function buildComposerPillView(input) {
  if (input.providerID !== GUI_PROVIDER_ID)
    return;
  const nowMs = input.nowMs ?? Date.now();
  const activeBlock = resolveActiveBlockForBadge({ block: input.block, alert: input.alert }, nowMs);
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs);
  let label;
  let icon;
  let tone;
  let quotaDetail;
  if (activeBlock?.kind === "tos_disabled") {
    label = "AGY disabled";
    icon = "circle-exclamation";
    tone = "danger";
    quotaDetail = "disabled";
  } else if (activeBlock?.kind === "cooldown") {
    const cooldownSuffix = formatCompactCooldown(activeBlock.untilMs, nowMs);
    label = `AGY paused${cooldownSuffix}`;
    icon = "warning";
    tone = "warning";
    quotaDetail = `paused${cooldownSuffix}`;
  } else if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    icon = quotaLevelToPillIcon(quotaBadge.level);
    tone = quotaLevelToPillTone(quotaBadge.level);
    quotaDetail = formatGuiQuotaRowDetail(quotaBadge);
  } else if (sidebarAlert || input.hasError) {
    label = "AGY";
    icon = "warning";
    tone = "warning";
    quotaDetail = "unavailable";
  } else if (input.loading) {
    label = "AGY …";
    icon = "status";
    tone = undefined;
    quotaDetail = "loading…";
  } else {
    label = "AGY";
    icon = "status";
    tone = undefined;
    quotaDetail = undefined;
  }
  const rows = [];
  if (sidebarAlert) {
    const alertTone = sidebarAlert.level === "low" ? "danger" : "warning";
    const alertIcon = sidebarAlert.level === "low" ? "circle-exclamation" : "warning";
    const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;
    rows.push({
      id: "alert",
      label: sidebarAlert.text,
      icon: alertIcon,
      tone: alertTone,
      ...alertDetail ? { detail: alertDetail } : {}
    });
  }
  if (Array.isArray(input.entries)) {
    for (let i = 0;i < input.entries.length; i += 1) {
      const entry = input.entries[i];
      if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) {
        continue;
      }
      const pct = Math.round(Math.min(100, Math.max(0, entry.percentRemaining)));
      const level = pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
      const bucketLabel = (entry.label || entry.name || "Quota").trim() || "Quota";
      rows.push({
        id: `bucket-${i}`,
        label: bucketLabel,
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        detail: formatBucketDetail(entry, pct, nowMs)
      });
    }
  }
  rows.push({
    id: "status",
    label: "Show status",
    icon: "info",
    run: input.actions.showStatus
  }, {
    id: "status-verbose",
    label: "Show verbose status",
    icon: "code-lines",
    run: input.actions.showVerboseStatus
  }, {
    id: "quota",
    label: "Show quota",
    icon: "speed-test",
    ...quotaDetail ? { detail: quotaDetail } : {},
    ...tone ? { tone } : {},
    run: input.actions.showQuota
  }, {
    id: "refresh",
    label: "Refresh ACP session",
    icon: "refresh",
    run: input.actions.refreshSession
  });
  return {
    label,
    icon,
    ...tone ? { tone } : {},
    title: "Antigravity",
    rows
  };
}

// src/gui.ts
var QUOTA_REFRESH_MS = 5 * 60 * 1000;
var RECONNECT_DEBOUNCE_MS = 2000;
var gui_default = import_gui.Plugin.define({
  setup(ctx) {
    const opts = resolveGuiOptions(ctx.options);
    if (!opts.enabled)
      return;
    const [guiState, updateGuiState] = ctx.storage.memory("agy-quota-state-v2", {
      initial: {
        refreshTick: 0,
        manualQuotas: {},
        pushedQuotas: {},
        blocks: {},
        alerts: {}
      }
    });
    const lastQuotaFetchByServer = new Map;
    const lastClientByServer = new Map;
    let stopActiveSubscription;
    function bumpRefreshTick() {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
      });
    }
    function applyServerQuota(serverId, entries, updatedAt, source) {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        draft.blocks ??= {};
        draft.alerts ??= {};
        const snapshot = {
          serverId,
          entries: entries.map((entry) => ({ ...entry })),
          updatedAt
        };
        if (source === "manual") {
          draft.manualQuotas[serverId] = snapshot;
        } else {
          draft.pushedQuotas[serverId] = snapshot;
        }
        delete draft.blocks[serverId];
        delete draft.alerts[serverId];
      });
    }
    function applyServerBlock(serverId, block) {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "none") {
          delete draft.blocks[serverId];
          delete draft.alerts[serverId];
        } else {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        }
      });
    }
    function applyServerError(serverId, err) {
      const block = extractBlockStateFromRpcError(err);
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "cooldown" || block.kind === "tos_disabled") {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        } else {
          delete draft.blocks[serverId];
          draft.alerts[serverId] = block.message;
        }
      });
    }
    function stopSubscription() {
      const stop = stopActiveSubscription;
      stopActiveSubscription = undefined;
      if (!stop)
        return;
      try {
        stop();
      } catch {}
    }
    function resolveTarget(session, signal) {
      return resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);
    }
    function activeAgySession() {
      const session = ctx.sessions.current();
      const model = ctx.screen.current()?.composer.model();
      if (!session || model?.providerID !== GUI_PROVIDER_ID)
        return;
      return session;
    }
    async function copyToClipboard(text, title) {
      if (typeof ctx.system?.copy !== "function")
        return;
      try {
        await ctx.system.copy(text);
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: "Copied to clipboard.",
          variant: "success"
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    function openScrollableModal(options) {
      const ui = ctx.ui;
      if (typeof ctx.dialogs?.open !== "function" || !ui?.Dialog || !ui?.Button) {
        return false;
      }
      ctx.dialogs.open((dialog) => import_solid_js.createComponent(ui.Dialog, {
        title: options.title,
        size: options.size,
        get children() {
          return options.renderBody();
        },
        get footer() {
          const buttons = [];
          if (typeof ctx.system?.copy === "function") {
            buttons.push(import_solid_js.createComponent(ui.Button, {
              variant: "neutral",
              icon: "copy",
              onClick: () => {
                copyToClipboard(options.copyText, options.title);
              },
              children: "Copy"
            }));
          }
          buttons.push(import_solid_js.createComponent(ui.Button, {
            variant: "contrast",
            autofocus: true,
            onClick: () => dialog.close(),
            children: "Close"
          }));
          return buttons;
        }
      }));
      return true;
    }
    async function runStatus(verbose = false, targetSession) {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).status({
          ...target.sessionID ? { sessionID: target.sessionID } : {},
          ...verbose ? { verbose: true } : {}
        }, target.options);
        if (ctx.signal.aborted)
          return;
        const res = parseStatusResponse(raw);
        if (res.block) {
          applyServerBlock(target.serverId, res.block);
        }
        const markdown = res.markdown ?? res.summary;
        const opened = Boolean(ctx.ui?.Markdown) && openScrollableModal({
          title,
          size: verbose ? "x-large" : "large",
          copyText: markdown,
          renderBody: () => import_solid_js.createComponent(ctx.ui.Markdown, { text: markdown })
        });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: res.summary
          });
        }
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    async function runQuota(targetSession) {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).quota({}, target.options);
        if (ctx.signal.aborted)
          return;
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        applyServerQuota(target.serverId, res.entries, now, "manual");
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        const opened = Boolean(ctx.ui?.Code) && openScrollableModal({
          title,
          size: "large",
          copyText: formatted,
          renderBody: () => import_solid_js.createComponent(ctx.ui.Code, { content: formatted, language: "text" })
        });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: formatted
          });
        }
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        applyServerError(target.serverId, err);
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    async function runRefresh(targetSession) {
      const title = "Antigravity: Refresh ACP session";
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        ctx.toast.show({
          title,
          description: "Open a session first to refresh its Antigravity ACP session.",
          icon: "warning",
          variant: "default"
        });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title: "Antigravity ACP session refreshed",
          description: "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).",
          variant: "success"
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    if (opts.commands) {
      ctx.add(import_gui.Command, {
        id: "status",
        title: "Antigravity: Show status",
        description: "Show Antigravity ACP bridge and session status",
        keywords: "antigravity agy acp status",
        group: "Antigravity",
        section: "session",
        run: () => runStatus(false)
      });
      ctx.add(import_gui.Command, {
        id: "status.verbose",
        title: "Antigravity: Show verbose status",
        description: "Show detailed Antigravity ACP diagnostics and session state",
        keywords: "antigravity agy acp status verbose diagnostics",
        group: "Antigravity",
        section: "session",
        run: () => runStatus(true)
      });
      ctx.add(import_gui.Command, {
        id: "quota",
        title: "Antigravity: Show quota",
        description: "Fetch and display remaining Antigravity model quota",
        keywords: "antigravity agy quota usage limits",
        group: "Antigravity",
        section: "model",
        run: () => runQuota()
      });
      ctx.add(import_gui.Command, {
        id: "refresh",
        title: "Antigravity: Refresh ACP session",
        description: "Drop the active Antigravity ACP process while preserving OpenCode chat history",
        keywords: "antigravity agy acp refresh reset restart",
        group: "Antigravity",
        section: "session",
        run: () => runRefresh()
      });
    }
    if (opts.quotaPill) {
      const quotaFetch = import_gui.createLatest(() => {
        const session = activeAgySession();
        const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
        if (!session || !conn)
          return;
        if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
          return;
        const tick = typeof guiState.refreshTick === "number" ? guiState.refreshTick : 0;
        return buildQuotaRequestKey(GUI_PROVIDER_ID, conn.serverId, resolveGuiSessionDirectory(session), tick);
      }, async (key, signal) => {
        if (typeof key !== "string")
          return;
        const parsed = parseQuotaRequestKey(key);
        const liveServer = ctx.servers.get(parsed.serverId);
        if (liveServer && liveServer.connected !== true)
          return;
        const serverClient = liveServer?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
        const combinedSignal = combineAbortSignals(ctx.signal, signal);
        const options = parsed.directory || combinedSignal ? {
          ...parsed.directory ? { location: { directory: parsed.directory } } : {},
          ...combinedSignal ? { signal: combinedSignal } : {}
        } : undefined;
        try {
          const raw = await serverClient.rpc(AgyRpc).quota({}, options);
          const res = parseQuotaResponse(raw);
          const now = Date.now();
          lastQuotaFetchByServer.set(parsed.serverId, now);
          updateGuiState((draft) => {
            draft.blocks ??= {};
            draft.alerts ??= {};
            delete draft.blocks[parsed.serverId];
            delete draft.alerts[parsed.serverId];
          });
          return {
            serverId: parsed.serverId,
            entries: res.entries.map((entry) => ({ ...entry })),
            updatedAt: now
          };
        } catch (err) {
          if (!combinedSignal?.aborted) {
            applyServerError(parsed.serverId, err);
          }
          throw err;
        }
      });
      import_gui.createKeyed(() => resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client), (conn) => {
        stopSubscription();
        const subController = new AbortController;
        const onPluginAbort = () => subController.abort();
        ctx.signal.addEventListener("abort", onPluginAbort, { once: true });
        const syncServerAfterReconnect = (skipDebounce = false) => {
          if (subController.signal.aborted)
            return;
          if (!skipDebounce) {
            const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
            if (lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS)
              return;
          }
          (async () => {
            const statusRaw = await conn.client.rpc(AgyRpc).status({}, { signal: subController.signal }).catch(() => {
              return;
            });
            if (subController.signal.aborted)
              return;
            const block = parseBlockState(statusRaw?.block);
            if (block) {
              applyServerBlock(conn.serverId, block);
              if (isBlockActive(block, Date.now()))
                return;
            }
            bumpRefreshTick();
          })();
        };
        const previousClient = lastClientByServer.get(conn.serverId);
        lastClientByServer.set(conn.serverId, conn.client);
        if (previousClient !== undefined && previousClient !== conn.client) {
          syncServerAfterReconnect(true);
        }
        const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
          onQuotaUpdated: (payload) => {
            if (subController.signal.aborted)
              return;
            applyServerQuota(conn.serverId, payload.entries, payload.updatedAt, "pushed");
          },
          onStateChanged: (block) => {
            if (subController.signal.aborted)
              return;
            const wasBlocked = isBlockActive(guiState.blocks?.[conn.serverId], Date.now());
            applyServerBlock(conn.serverId, block);
            if (block.kind === "none" && wasBlocked) {
              bumpRefreshTick();
            }
          }
        });
        const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
          syncServerAfterReconnect(false);
        });
        const timer = setInterval(() => {
          if (subController.signal.aborted)
            return;
          const live = ctx.servers.get(conn.serverId);
          if (live && live.connected !== true)
            return;
          if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
            return;
          bumpRefreshTick();
        }, QUOTA_REFRESH_MS);
        stopActiveSubscription = () => {
          clearInterval(timer);
          ctx.signal.removeEventListener("abort", onPluginAbort);
          subController.abort();
          unsubscribeRpc();
          unsubscribeReconnect();
        };
      }, {
        equals: isSameGuiServerConnection,
        otherwise: () => {
          stopSubscription();
        }
      });
      ctx.add(import_gui.ComposerPill, {
        id: "quota",
        show(input) {
          const model = input.screen.composer.model();
          if (model?.providerID !== GUI_PROVIDER_ID)
            return;
          const session = input.session;
          const serverId = session.server.id;
          const manual = guiState.manualQuotas?.[serverId];
          const pushed = guiState.pushedQuotas?.[serverId];
          const entries = selectServerQuotaEntries(serverId, quotaFetch.latest, manual, pushed);
          const isActiveServer = activeAgySession()?.server.id === serverId;
          const now = Date.now();
          const block = guiState.blocks?.[serverId];
          const cooldownExpired = block?.kind === "cooldown" && !isBlockActive(block, now);
          const storedAlert = cooldownExpired ? undefined : guiState.alerts?.[serverId];
          const liveError = isActiveServer && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
          const alert = storedAlert ?? liveError;
          return buildComposerPillView({
            providerID: model.providerID,
            modelID: model.modelID,
            entries,
            loading: isActiveServer && quotaFetch.loading,
            hasError: Boolean(alert) || isActiveServer && quotaFetch.error !== undefined,
            ...block ? { block } : {},
            ...alert ? { alert } : {},
            nowMs: now,
            actions: {
              showStatus: () => {
                runStatus(false, session);
              },
              showVerboseStatus: () => {
                runStatus(true, session);
              },
              showQuota: () => {
                runQuota(session);
              },
              refreshSession: () => {
                runRefresh(session);
              }
            }
          });
        }
      });
    }
    return () => {
      stopSubscription();
    };
  }
});
