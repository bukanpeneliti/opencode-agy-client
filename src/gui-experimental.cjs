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

// src/rpc.ts
var import_rpc = require("@opencode/plugin/rpc");
var AgyRpc = import_rpc.Rpc.define({
  id: "agy-client",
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
          }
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
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                percentRemaining: { type: "number" },
                label: { type: "string" },
                resetTimeIso: { type: "string" }
              },
              required: ["name", "percentRemaining", "label"],
              additionalProperties: false
            }
          }
        },
        required: ["text", "entries"],
        additionalProperties: false
      },
      errors: {
        quota_failed: {
          type: "object",
          properties: { message: { type: "string" } },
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
        properties: { count: { type: "number" } },
        required: ["count"],
        additionalProperties: false
      }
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
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
function formatQuotaBadge(entries, modelID, nowMs = Date.now()) {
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
  const line = message.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(" ");
  return line || "Antigravity request failed.";
}

// src/gui-helpers.ts
var GUI_PROVIDER_ID = "agy-client";
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseStatusResponse(raw) {
  const summary = isRecord2(raw) && typeof raw.summary === "string" ? raw.summary : "";
  return { summary: summary.trim() || "No Antigravity status summary returned." };
}
function parseQuotaResponse(raw) {
  const record = isRecord2(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  const rawEntries = Array.isArray(record.entries) ? record.entries : [];
  const entries = [];
  for (const item of rawEntries) {
    if (!isRecord2(item))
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
function selectServerQuotaEntries(serverId, fetched, manual) {
  const candidates = [fetched, manual].filter((snapshot) => snapshot !== undefined && snapshot.serverId === serverId);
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
function buildComposerPillView(input) {
  if (input.providerID !== GUI_PROVIDER_ID)
    return;
  const badge = formatQuotaBadge(input.entries, input.modelID, input.nowMs);
  const tone = badge ? quotaLevelToPillTone(badge.level) : input.hasError ? "warning" : undefined;
  const icon = badge ? quotaLevelToPillIcon(badge.level) : input.hasError ? "warning" : "status";
  const label = badge ? formatGuiPillLabel(badge) : input.loading ? "AGY …" : "AGY";
  const quotaDetail = badge ? formatGuiQuotaRowDetail(badge) : input.loading ? "loading…" : input.hasError ? "unavailable" : undefined;
  const rows = [
    {
      id: "status",
      label: "Show status",
      icon: "info",
      run: input.actions.showStatus
    },
    {
      id: "status-verbose",
      label: "Show verbose status",
      icon: "code-lines",
      run: input.actions.showVerboseStatus
    },
    {
      id: "quota",
      label: "Show quota",
      icon: "speed-test",
      ...quotaDetail ? { detail: quotaDetail } : {},
      ...tone ? { tone } : {},
      run: input.actions.showQuota
    },
    {
      id: "refresh",
      label: "Refresh ACP session",
      icon: "refresh",
      run: input.actions.refreshSession
    }
  ];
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
var QUOTA_EVENT_COOLDOWN_MS = 5000;
var gui_default = import_gui.Plugin.define({
  setup(ctx) {
    const opts = resolveGuiOptions(ctx.options);
    if (!opts.enabled)
      return;
    const [guiState, updateGuiState] = ctx.storage.memory("agy-quota-state", {
      initial: { refreshTick: 0, manualQuota: undefined }
    });
    let lastQuotaFetchAt = 0;
    let stopActiveSubscription;
    function bumpRefreshTick() {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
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
        await ctx.dialogs.alert({
          title,
          description: res.summary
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
    async function runQuota(targetSession) {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).quota({}, target.options);
        if (ctx.signal.aborted)
          return;
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        lastQuotaFetchAt = now;
        updateGuiState((draft) => {
          draft.manualQuota = {
            serverId: target.serverId,
            entries: res.entries.map((entry) => ({ ...entry })),
            updatedAt: now
          };
        });
        await ctx.dialogs.alert({
          title,
          description: formatQuotaDialogMessage(res.entries, res.text)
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
        if (!session)
          return;
        const tick = typeof guiState.refreshTick === "number" ? guiState.refreshTick : 0;
        return buildQuotaRequestKey(GUI_PROVIDER_ID, session.server.id, resolveGuiSessionDirectory(session), tick);
      }, async (key, signal) => {
        if (typeof key !== "string")
          return;
        const parsed = parseQuotaRequestKey(key);
        const serverClient = ctx.servers.get(parsed.serverId)?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
        const combinedSignal = combineAbortSignals(ctx.signal, signal);
        const options = parsed.directory || combinedSignal ? {
          ...parsed.directory ? { location: { directory: parsed.directory } } : {},
          ...combinedSignal ? { signal: combinedSignal } : {}
        } : undefined;
        const raw = await serverClient.rpc(AgyRpc).quota({}, options);
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        lastQuotaFetchAt = now;
        return {
          serverId: parsed.serverId,
          entries: res.entries.map((entry) => ({ ...entry })),
          updatedAt: now
        };
      });
      import_gui.createKeyed(() => activeAgySession()?.server.id, (serverId) => {
        stopSubscription();
        if (typeof serverId !== "string")
          return;
        const subController = new AbortController;
        const onPluginAbort = () => subController.abort();
        ctx.signal.addEventListener("abort", onPluginAbort, { once: true });
        const client = ctx.servers.get(serverId)?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
        let unsubscribe;
        try {
          unsubscribe = client.rpc(AgyRpc).events.on("quota_updated", () => {
            if (Date.now() - lastQuotaFetchAt > QUOTA_EVENT_COOLDOWN_MS) {
              bumpRefreshTick();
            }
          }, { signal: subController.signal });
        } catch {}
        const timer = setInterval(() => {
          bumpRefreshTick();
        }, QUOTA_REFRESH_MS);
        stopActiveSubscription = () => {
          clearInterval(timer);
          ctx.signal.removeEventListener("abort", onPluginAbort);
          subController.abort();
          try {
            unsubscribe?.();
          } catch {}
        };
      }, {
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
          const manual = guiState.manualQuota;
          const entries = selectServerQuotaEntries(serverId, quotaFetch.latest, manual);
          const isActiveServer = activeAgySession()?.server.id === serverId;
          return buildComposerPillView({
            providerID: model.providerID,
            modelID: model.modelID,
            entries,
            loading: isActiveServer && quotaFetch.loading,
            hasError: isActiveServer && quotaFetch.error !== undefined,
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
