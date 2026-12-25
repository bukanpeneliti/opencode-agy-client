// @ts-check
/**
 * Antigravity (opencode-agy-client) for OpenCode Rune.
 */

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const helpers = /** @type {any} */ (require("./helpers.js"));

const RPC_ID = "agy-client";
const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_SECONDS = helpers.QUOTA_REFRESH_INTERVAL_MS / 1000;
const QUOTA_REFRESHED_FEEDBACK_SECONDS = 2.5;
const RPC_RETRY_DELAY_SECONDS = 1.5;
const RPC_RETRY_MAX_ATTEMPTS = 2;
const RPC_TIMEOUT_SECONDS = 30;
const PLUGIN_REQUEST_TIMEOUT_SECONDS = 30;
const PLUGIN_UPDATE_TIMEOUT_SECONDS = 120;
const CODE_MODE_FOOTER = "Turn on the MCP servers Antigravity can use in Code Mode. Changes apply to new sessions.";
const FORWARD_FOOTER = "Turn on the MCP servers to connect directly to Antigravity. Changes apply to new sessions.";

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Store = ctx.GetService("Store");
    const System = ctx.GetService("System");
    const Popover = ctx.GetService("Popover");
    const Servers = (() => { try { return ctx.GetService("Servers"); } catch { return null; } })();
    const Models = (() => { try { return ctx.GetService("Models"); } catch { return null; } })();
    const App = (() => { try { return ctx.GetService("App"); } catch { return null; } })();
    const Composer = (() => { try { return ctx.GetService("Composer"); } catch { return null; } })();
    const getToast = () => ctx.services.Toast;
    const getDialog = () => ctx.services.Dialog;
    const getNotifications = () => { try { return ctx.services.Notifications; } catch { return null; } };
    const getI18n = () => { try { return ctx.services.I18n; } catch { return null; } };
    const getTheme = () => { try { return ctx.services.Theme; } catch { return null; } };
    const currentServerKey = () => {
        if (!Servers || typeof Servers.Current !== "function") return "";
        try { return String(Servers.Current() || ""); } catch { return ""; }
    };
    const hasServersService = Boolean(Servers && typeof Servers.Current === "function");
    const isOriginServerInactive = () => hasServersService && currentServerKey() === "";
    let activeServerKey = currentServerKey();
    /**
     * @param {string} serverKey
     * @returns {boolean}
     */
    const isStaleServerKey = (serverKey) => {
        const current = currentServerKey();
        if (hasServersService && current === "") return true;
        return serverKey !== "" && current !== "" && serverKey !== current;
    };

    const settingsChanged = ctx.CreateSignal();
    const quotaChanged = ctx.CreateSignal();
    const updateChanged = ctx.CreateSignal();
    const portEditor = ctx.CreateEditor("");
    const tokenEditor = ctx.CreateEditor("");
    const updatePrefs = Store.Value("update-prefs", { autoCheck: true, lastCheckedAt: 0 });
    const quotaMemory = Store.Memory("agy-quota-state-v1", {
        quotaSessionId: "", quotaServerKey: "", quotaEntries: [], quotaUpdatedAt: 0, block: { kind: "none" }, alert: "",
    });
    const storedQuotaRaw = quotaMemory.Get();
    const storedServerKey = helpers.isRecord(storedQuotaRaw) && typeof storedQuotaRaw.quotaServerKey === "string" ? storedQuotaRaw.quotaServerKey : "";
    const storedMatchesServer = !isOriginServerInactive() && (storedServerKey === "" || activeServerKey === "" || storedServerKey === activeServerKey);
    const storedQuota = /** @type {any} */ (helpers.isRecord(storedQuotaRaw) && storedMatchesServer ? storedQuotaRaw : {});
    const storedBlock =
        helpers.isRecord(storedQuota.block) &&
        (storedQuota.block.kind === "none" || storedQuota.block.kind === "cooldown" || storedQuota.block.kind === "tos_disabled")
            ? storedQuota.block
            : { kind: "none" };

    let disposed = false;
    let autoUpdatePending = false;
    let windowVisible = true;
    let badgesPublished = false;
    let badgesSignature = "";
    let lastBadgesInputKey = "";
    let quotaStateVersion = 0;
    let lastLoadedPort = -1;
    let lastSnapshotSignature = "";
    let manualRefreshSeq = 0;
    let quotaRefreshFlight = /** @type {any} */ (null);
    let modelsChangedGeneration = 0;
    let cachedModels = /** @type {any} */ (undefined);
    let hasCachedModels = false;
    let cachedCatalogKey = "";
    let cachedModelsGeneration = -1;
    let quotaRefreshedHandle = /** @type {any} */ (null);
    let titlebarContribution = /** @type {any} */ (null);
    const retryHandles = /** @type {Record<string, any>} */ ({ settings: null, quota: null });
    const tasks = /** @type {any[]} */ ([]);

    const isServerLive = () => {
        try {
            return typeof Server.IsLive === "function" ? Server.IsLive() : true;
        } catch {
            return true;
        }
    };

    const state = /** @type {any} */ ({
        snapshot: undefined, loading: true, saving: false, settingsError: "", needsRefresh: false,
        updateAvailable: false, updateStatus: "idle",
        quotaSessionId: typeof storedQuota.quotaSessionId === "string" ? storedQuota.quotaSessionId : "",
        quotaServerKey: storedMatchesServer ? (storedServerKey || activeServerKey) : activeServerKey,
        quotaEntries: Array.isArray(storedQuota.quotaEntries) ? storedQuota.quotaEntries : [],
        quotaUpdatedAt: typeof storedQuota.quotaUpdatedAt === "number" && Number.isFinite(storedQuota.quotaUpdatedAt) ? storedQuota.quotaUpdatedAt : 0,
        quotaLoading: false, quotaRefreshed: false, block: storedBlock,
        alert: typeof storedQuota.alert === "string" ? storedQuota.alert : "", connected: isServerLive(),
    });

    const quotaSeq = helpers.createQuotaSequenceGuard();

    const fireSettings = () => { if (!disposed) settingsChanged.Fire(); };
    const fireQuota = () => { if (!disposed) quotaChanged.Fire(); };
    const fireUpdate = () => { if (!disposed) updateChanged.Fire(); };
    const refreshTitlebarItem = () => {
        if (titlebarContribution && typeof titlebarContribution.Refresh === "function") {
            try { titlebarContribution.Refresh(); } catch {}
        }
    };
    /**
     * @param {any} handle
     * @returns {any}
     */
    const trackTask = (handle) => { if (handle) tasks.push(handle); return handle; };
    /** @param {string} kind */
    const cancelRetry = (kind) => {
        const h = retryHandles[kind];
        if (h && typeof h.cancel === "function") h.cancel();
        retryHandles[kind] = null;
    };
    const clearQuotaRefreshed = () => {
        if (quotaRefreshedHandle && typeof quotaRefreshedHandle.cancel === "function") {
            try { quotaRefreshedHandle.cancel(); } catch {}
        }
        quotaRefreshedHandle = null;
        state.quotaRefreshed = false;
    };
    const markQuotaRefreshed = () => {
        clearQuotaRefreshed();
        if (disposed) return;
        state.quotaRefreshed = true;
        quotaRefreshedHandle = task.delay(QUOTA_REFRESHED_FEEDBACK_SECONDS, () => {
            quotaRefreshedHandle = null;
            if (!disposed && state.quotaRefreshed) {
                state.quotaRefreshed = false;
                fireQuota();
            }
        });
    };
    /**
     * @param {string} kind
     * @param {number} attempt
     * @param {(attempt: number) => any} fn
     */
    const scheduleRetry = (kind, attempt, fn) => {
        retryHandles[kind] = task.delay(RPC_RETRY_DELAY_SECONDS, () => {
            retryHandles[kind] = null;
            if (!disposed) void fn(attempt + 1);
        });
    };
    /** @param {any} err @returns {boolean} */
    const isTransientRpcUnavailable = (err) =>
        helpers.extractRpcError(err).kind === "none" && /rpc is unavailable/i.test(helpers.formatRpcError(err));
    const routedSession = () => {
        const s = Sessions.Routed();
        return s === undefined || s === null ? undefined : s;
    };
    /** @param {any} s @returns {any} */
    const sessionDirectory = (s) => (s && typeof s.directory === "string" && s.directory !== "" ? s.directory : undefined);
    let lastRoutedKey = (() => {
        const s = routedSession();
        return s ? [s.id, s.providerId || "", s.modelId || ""].join("|") : "";
    })();
    const isCommandsEnabled = () => { settingsChanged.Version(); return !state.snapshot || state.snapshot.effective.gui.commands !== false; };
    const getQuotaPillMode = () => helpers.normalizeGuiQuotaPillSetting(state.snapshot?.effective?.gui?.quotaPill);
    const isQuotaPillEnabled = () => { settingsChanged.Version(); return getQuotaPillMode() !== "off"; };
    const quotaPillDisabled = () => getQuotaPillMode() === "off";
    function publishModelBadges() {
        if (disposed || isOriginServerInactive() || !Models || typeof Models.SetBadges !== "function" || typeof Models.List !== "function") return;
        if (typeof helpers.buildModelQuotaBadges !== "function") return;
        let badges = /** @type {any[]} */ ([]);
        let inputKey = "disabled";
        if (!quotaPillDisabled()) {
            const serverKeyNow = currentServerKey();
            const serverMatches = state.quotaServerKey === "" || serverKeyNow === "" || state.quotaServerKey === serverKeyNow;
            const block = serverMatches ? state.block : { kind: "none" };
            const now = System.Now();
            const isBlocked = helpers.isBlockActive(block, now);
            const cachedInputKey = [serverMatches ? 1 : 0, quotaStateVersion, isBlocked ? 1 : 0, cachedCatalogKey].join("|");
            if (badgesPublished && hasCachedModels && cachedModelsGeneration === modelsChangedGeneration && cachedInputKey === lastBadgesInputKey) return;
            let models;
            if (hasCachedModels && cachedModelsGeneration === modelsChangedGeneration) {
                models = cachedModels;
            } else {
                try {
                    models = Models.List();
                } catch {
                    return;
                }
                cachedModels = models;
                hasCachedModels = true;
                cachedCatalogKey = Array.isArray(models)
                    ? models.map((m) => (m && m.providerId === PROVIDER_ID && typeof m.modelId === "string" ? m.modelId : "")).filter(Boolean).join(",")
                    : "";
                cachedModelsGeneration = modelsChangedGeneration;
            }
            inputKey = [serverMatches ? 1 : 0, quotaStateVersion, isBlocked ? 1 : 0, cachedCatalogKey].join("|");
            if (badgesPublished && inputKey === lastBadgesInputKey) return;
            try {
                badges = helpers.buildModelQuotaBadges(
                    models,
                    serverMatches ? state.quotaEntries : [],
                    block,
                    now,
                    serverMatches ? state.alert : "",
                ) || [];
            } catch {
                return;
            }
        } else if (badgesPublished && inputKey === lastBadgesInputKey) {
            return;
        }
        const signature = badges.map((b) => `${b.modelId}:${b.label}:${b.critical ? 1 : 0}`).join("|");
        if (badgesPublished && signature === badgesSignature) {
            lastBadgesInputKey = inputKey;
            return;
        }
        if (!badgesPublished && badges.length === 0) {
            badgesSignature = signature;
            lastBadgesInputKey = inputKey;
            return;
        }
        try {
            Models.SetBadges(badges);
        } catch {
            return;
        }
        badgesPublished = true;
        badgesSignature = signature;
        lastBadgesInputKey = inputKey;
    }
    const notifySessionAndServer = () => {
        const routed = routedSession();
        const sessionId = routed && routed.providerId === PROVIDER_ID && typeof routed.id === "string" && routed.id !== "" ? routed.id : (typeof state.quotaSessionId === "string" && state.quotaSessionId !== "" ? state.quotaSessionId : "");
        const server = currentServerKey();
        return { sessionId, server };
    };
    /** @param {any} spec */
    const notifyViaHost = (spec) => {
        if (disposed) return;
        const Notifications = getNotifications();
        if (!Notifications || typeof Notifications.Notify !== "function") return;
        try {
            Notifications.Notify(spec);
        } catch {}
    };
    /**
     * @param {any} notice
     * @param {any} blockKind
     */
    const notifyBlockTransition = (notice, blockKind) => {
        if (!notice) return;
        const kind = typeof blockKind === "string" && blockKind !== "" ? blockKind : "none";
        const { sessionId, server } = notifySessionAndServer();
        const serverKeyForId = server !== "" ? server : "local";
        notifyViaHost({
            id: `agy-client.block.${serverKeyForId}.${kind}`,
            title: notice.title,
            body: notice.message,
            ...(sessionId !== "" ? { sessionId } : {}),
            ...(server !== "" ? { server } : {}),
            ...(kind === "tos_disabled" ? { variant: "error" } : {}),
        });
    };
    /** @param {any} version */
    const notifyUpdateAvailable = (version) => {
        const versionText = typeof version === "string" && version !== "" ? version : String(version || "");
        const { sessionId, server } = notifySessionAndServer();
        notifyViaHost({
            id: `agy-client.update.${versionText}`,
            title: "Antigravity Update Available",
            body: helpers.formatUpdateAvailableMessage(version),
            ...(sessionId !== "" ? { sessionId } : {}),
            ...(server !== "" ? { server } : {}),
        });
    };

    /**
     * @param {string} method
     * @param {any} input
     * @param {any} directory
     * @returns {Promise<any>}
     */
    async function callAgyRpc(method, input, directory) {
        const response = await Server.RpcAsync(RPC_ID, method, input || {}, { ...(directory ? { directory } : {}), timeout: RPC_TIMEOUT_SECONDS });
        return disposed ? undefined : helpers.unwrapRpcPayload(method, response);
    }

    function persistQuotaMemory() {
        quotaMemory.Set({
            quotaSessionId: state.quotaSessionId,
            quotaServerKey: state.quotaServerKey,
            quotaEntries: state.quotaEntries,
            quotaUpdatedAt: state.quotaUpdatedAt,
            block: state.block,
            alert: state.alert,
        });
    }

    /**
     * @param {any} event
     * @returns {any}
     */
    function applyBlockEventCore(event) {
        const next = helpers.nextBlockAlertState({ block: state.block, alert: state.alert }, event, System.Now());
        state.block = next.block;
        state.alert = next.alert;
        state.quotaServerKey = currentServerKey() || state.quotaServerKey;
        if (next.notice) notifyBlockTransition(next.notice, next.block && next.block.kind);
        return next;
    }

    /**
     * @param {any} event
     * @returns {any}
     */
    function applyBlockEvent(event) {
        const next = applyBlockEventCore(event);
        quotaStateVersion += 1;
        persistQuotaMemory();
        return next;
    }

    /**
     * @param {any} block
     * @returns {any}
     */
    function applyBlock(block) {
        if (!block) return undefined;
        const next = applyBlockEvent({ kind: "state_changed", block });
        state.quotaLoading = false;
        fireQuota();
        publishModelBadges();
        return next;
    }

    /**
     * @param {any} sessionId
     * @param {any} entries
     * @param {any} updatedAt
     */
    function applyQuota(sessionId, entries, updatedAt) {
        applyBlockEventCore({ kind: "quota_updated" });
        state.quotaServerKey = currentServerKey() || state.quotaServerKey;
        state.quotaSessionId = sessionId;
        state.quotaEntries = entries;
        state.quotaUpdatedAt = updatedAt;
        state.quotaLoading = false;
        quotaStateVersion += 1;
        persistQuotaMemory();
        fireQuota();
        publishModelBadges();
    }

    /**
     * @param {any} autoCheck
     * @param {any} lastCheckedAt
     */
    function updateUpdatePrefs(autoCheck, lastCheckedAt) {
        const prefs = updatePrefs.Get();
        updatePrefs.Set({
            autoCheck: autoCheck !== undefined ? autoCheck : !(prefs && prefs.autoCheck === false),
            lastCheckedAt: lastCheckedAt !== undefined ? lastCheckedAt : (prefs && typeof prefs.lastCheckedAt === "number" ? prefs.lastCheckedAt : 0),
        });
    }

    /**
     * @param {any} value
     * @returns {string}
     */
    function stableStringify(value) {
        if (value === null || value === undefined) return "null";
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
        if (typeof value === "object") {
            const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
            if (entries.length > 0) return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
            return JSON.stringify(String(value));
        }
        return JSON.stringify(String(value));
    }

    /**
     * @param {any} result
     * @returns {string}
     */
    function snapshotContentSignature(result) {
        if (!result || typeof result !== "object") return "";
        const content = { ...result };
        delete content.updatedAt;
        return stableStringify(content);
    }

    /** @param {any} result */
    function commitSnapshot(result) {
        const hadSnapshot = state.snapshot !== undefined;
        if (hadSnapshot && result === state.snapshot) return;
        const signature = snapshotContentSignature(result);
        if (signature !== "" && hadSnapshot && signature === lastSnapshotSignature) return;
        lastSnapshotSignature = signature;
        const prevMode = getQuotaPillMode();
        state.snapshot = result;
        const nextMode = getQuotaPillMode();
        if (result && result.effective && result.effective.updates) {
            const nextAuto = result.effective.updates.autoCheck !== false;
            const prefs = updatePrefs.Get();
            if (!prefs || prefs.autoCheck !== nextAuto) updateUpdatePrefs(nextAuto, undefined);
        }
        if (result.requiresRefresh === true) state.needsRefresh = true; else if (result.requiresRefresh === false && (!Array.isArray(result.changedKeys) || result.changedKeys.length > 0)) state.needsRefresh = false;
        const portInfo = result.quotaBridgePort;
        if (portInfo && !portInfo.readOnly && portInfo.port !== lastLoadedPort && !portEditor.Focused()) {
            lastLoadedPort = portInfo.port;
            portEditor.SetText(portInfo.source === "storage" && portInfo.port > 0 ? String(portInfo.port) : "");
        }
        publishModelBadges();
        if (
            (!hadSnapshot || (prevMode !== "always" && nextMode === "always")) &&
            !disposed &&
            windowVisible === true &&
            state.connected === true &&
            !helpers.isBlockActive(state.block, System.Now()) &&
            (!state.quotaUpdatedAt || (System.Now() - state.quotaUpdatedAt) >= 60_000)
        ) {
            void refreshQuota(false);
        }
    }

    /** @param {number} [attempt] @returns {Promise<void>} */
    async function loadSettings(attempt) {
        const retryAttempt = typeof attempt === "number" ? attempt : 0;
        const requestServerKey = currentServerKey();
        cancelRetry("settings");
        state.loading = true;
        fireSettings();
        try {
            const snapshot = helpers.parseSettingsSnapshot(await callAgyRpc("getSettings", {}, undefined));
            if (disposed || isStaleServerKey(requestServerKey)) return;
            if (snapshot) { state.settingsError = ""; commitSnapshot(snapshot); }
            else state.settingsError = "Could not read Antigravity settings.";
        } catch (err) {
            if (disposed || isStaleServerKey(requestServerKey)) return;
            if (isTransientRpcUnavailable(err) && retryAttempt < RPC_RETRY_MAX_ATTEMPTS) {
                scheduleRetry("settings", retryAttempt, loadSettings);
                state.loading = false;
                fireSettings();
                return;
            }
            state.settingsError = helpers.formatSettingsError(err);
        }
        state.loading = false;
        fireSettings();
    }

    /**
     * @param {string} method
     * @param {any} input
     * @param {any} [successMessage]
     * @returns {Promise<boolean>}
     */
    async function saveSettings(method, input, successMessage) {
        const requestServerKey = currentServerKey();
        state.saving = true;
        fireSettings();
        let saved = false;
        try {
            const result = helpers.parseSettingsChangedEvent(await callAgyRpc(method, input, undefined));
            if (disposed || isStaleServerKey(requestServerKey)) return false;
            if (result) commitSnapshot(result);
            if (successMessage) getToast().Success("Antigravity", successMessage);
            saved = true;
        } catch (err) {
            if (disposed || isStaleServerKey(requestServerKey)) return false;
            state.settingsError = helpers.formatSettingsError(err);
            getToast().Error("Antigravity", state.settingsError);
        }
        state.saving = false;
        fireSettings();
        return saved;
    }

    /**
     * @param {any} patch
     * @param {any} [successMessage]
     * @returns {Promise<boolean>}
     */
    async function mutateSettings(patch, successMessage) {
        if (disposed || state.saving) return false;
        state.settingsError = "";
        return saveSettings("updateSettings", patch, successMessage);
    }

    /** @param {string} kind @returns {Promise<void>} */
    async function saveQuotaBridgeField(kind) {
        if (kind === "port") {
            const check = helpers.validateQuotaBridgePortInput(portEditor.Text());
            if (!check.ok) { getToast().Error("Antigravity", check.message); return; }
            if (check.port === null) {
                const snap = state.snapshot;
                const portInfo = snap ? snap.quotaBridgePort : undefined;
                const overrides = snap ? snap.overrides : undefined;
                const canClearPort = (overrides && overrides.quotaBridge && overrides.quotaBridge.port !== undefined) || (portInfo && portInfo.source === "storage" && portInfo.port > 0);
                if (!canClearPort) return;
            }
            await mutateSettings({ quotaBridge: { port: check.port } }, check.port === null ? "Quota bridge port set to automatic." : "Quota bridge port saved.");
        } else {
            const check = helpers.validateQuotaBridgeToken(tokenEditor.Text());
            if (!check.ok) { getToast().Error("Antigravity", check.message); return; }
            if (await mutateSettings({ quotaBridge: { token: check.token } }, "Quota bridge token saved.")) tokenEditor.SetText("");
        }
    }

    async function clearQuotaBridgeToken() {
        if (await mutateSettings({ quotaBridge: { token: null } }, "Quota bridge token cleared.")) tokenEditor.SetText("");
    }

    async function resetAllSettings() {
        if (disposed || state.saving) return;
        const count = helpers.countSettingsOverrides(state.snapshot ? state.snapshot.overrides : undefined);
        const confirmed = await getDialog().ConfirmAsync({
            title: "Reset Antigravity settings",
            body: count > 0 ? "Clear " + count + " saved setting" + (count === 1 ? "" : "s") + " and restore defaults?" : "Restore default Antigravity settings?",
            confirmLabel: "Reset all settings",
            destructive: true,
        });
        if (confirmed && !disposed) await saveSettings("resetSettings", {}, "Settings reset to defaults.");
    }

    /** @param {boolean} verbose @returns {Promise<void>} */
    async function runStatus(verbose) {
        const session = routedSession();
        const requestServerKey = currentServerKey();
        const input = {};
        if (session) input.sessionID = session.id;
        if (verbose) input.verbose = true;
        const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
        try {
            const result = helpers.parseStatusResponse(await callAgyRpc("status", input, sessionDirectory(session)));
            if (disposed || isStaleServerKey(requestServerKey)) return;
            if (result.block) applyBlock(result.block);
            getDialog().Open(verbose ? "status.verbose" : "status", { title, markdown: result.markdown !== undefined ? result.markdown : result.summary });
        } catch (err) {
            if (!disposed && !isStaleServerKey(requestServerKey)) getToast().Error(title, helpers.formatRpcError(err));
        }
    }

    /** @param {any} opts @returns {Promise<any>} */
    function joinOrStartQuotaFlight(opts) {
        const session = opts.session;
        const requestServerKey = opts.requestServerKey;
        const isManual = opts.manual === true;
        const isDialog = opts.dialog === true;
        const showErrors = opts.showErrors === true;
        const retryAttempt = typeof opts.attempt === "number" ? opts.attempt : 0;
        const key = requestServerKey || "";
        const existing = quotaRefreshFlight;
        if (existing && existing.key === key) {
            if (isManual) {
                existing.manualSeq = ++manualRefreshSeq;
                existing.showErrors = true;
                clearQuotaRefreshed();
                state.quotaLoading = true;
                if (session) {
                    state.quotaSessionId = session.id;
                    state.quotaServerKey = requestServerKey;
                    existing.sessionId = session.id;
                }
                fireQuota();
            } else if (showErrors || isDialog) {
                existing.showErrors = true;
                if (isDialog) existing.dialog = true;
                if (session && session.providerId === PROVIDER_ID) {
                    state.quotaSessionId = session.id;
                    state.quotaServerKey = requestServerKey;
                    existing.sessionId = session.id;
                }
                if (isDialog) {
                    state.quotaLoading = true;
                    fireQuota();
                }
            } else if (session && session.providerId === PROVIDER_ID && state.quotaSessionId !== session.id) {
                state.quotaSessionId = session.id;
                state.quotaServerKey = requestServerKey;
                existing.sessionId = session.id;
            }
            return existing.promise;
        }
        cancelRetry("quota");
        const manualSeq = isManual ? ++manualRefreshSeq : 0;
        if (isManual) clearQuotaRefreshed();
        const showLoading = isManual || showErrors || isDialog || state.quotaEntries.length === 0;
        state.quotaLoading = showLoading;
        if (session) {
            state.quotaSessionId = session.id;
            state.quotaServerKey = requestServerKey;
        }
        if (showLoading) fireQuota();
        const seq = quotaSeq.next();
        const flight = /** @type {any} */ ({ key, sessionId: session && typeof session.id === "string" ? session.id : "", manualSeq, showErrors: showErrors || isManual, dialog: isDialog, promise: null });
        const run = (async () => {
            try {
                const res = helpers.parseQuotaResponse(await callAgyRpc("quota", {}, sessionDirectory(session)));
                if (disposed || isStaleServerKey(requestServerKey)) return { status: "skipped" };
                if (quotaSeq.isLatest(seq)) {
                    if (flight.manualSeq && flight.manualSeq === manualRefreshSeq) markQuotaRefreshed();
                    const active = routedSession();
                    const sid = active && active.providerId === PROVIDER_ID ? active.id : session ? session.id : "";
                    applyQuota(sid, res.entries, System.Now());
                    return { status: "success", res };
                }
                if (flight.manualSeq && flight.manualSeq === manualRefreshSeq) {
                    markQuotaRefreshed();
                    fireQuota();
                }
                return { status: "success", res };
            } catch (err) {
                if (disposed || isStaleServerKey(requestServerKey)) return { status: "skipped", err };
                if (!quotaSeq.isLatest(seq)) return { status: "error", err, toasted: false };
                if (!flight.showErrors && isTransientRpcUnavailable(err) && retryAttempt < RPC_RETRY_MAX_ATTEMPTS && !helpers.isBlockActive(state.block, System.Now())) {
                    scheduleRetry("quota", retryAttempt, (n) => {
                        if (!helpers.isBlockActive(state.block, System.Now())) return refreshQuota(false, n);
                    });
                    const wasLoading = state.quotaLoading;
                    state.quotaLoading = false;
                    if (wasLoading) fireQuota();
                    return { status: "retry", err };
                }
                const block = helpers.extractRpcError(err);
                let toasted = false;
                if (block.kind !== "none") applyBlock(block);
                else if (flight.dialog && !flight.manualSeq) applyBlock(block);
                else {
                    state.alert = helpers.formatRpcError(err);
                    quotaStateVersion += 1;
                    state.quotaLoading = false;
                    fireQuota();
                }
                if (flight.showErrors) {
                    getToast().Error("Antigravity Quota", helpers.formatRpcError(err));
                    toasted = true;
                }
                return { status: "error", err, toasted };
            }
        })();
        flight.promise = run;
        quotaRefreshFlight = flight;
        void run.finally(() => {
            if (quotaRefreshFlight === flight) quotaRefreshFlight = null;
        });
        return run;
    }

    async function runQuota() {
        const session = routedSession();
        const requestServerKey = currentServerKey();
        if (helpers.isBlockActive(state.block, System.Now())) {
            getToast().Info("Antigravity Quota", state.block.message || (state.block.kind === "tos_disabled" ? "Google disabled Antigravity on this account for a Terms of Service violation." : "Quota refresh is paused during cooldown."));
            return;
        }
        const outcome = await joinOrStartQuotaFlight({ session: session || undefined, requestServerKey, showErrors: true, manual: false, attempt: 0, dialog: true });
        if (!outcome || outcome.status === "skipped" || disposed || isStaleServerKey(requestServerKey)) return;
        if (outcome.status === "success") {
            const now = System.Now();
            getDialog().Open("quota", { text: helpers.formatQuotaDialogMessage(outcome.res.entries, outcome.res.text, now) });
            return;
        }
        if (outcome.status === "error" && !outcome.toasted) getToast().Error("Antigravity Quota", helpers.formatRpcError(outcome.err));
    }

    /**
     * @param {any} showErrors
     * @param {number} [attempt]
     * @param {any} [manual]
     * @returns {Promise<any>}
     */
    async function refreshQuota(showErrors, attempt, manual) {
        const retryAttempt = typeof attempt === "number" ? attempt : 0;
        const isManual = manual === true;
        const isBackground = !showErrors && !isManual;
        const mode = getQuotaPillMode();
        const session = routedSession();
        if (!session || (!showErrors && session.providerId !== PROVIDER_ID && mode !== "always")) return;
        if (isBackground && (state.snapshot === undefined || !isServerLive() || mode === "off")) return;
        if (helpers.isBlockActive(state.block, System.Now())) {
            if (isManual) {
                getToast().Info("Antigravity Quota", state.block.message || (state.block.kind === "tos_disabled" ? "Google disabled Antigravity on this account for a Terms of Service violation." : "Quota refresh is paused during cooldown."));
            }
            return;
        }
        const requestServerKey = currentServerKey();
        return joinOrStartQuotaFlight({ session, requestServerKey, showErrors: showErrors === true, manual: isManual, attempt: retryAttempt, dialog: false });
    }

    async function runRefresh() {
        const session = routedSession();
        const requestServerKey = currentServerKey();
        if (!session) { getToast().Info("Antigravity", "Open a session first before you refresh it."); return; }
        try {
            await callAgyRpc("reset", { sessionID: session.id }, sessionDirectory(session));
            if (disposed || isStaleServerKey(requestServerKey)) return;
            state.needsRefresh = false;
            fireSettings();
            getToast().Success("Antigravity session refreshed", "OpenCode keeps your chat history. Your next message starts a new Antigravity session.");
        } catch (err) {
            if (!disposed && !isStaleServerKey(requestServerKey)) getToast().Error("Antigravity: Refresh session", helpers.formatRpcError(err));
        }
    }

    /**
     * @param {string} path
     * @param {any} body
     * @param {string} fallback
     * @param {any} opts
     * @returns {Promise<any>}
     */
    async function requestPlugin(path, body, fallback, opts) {
        const res = await Server.RequestAsync(body === undefined ? "GET" : "POST", path, body, opts);
        if (!res || !res.ok) {
            let msg = "";
            if (helpers.isRecord(res)) {
                if (helpers.isRecord(res.json) && typeof res.json.message === "string") msg = res.json.message;
                if (msg === "" && typeof res.text === "string") msg = helpers.normalizeSingleLine(res.text);
                if (msg === "" && typeof res.error === "string") msg = res.error;
            }
            const err = /** @type {any} */ ({ type: "rpc.plugin", message: msg || fallback });
            if (helpers.isRecord(res) && typeof res.status === "number") err.status = res.status;
            throw err;
        }
        return helpers.isRecord(res.json) ? res.json : undefined;
    }

    function updateFlowAdapter() {
        const dir = sessionDirectory(routedSession());
        /** @param {number} timeout @returns {any} */
        const reqOpts = (timeout) => (dir ? { directory: dir, timeout } : { timeout });
        return {
            isAborted: () => disposed,
            getStatus: () => state.updateStatus,
            /** @param {any} s */
            setStatus: (s) => { if (state.updateStatus === s) return; state.updateStatus = s; fireUpdate(); refreshTitlebarItem(); },
            /** @param {any} a */
            setUpdateAvailable: (a) => { const nextBool = a === true; if (state.updateAvailable === nextBool) return; state.updateAvailable = nextBool; fireUpdate(); refreshTitlebarItem(); },
            listPlugins: () => requestPlugin("/api/plugin", undefined, "Could not load the plugin list.", reqOpts(PLUGIN_REQUEST_TIMEOUT_SECONDS)),
            /** @param {any} target @returns {Promise<any>} */
            checkPlugin: (target) => requestPlugin("/api/plugin/check", { target }, "Could not check for plugin updates.", reqOpts(PLUGIN_REQUEST_TIMEOUT_SECONDS)),
            /** @param {any} target @returns {Promise<any>} */
            updatePlugin: (target) => requestPlugin("/api/plugin/update", { targets: [target] }, "Update failed. Check your plugin list and try again.", reqOpts(PLUGIN_UPDATE_TIMEOUT_SECONDS)),
            recordLastCheckedAt: () => updateUpdatePrefs(undefined, System.Now()),
            /** @param {any} m */
            showInfo: (m) => getToast().Info("Antigravity Updates", m),
            /**
             * @param {any} version
             * @param {any} install
             */
            showAutoUpdateAvailable: (version, install) => {
                notifyUpdateAvailable(version);
                return getToast().Show({
                    title: "Antigravity Update Available", description: helpers.formatUpdateAvailableMessage(version), variant: "default", duration: 10,
                    actions: [{ label: "Install update", variant: "primary", run: () => { if (install) void installPluginUpdate(install.target); } }],
                });
            },
            /** @param {any} version @returns {Promise<boolean>} */
            confirmInstall: (version) =>
                getDialog().ConfirmAsync({
                    title: "Antigravity Update Available",
                    body: helpers.formatUpdateAvailableMessage(version) + " OpenCode downloads the update and reloads the plugin.",
                    confirmLabel: "Install update", cancelLabel: "Later",
                }),
            showUpdating: () => {
                const t = getToast().Show({ title: "Updating Antigravity plugin", description: "Downloading and installing update...", variant: "loading", persistent: true });
                return () => t.Dismiss();
            },
            showUpdated: () => getToast().Success("Antigravity Updated", "Antigravity plugin updated. Restart OpenCode Rune to load UI changes."),
            /** @param {any} m */
            showError: (m) => getToast().Error("Antigravity Updates", m),
            /** @param {any} install @returns {string} */
            describeUnavailableInstall: (install) =>
                install.kind === "local" ? helpers.formatLocalInstallMessage(install.path)
                    : install.kind === "other" ? "Antigravity plugin is installed from " + (install.sourceType || "another source") + ". Manage updates from that source."
                    : "Antigravity plugin was not found in the plugin list.",
        };
    }

    /** @param {any} target @returns {Promise<void>} */
    async function installPluginUpdate(target) {
        if (disposed || !target || state.updateStatus === "updating") return;
        const a = updateFlowAdapter();
        a.setStatus("updating");
        const stop = a.showUpdating();
        try {
            await a.updatePlugin(target);
            if (!disposed) { a.setUpdateAvailable(false); a.showUpdated(); }
        } catch (err) {
            if (!disposed) a.showError(helpers.formatRpcError(err));
        } finally {
            stop();
            a.setStatus("idle");
        }
    }

    /** @param {any} manual @returns {Promise<void>} */
    async function runCheckForUpdates(manual) {
        autoUpdatePending = false;
        if (!disposed) await helpers.runAgyUpdateFlow(updateFlowAdapter(), { manual });
    }

    const shouldRunScheduledAutoUpdateCheck = () => {
        const prefs = updatePrefs.Get();
        return helpers.shouldRunAutoUpdateCheck(
            state.snapshot
                ? { autoCheck: state.snapshot.effective.updates.autoCheck !== false, lastCheckedAt: prefs ? prefs.lastCheckedAt : 0 }
                : prefs,
            System.Now(),
            helpers.UPDATE_CHECK_INTERVAL_MS,
        );
    };

    async function toggleAutoUpdateCheck() {
        const prefs = updatePrefs.Get();
        const current = state.snapshot ? state.snapshot.effective.updates.autoCheck !== false : !(prefs && prefs.autoCheck === false);
        const next = !current;
        const msg = next ? "Automatic update checks are on." : "Automatic update checks are off.";
        if (state.snapshot) { await mutateSettings({ updates: { autoCheck: next } }, msg); return; }
        updateUpdatePrefs(next, undefined);
        getToast().Info("Antigravity", msg);
        fireSettings();
    }

    /**
     * @param {string} section
     * @param {any} effective
     * @returns {any}
     */
    function renderControlRows(section, effective) {
        return /** @type {any[]} */ (helpers.AGY_SETTINGS_CONTROL_ROWS).filter((spec) => spec.section === section).map((spec) => {
            const description = helpers.describeAgyControlValue(spec, effective);
            const control = spec.kind === "select"
                ? ui.select({ key: spec.id + "-select", label: spec.title, options: spec.options.map((/** @type {any} */ o) => ({ value: o.value, label: o.label })), value: spec.readSelect(effective), disabled: state.saving, onChange: (e) => { void mutateSettings(spec.patchSelect(e.value)); } })
                : ui.switch({
                    key: spec.id + "-switch", label: spec.title, checked: spec.read(effective), disabled: state.saving,
                    onChange: (e) => { const next = e.checked === true; void mutateSettings(spec.patch(next), spec.toastMessage ? spec.toastMessage(next) : undefined); },
                });
            return ui.settingsRow({ id: spec.id, title: spec.title, description }, control);
        });
    }

    /**
     * @param {string} key
     * @param {string} title
     * @param {any} rows
     * @param {any} [footer]
     * @returns {any}
     */
    function renderSection(key, title, rows, footer) {
        if (footer === undefined) return ui.settingsList({ key, title }, rows);
        return ui.col({ key, w: "full", gap: 8 }, [ui.settingsList({ title }, rows), ui.text(footer, { size: 12, color: "text-weak", wrap: true, px: 2 })]);
    }

    /** @param {any} opts @returns {any} */
    function renderMcpSection(opts) {
        const snap = state.snapshot;
        const lists = opts.lists(snap.effective);
        const serverRows = helpers.buildMcpServerRows(snap.availableMcpServers, lists.allow, lists.deny, opts.scope);
        const rows = opts.leadingRows(serverRows);
        if (serverRows.length === 0) {
            if (opts.emptyRow) rows.push(opts.emptyRow());
        } else {
            const scopeLabel = opts.scope === "codeMode" ? "Code Mode" : "MCP forwarding";
            rows.push(
                ...ui.each(
                    serverRows,
                    (row) => "agy-mcp-" + opts.scope + "-" + row.name,
                    (row) => [row.name, String(row.enabled), row.description, String(row.available), String(row.eligible), String(state.saving)].join("|"),
                    (row) => {
                        const rowKey = "agy-mcp-" + opts.scope + "-" + row.name;
                        return ui.settingsRow(
                            { id: rowKey, key: rowKey, title: row.name, description: row.description },
                            !row.available
                                ? ui.button({ key: rowKey + "-remove", text: "Remove", icon: "trash", variant: "ghost", size: "small", disabled: state.saving, onPress: () => { void mutateSettings(opts.patch(helpers.removeMcpServerFromLists(lists.allow, lists.deny, row.name))); } })
                                : ui.switch({
                                    key: rowKey + "-switch",
                                    label: row.name + " (" + scopeLabel + ")",
                                    checked: row.enabled === true,
                                    disabled: state.saving || !row.eligible,
                                    onChange: (e) => {
                                        const next = e.checked === true;
                                        void mutateSettings(opts.patch(helpers.toggleMcpServerAccess(lists.allow, lists.deny, row.name, next, opts.scope)));
                                    },
                                }),
                        );
                    },
                ),
            );
        }
        return renderSection(opts.key, opts.title, rows, opts.footer);
    }

    /** @param {any} opts @returns {any} */
    function renderBridgeFieldControl(opts) {
        if (opts.readOnly) {
            return ui.field({ key: opts.keyPrefix + "-field", editor: opts.editor, label: opts.label, ...(opts.secure ? { secure: true } : {}), readOnly: true, disabled: true, placeholder: opts.readOnlyPlaceholder });
        }
        const check = opts.validate(opts.editor.Text());
        const invalid = opts.editor.Text().trim() !== "" && !check.ok;
        const controls = [
            ui.field({ key: opts.keyPrefix + "-field", editor: opts.editor, label: opts.label, ...(opts.secure ? { secure: true } : {}), invalid, disabled: state.saving, placeholder: opts.placeholder, onSubmit: opts.onSave }),
            ui.button({ key: opts.keyPrefix + "-save", text: "Save", variant: "contrast", size: "small", disabled: state.saving || !check.ok || opts.saveDisabled === true, onPress: opts.onSave }),
            ...(opts.onClear ? [ui.button({ key: opts.keyPrefix + "-clear", text: "Clear", variant: "neutral", size: "small", disabled: state.saving, onPress: opts.onClear })] : []),
        ];
        const row = ui.row({ key: opts.keyPrefix + "-controls-row", gap: 8, align: "center" }, controls);
        return invalid ? ui.col({ key: opts.keyPrefix + "-controls", w: "full", gap: 4 }, [row, ui.text(check.message, { size: 12, color: "status-danger", wrap: true })]) : row;
    }

    /** @param {any} view @returns {any} */
    function renderSettingsPage(view) {
        const settingsVersion = String(settingsChanged.Version());
        if (state.loading && !state.snapshot) {
            return ui.row({ key: "agy-settings-loading", w: "full", gap: 10, align: "center", py: 24 }, [ui.loader({ size: 16 }), ui.text("Loading Antigravity settings\u2026", { size: 13, color: "text-weak" })]);
        }
        if (!state.snapshot) {
            return ui.col({ key: "agy-settings-error", w: "full", gap: 12, py: 24 }, [
                ui.text(state.settingsError || "Antigravity settings are unavailable.", { size: 13, color: "status-danger", wrap: true }),
                ui.button({ key: "agy-settings-retry", text: "Retry", icon: "refresh", variant: "neutral", size: "small", onPress: () => { void loadSettings(); } }),
            ]);
        }

        const snap = state.snapshot;
        const { effective, overrides, quotaBridgePort: portInfo, quotaBridgeToken: tokenInfo } = snap;

        const noticeSection = view.Memo("agy-settings-notice", settingsVersion, () => {
            const noticeRows = [];
            if (snap.legacyOptionsNotice) noticeRows.push(ui.settingsRow({ id: "agy-notice-legacy", key: "agy-notice-legacy", title: "Legacy opencode.json(c) options", description: snap.legacyOptionsNotice }));
            if (snap.duplicateConnectionsNotice) noticeRows.push(ui.settingsRow({ id: "agy-notice-duplicate-connections", key: "agy-notice-duplicate-connections", title: "Duplicate Antigravity accounts", description: snap.duplicateConnectionsNotice }));
            if (state.settingsError) noticeRows.push(ui.settingsRow({ id: "agy-notice-error", key: "agy-notice-error", title: "Settings error", description: state.settingsError }));
            if (state.needsRefresh) {
                noticeRows.push(ui.settingsRow(
                    { id: "agy-notice-refresh", key: "agy-notice-refresh", title: "Active sessions need refresh", description: "New sessions use the updated settings automatically. Refresh active sessions to apply them now." },
                    routedSession() ? ui.button({ key: "agy-notice-refresh-button", text: "Refresh active session", icon: "refresh", variant: "contrast", size: "small", onPress: () => { void runRefresh(); } }) : undefined,
                ));
            }
            return noticeRows.length > 0 ? renderSection("agy-notice", "Notice", noticeRows) : null;
        });
        const desktopSection = view.Memo("agy-settings-desktop-tui-section", settingsVersion, () =>
            renderSection("agy-section-desktop-tui", "Desktop & TUI", renderControlRows("desktop-tui", effective), "UI changes apply immediately."),
        );
        const updatesSection = view.Memo("agy-settings-updates-section", [settingsVersion, String(updateChanged.Version())].join("|"), () =>
            renderSection("agy-section-updates", "Updates", [
                ...renderControlRows("updates", effective),
                ui.settingsRow(
                    { id: "agy-updates-check-now", title: "Check for updates", description: state.updateAvailable ? "An Antigravity plugin update is ready to install." : "Check npm for a newer Antigravity plugin version." },
                    ui.button({ key: "agy-updates-check-now-button", text: state.updateAvailable ? "Install update" : "Check for updates", icon: "download", variant: state.updateAvailable ? "contrast" : "neutral", size: "small", loading: state.updateStatus !== "idle", disabled: state.saving && state.updateStatus === "idle", onPress: () => { void runCheckForUpdates(true); } }),
                ),
            ]),
        );
        const bridgesSection = view.Memo("agy-settings-bridges-section", settingsVersion, () =>
            renderSection("agy-section-bridges", "Integrations & Sign-in", renderControlRows("bridges", effective), "Changes apply to new sessions. Refresh active sessions to apply them now."),
        );
        const codeModeSection = view.Memo("agy-settings-code-mode-section", settingsVersion, () =>
            renderMcpSection({
                key: "agy-section-code-mode", title: "Code Mode", footer: CODE_MODE_FOOTER, scope: "codeMode",
                /** @param {any} e @returns {any} */
                lists: (e) => ({ allow: e.codeMode.mcpAllow, deny: e.codeMode.mcpDeny }),
                /** @param {any} u @returns {any} */
                patch: (u) => ({ codeMode: { mcpAllow: u.allow, mcpDeny: u.deny } }),
                /** @returns {any} */
                leadingRows: () => {
                    const rows = [...renderControlRows("code-mode", effective)];
                    if (effective.codeMode.mcpAllow.length > 0) {
                        rows.push(ui.settingsRow({ id: "agy-codemode-allowlist", key: "agy-codemode-allowlist", title: "Custom server list active", description: "Only selected servers are turned on. New servers start off until you turn them on." }, ui.button({ key: "agy-codemode-allow-all", text: "Allow all servers", variant: "neutral", size: "small", disabled: state.saving, onPress: () => { void mutateSettings({ codeMode: { mcpAllow: [] } }, "Code Mode now follows all connected MCP servers."); } })));
                    }
                    return rows;
                },
                emptyRow: () => ui.settingsRow({ id: "agy-codemode-mcp-empty", key: "agy-codemode-mcp-empty", title: "No MCP servers found", description: "Add MCP servers in opencode.json(c) to manage them here." }),
            }),
        );
        const forwardSection = view.Memo("agy-settings-forward-section", settingsVersion, () =>
            renderMcpSection({
                key: "agy-section-forward", title: "MCP Forwarding", footer: FORWARD_FOOTER, scope: "mcpForward",
                /** @param {any} e @returns {any} */
                lists: (e) => ({ allow: e.mcpForward.allow, deny: e.mcpForward.deny }),
                /** @param {any} u @returns {any} */
                patch: (u) => ({ mcpForward: { allow: u.allow, deny: u.deny } }),
                leadingRows: () => renderControlRows("mcp-forward", effective),
                emptyRow: () => ui.settingsRow({ id: "agy-mcp-forward-empty", key: "agy-mcp-forward-empty", title: "No MCP servers found", description: "Add MCP servers in opencode.json(c) to manage forwarding here." }),
            }),
        );
        const quotaBridgeSection = view.Memo("agy-settings-quota-bridge-section", [settingsVersion, String(portEditor.Version()), String(tokenEditor.Version())].join("|"), () => {
            const canClearPort = (overrides.quotaBridge && overrides.quotaBridge.port !== undefined) || (portInfo.source === "storage" && portInfo.port > 0);
            const canClearToken = (overrides.quotaBridge && overrides.quotaBridge.hasTokenOverride === true) || tokenInfo.source === "storage";
            return renderSection("agy-section-quota-bridge", "Quota Bridge", [
                ...renderControlRows("quota-bridge", effective),
                ui.settingsRow({ id: "agy-quota-bridge-port", title: "Quota bridge port", description: helpers.describeQuotaBridgePort(portInfo) }, renderBridgeFieldControl({
                    keyPrefix: "agy-quota-bridge-port", editor: portEditor, label: "Quota bridge port", readOnly: portInfo.readOnly,
                    readOnlyPlaceholder: portInfo.port > 0 ? String(portInfo.port) : "Set by OPENCODE_AGY_QUOTA_BRIDGE_PORT",
                    placeholder: portInfo.port > 0 ? String(portInfo.port) + " (saved)" : "Automatic",
                    saveDisabled: !canClearPort && portEditor.Text().trim() === "",
                    validate: helpers.validateQuotaBridgePortInput, onSave: () => { void saveQuotaBridgeField("port"); },
                })),
                ui.settingsRow({ id: "agy-quota-bridge-token", title: "Quota bridge token", description: helpers.describeQuotaBridgeToken(tokenInfo) }, renderBridgeFieldControl({
                    keyPrefix: "agy-quota-bridge-token", editor: tokenEditor, label: "Quota bridge token", secure: true, readOnly: tokenInfo.readOnly,
                    readOnlyPlaceholder: tokenInfo.masked ? tokenInfo.masked : "Set by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
                    placeholder: canClearToken ? "Enter new token (32+ chars)" : "Temporary session token", validate: helpers.validateQuotaBridgeToken,
                    onSave: () => { void saveQuotaBridgeField("token"); }, onClear: canClearToken ? () => { void clearQuotaBridgeToken(); } : undefined,
                })),
            ], "Quota bridge changes apply immediately.");
        });
        return ui.col({ key: "agy-settings-sections", w: "full", gap: 22, pb: 24 }, [noticeSection, desktopSection, updatesSection, bridgesSection, codeModeSection, forwardSection, quotaBridgeSection].filter((section) => section !== null && section !== undefined));
    }

    ctx.AddSettingsPage({
        id: "antigravity", title: "Antigravity", description: "Antigravity display, integrations, MCP access, and quota bridge", icon: "antigravity",
        render: renderSettingsPage,
        renderActions: (view) =>
            view.Memo("agy-settings-actions", String(settingsChanged.Version()), () => {
                const overrideCount = state.snapshot ? helpers.countSettingsOverrides(state.snapshot.overrides) : 0;
                return ui.row({ key: "agy-settings-actions-row", gap: 8, align: "center" }, [
                    ui.button({ key: "agy-settings-reset-button", text: "Reset", icon: "reset", variant: "ghost", size: "small", disabled: state.saving || overrideCount === 0, onPress: () => { void resetAllSettings(); } }),
                    ui.button({ key: "agy-settings-refresh", text: "Refresh", icon: "refresh", variant: "neutral", size: "small", disabled: state.saving, onPress: () => { void loadSettings(); } }),
                ]);
            }),
    });

    /** @param {any} t @returns {string} */
    const pillDetailColor = (t) => (t === "danger" ? "status-danger" : t === "warning" ? "status-warning" : t === "success" ? "status-success" : "text-weak");
    /** @param {number} ms @returns {any} */
    const utcOffset = (ms) => (typeof System.UtcOffset === "function" ? System.UtcOffset(ms) : -new Date(ms).getTimezoneOffset() * 60);

    /** @param {boolean} isDark @returns {string} */
    const localeThemeKey = (isDark) => {
        try {
            const I18n = getI18n();
            const Theme = getTheme();
            const localeId = I18n && typeof I18n.Locale === "function" ? I18n.Locale()?.id || "" : "";
            const themeId = Theme && typeof Theme.Current === "function" ? Theme.Current()?.id || "" : "";
            return `${localeId}|${themeId}:${isDark === true}`;
        } catch { return ""; }
    };

    /** @param {string} sessionId @returns {any} */
    function resolvePillContext(sessionId) {
        if (isOriginServerInactive()) return undefined;
        const mode = getQuotaPillMode();
        if (mode === "off") return undefined;
        const s = Sessions.Get(sessionId);
        if (!s) return undefined;
        const isAgy = s.providerId === PROVIDER_ID;
        if (mode === "auto" && !isAgy) return undefined;
        const serverKey = currentServerKey();
        const serverMatches = state.quotaServerKey === "" || serverKey === "" || state.quotaServerKey === serverKey;
        const quotaMatches = serverMatches && (mode === "always" || state.quotaSessionId === s.id);
        return { mode, session: s, isAgy, serverKey, serverMatches, quotaMatches };
    }

    /** @param {string} sessionId @returns {any} */
    function buildPillCapsuleForSession(sessionId) {
        const pillContext = resolvePillContext(sessionId);
        if (!pillContext) return undefined;
        const { mode, session: s, quotaMatches } = pillContext;
        return helpers.buildComposerPillCapsule({
            providerID: s.providerId, modelID: s.modelId, quotaPillMode: mode, entries: quotaMatches ? state.quotaEntries : [],
            loading: state.quotaLoading && quotaMatches, hasError: state.alert !== "", idleIcon: "antigravity",
            block: state.block, alert: state.alert, nowMs: System.Now(),
        });
    }

    /** @param {string} sessionId @returns {any} */
    function buildPillViewForSession(sessionId) {
        const pillContext = resolvePillContext(sessionId);
        if (!pillContext) return undefined;
        const { mode, session: s, quotaMatches } = pillContext;
        const I18n = getI18n();
        return helpers.buildComposerPillView({
            providerID: s.providerId, modelID: s.modelId, quotaPillMode: mode, entries: quotaMatches ? state.quotaEntries : [],
            loading: state.quotaLoading && quotaMatches, hasError: state.alert !== "", idleIcon: "antigravity",
            block: state.block, alert: state.alert, updateAvailable: state.updateAvailable, nowMs: System.Now(), utcOffset,
            quotaUpdatedAt: quotaMatches ? state.quotaUpdatedAt : 0,
            quotaRefreshed: state.quotaRefreshed && quotaMatches,
            ...(I18n && typeof I18n.Date === "function"
                ? {
                    /**
                     * @param {number} ms
                     * @param {any} style
                     * @returns {any}
                     */
                    formatDate: (ms, style) => { try { const value = I18n.Date(ms, style); return typeof value === "string" && value.trim() !== "" ? value : undefined; } catch { return undefined; } },
                }
                : {}),
            ...(I18n && typeof I18n.Number === "function"
                ? {
                    /**
                     * @param {number} pct
                     * @returns {any}
                     */
                    formatPercent: (pct) => { try { const value = I18n.Number(pct / 100, { style: "percent", maxFraction: 0 }); return typeof value === "string" && value.trim() !== "" ? value : undefined; } catch { return undefined; } },
                }
                : {}),
            actions: { showStatus: () => { void runStatus(false); }, showVerboseStatus: () => { void runStatus(true); }, showQuota: () => { void refreshQuota(true, 0, true); }, refreshSession: () => { void runRefresh(); }, checkForUpdates: () => { void runCheckForUpdates(true); } },
        });
    }

    ctx.AddComposerPill({
        id: "quota",
        show: (props) => {
            if (!isQuotaPillEnabled()) return null;
            quotaChanged.Version();
            return buildPillCapsuleForSession(props.sessionId) ?? null;
        },
        renderMenu: (view, props) => {
            const mode = getQuotaPillMode();
            const session = Sessions.Get(props.sessionId);
            const version = [quotaChanged.Version(), updateChanged.Version(), props.sessionId, session ? session.providerId || "" : "", session ? session.modelId || "" : "", mode, currentServerKey(), localeThemeKey(view.dark)].join("|");
            return view.Memo("agy-quota-pill-menu-" + props.sessionId, version, () => {
                const pillView = buildPillViewForSession(props.sessionId);
                if (!pillView) return null;
                const infoRows = /** @type {any[]} */ (pillView.rows).filter((r) => r.kind !== "action");
                const actionRows = /** @type {any[]} */ (pillView.rows).filter((r) => r.kind === "action");
                /**
                 * @param {any} row
                 * @param {any} size
                 * @returns {any}
                 */
                const lead = (row, size) => [
                    ...(typeof row.icon === "string" && row.icon !== "" ? [ui.icon(row.icon, { size: 13, ...(row.tone !== undefined ? { tone: row.tone } : {}) })] : []),
                    ui.text(row.label, { size, truncate: true, grow: 1 }),
                ];
                return ui.col({ key: "agy-pill-menu", w: "full", gap: 1, pad: 6 }, [
                    ...infoRows.map((row) =>
                        typeof row.percent === "number"
                            ? ui.row(
                                {
                                    key: "agy-pill-row-" + row.id, w: "full", align: "center", gap: 10, px: 8, py: 5,
                                    ...(typeof row.tooltip === "string" && row.tooltip !== "" ? { help: row.tooltip } : {}),
                                },
                                [
                                    ui.progressCircle({
                                        percentage: row.percent, size: 16, track: "border-weak",
                                        progress: row.color || pillDetailColor(row.tone),
                                    }),
                                    ui.col({ key: "agy-pill-row-text-" + row.id, grow: 1, gap: 1 }, [
                                        ui.row({ key: "agy-pill-row-top-" + row.id, w: "full", align: "center", justify: "between", gap: 8 }, [
                                            ui.text(row.label, { size: 12, color: "text-strong", truncate: true, grow: 1 }),
                                            ui.text(typeof row.percentText === "string" && row.percentText !== "" ? row.percentText : row.percent + "%", {
                                                size: 12, tabular: true,
                                                color: row.paceLevel && row.paceLevel !== "ok" ? (row.color || pillDetailColor(row.tone)) : "text-strong",
                                            }),
                                        ]),
                                        ...(typeof row.remaining === "string" && row.remaining !== ""
                                            ? [
                                                ui.row({ key: "agy-pill-row-sub-" + row.id, w: "full", align: "center", justify: "between", gap: 8 }, [
                                                    ui.text(row.remaining, { size: 10, color: "text-weak", tabular: true }),
                                                    ...(typeof row.resetBrief === "string" && row.resetBrief !== ""
                                                        ? [ui.text(row.resetBrief, { size: 10, color: "text-weak", tabular: true })]
                                                        : []),
                                                ]),
                                            ]
                                            : []),
                                        ...(typeof row.paceText === "string" && row.paceText !== ""
                                            ? [
                                                ui.text(row.paceText, {
                                                    size: 10, truncate: true,
                                                    color: row.paceLevel === "ok" ? "text-weaker" : (row.color || pillDetailColor(row.tone)),
                                                }),
                                            ]
                                            : []),
                                    ]),
                                ],
                            )
                            : ui.row({ key: "agy-pill-row-" + row.id, w: "full", align: "center", justify: "between", gap: 8, px: 8, py: 4, ...(typeof row.tooltip === "string" && row.tooltip !== "" ? { help: row.tooltip } : {}) }, [
                                ...lead(row, 11),
                                ...(row.detail !== undefined ? [row.id === "alert" && row.detail !== "" ? ui.badge({ text: row.detail }) : ui.text(row.detail, { size: 11, tabular: true, color: row.color || pillDetailColor(row.tone) })] : []),
                            ]),
                    ),
                    ...(infoRows.length > 0 && actionRows.length > 0 ? [ui.divider({ key: "agy-pill-divider", mx: 6, my: 4 })] : []),
                    ...actionRows.map((row) =>
                        ui.row({ key: "agy-pill-action-" + row.id, w: "full", align: "center", justify: "between", gap: 8, px: 8, py: 5, radius: 6, cursor: "pointer", hover: "surface-hover", onPress: () => { if (!row.keepOpen) Popover.Close(); row.run(); } },
                            [...lead(row, 12), ...(row.detail !== undefined ? [ui.text(row.detail, { size: 11, tabular: true, color: row.color || pillDetailColor(row.tone) })] : [])]),
                    ),
                ]);
            });
        },
    });

    if (typeof ctx.AddTitlebarItem === "function") {
        titlebarContribution = ctx.AddTitlebarItem({
            id: "update",
            alwaysInTitlebar: true,
            show: () => {
                if (state.updateStatus === "updating") return { label: "Updating Antigravity...", title: "Updating opencode-agy-client", busy: true };
                if (state.updateAvailable === true) return { label: "Update Antigravity", title: "Install available opencode-agy-client update", busy: false };
                return undefined;
            },
            run: () => { void runCheckForUpdates(true); },
        });
    }

    const COMMAND_RUNNERS = /** @type {Record<string, any>} */ ({
        status: () => runStatus(false), "status.verbose": () => runStatus(true), quota: () => runQuota(),
        refresh: () => runRefresh(), "update.check": () => runCheckForUpdates(true), "update.auto": () => toggleAutoUpdateCheck(),
    });
    for (const d of helpers.AGY_COMMAND_DESCRIPTORS) {
        ctx.AddCommand({ id: d.id, title: d.title, description: d.description, keywords: d.keywords, group: d.group, section: d.section, enabled: isCommandsEnabled, hidden: () => !isCommandsEnabled(), ...(d.id === "refresh" ? { requiresSession: true } : {}), run: COMMAND_RUNNERS[d.id] });
    }

    /** @param {any} opts @returns {any} */
    function renderTextDialog(opts) {
        const bodyProps = /** @type {any} */ ({ key: opts.keyPrefix + "-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, py: 4, ...(opts.bodyGap !== undefined ? { gap: opts.bodyGap } : {}) });
        return ui.col({ key: opts.keyPrefix + "-dialog", w: "full", h: "full", gap: 12 }, [
            ui.dialogHeader({ title: opts.heading, description: opts.description }),
            ui.col(bodyProps, [opts.body]),
            ui.row({ key: opts.keyPrefix + "-dialog-actions", w: "full", gap: 8, justify: "end", px: 16, pt: 4, pb: 16 }, [
                ui.button({
                    key: opts.keyPrefix + "-dialog-copy", text: "Copy", icon: "copy", variant: "neutral", size: "small",
                    onPress: () => { try { System.CopyText(opts.copyText); getToast().Info(opts.copyTitle); } catch (err) { getToast().Error(opts.copyTitle, helpers.formatRpcError(err)); } },
                }),
                ui.button({ key: opts.keyPrefix + "-dialog-close", text: "Close", variant: "contrast", size: "small", onPress: () => getDialog().Close() }),
            ]),
        ]);
    }

    /**
     * @param {any} _view
     * @param {any} props
     * @returns {any}
     */
    const renderStatusDialog = (_view, props) => {
        const data = helpers.isRecord(props.data) ? props.data : {};
        const markdown = typeof data.markdown === "string" ? data.markdown : "";
        return renderTextDialog({
            keyPrefix: "agy-status", heading: typeof data.title === "string" && data.title !== "" ? data.title : "Antigravity Status",
            description: "Antigravity connection and session status", body: ui.markdown({ source: markdown, size: 13, lineHeight: 20, selectable: true }),
            bodyGap: 8, copyText: markdown, copyTitle: "Copied Antigravity status",
        });
    };
    ctx.AddDialog({ id: "status", title: "Antigravity Status", size: "large", layer: "standard", render: renderStatusDialog });
    ctx.AddDialog({ id: "status.verbose", title: "Antigravity Status (Verbose)", size: "x-large", layer: "standard", render: renderStatusDialog });
    ctx.AddDialog({
        id: "quota", title: "Antigravity Quota", size: "large", layer: "standard",
        render: (_view, props) => {
            const data = /** @type {any} */ (helpers.isRecord(props.data) ? props.data : {});
            const text = typeof data.text === "string" ? data.text : "";
            return renderTextDialog({ keyPrefix: "agy-quota", heading: "Antigravity Quota", description: "Remaining Antigravity model quota", body: ui.code({ content: text, language: "text", wrap: true }), copyText: text, copyTitle: "Copied Antigravity quota" });
        },
    });

    const rpcEventHandlers = new Map();
    const stopRpcEvents = helpers.subscribeAgyRpcEvents(
        {
            /**
             * @param {any} type
             * @param {any} handler
             * @returns {any}
             */
            on: (type, handler) => {
                rpcEventHandlers.set(type, handler);
                return () => { rpcEventHandlers.delete(type); };
            },
        },
        {
            /** @param {any} event */
            onSettingsChanged: (event) => { if (!disposed) { state.settingsError = ""; commitSnapshot(event); fireSettings(); } },
            /** @param {any} p */
            onQuotaUpdated: (p) => {
                if (disposed) return;
                quotaSeq.invalidate();
                quotaRefreshFlight = null;
                const routed = routedSession();
                const sid = state.quotaSessionId || (routed && routed.providerId === PROVIDER_ID ? routed.id : "");
                applyQuota(sid, p.entries, p.updatedAt);
            },
            /** @param {any} nextBlock */
            onStateChanged: (nextBlock) => {
                if (disposed) return;
                quotaSeq.invalidate();
                quotaRefreshFlight = null;
                const notice = applyBlock(nextBlock)?.notice;
                if (!notice) return;
                if (notice.transition === "blocked") {
                    if (nextBlock.kind === "tos_disabled") getToast().Error(notice.title, notice.message);
                    else getToast().Info(notice.title, notice.message);
                } else {
                    getToast().Success(notice.title, notice.message);
                    void refreshQuota(true);
                }
            },
            /** @param {any} payload */
            onSessionReset: (payload) => {
                if (disposed) return;
                const resetId = typeof payload.sessionID === "string" ? payload.sessionID : "";
                const session = routedSession();
                const targetsRouted = resetId === "" || resetId === (session ? session.id : "");
                if (!targetsRouted && !(resetId !== "" && resetId === state.quotaSessionId)) return;
                const cleared = applyBlockEventCore({ kind: "session_reset" });
                state.quotaEntries = [];
                state.quotaUpdatedAt = 0;
                state.quotaLoading = false;
                quotaStateVersion += 1;
                persistQuotaMemory();
                fireQuota();
                publishModelBadges();
                getToast().Info("Antigravity", "Antigravity session reset.");
                if (session && targetsRouted && !cleared.wasBlocked) void refreshQuota(true);
            },
        },
    );
    const stopRpcEventConn = Server.OnEvent("rpc.agy-client.").Connect((e) => {
        if (isOriginServerInactive()) return;
        const eventServerId = e && typeof e.serverId === "string" ? e.serverId : "";
        const active = currentServerKey();
        if (eventServerId !== "" && active !== "" && eventServerId !== active) return;
        const handler = e && typeof e.type === "string" ? rpcEventHandlers.get(e.type) : undefined;
        if (handler) handler(e);
    });

    const stopServerConnected = Server.Connected.Connect((connected) => {
        const was = state.connected;
        state.connected = connected === true;
        if (!state.connected && !disposed) {
            quotaSeq.next();
            quotaRefreshFlight = null;
        }
        fireSettings();
        if (!was && state.connected && !disposed) {
            quotaRefreshFlight = null;
            void loadSettings();
            if (!helpers.isBlockActive(state.block, System.Now())) void refreshQuota(false);
        }
        if (state.connected && autoUpdatePending && !disposed && isServerLive()) {
            autoUpdatePending = false;
            if (shouldRunScheduledAutoUpdateCheck()) void runCheckForUpdates(false);
        }
    });

    /** @param {string} serverKey @param {string} sessionId @returns {boolean} */
    const quotaFlightMatches = (serverKey, sessionId) => {
        if (!quotaRefreshFlight) return false;
        if (quotaRefreshFlight.key !== (serverKey || "")) return false;
        const flightSessionId = typeof quotaRefreshFlight.sessionId === "string" ? quotaRefreshFlight.sessionId : state.quotaSessionId;
        return flightSessionId === (sessionId || "");
    };
    const stopRoutedChanged = Sessions.RoutedChanged.Connect(() => {
        if (disposed) return;
        const prevKey = lastRoutedKey;
        const prevProvider = prevKey.split("|")[1] || "";
        const s = routedSession();
        const nextKey = s ? [s.id, s.providerId || "", s.modelId || ""].join("|") : "";
        const routeChanged = nextKey !== prevKey;
        lastRoutedKey = nextKey;
        const nextServerKey = currentServerKey();
        if (nextServerKey !== activeServerKey) {
            handleServerSwitch(nextServerKey);
            return;
        }
        const sessionId = s ? s.id : "";
        const flightMatches = quotaFlightMatches(nextServerKey, sessionId);
        const quotaFresh = state.quotaUpdatedAt > 0 && (System.Now() - state.quotaUpdatedAt) < 60_000;
        const enteredProviderWithoutFreshQuota = Boolean(
            s && s.providerId === PROVIDER_ID && prevProvider !== PROVIDER_ID && (!quotaFresh || state.quotaEntries.length === 0),
        );
        if (!routeChanged) {
            if (flightMatches) {
                if (state.needsRefresh) fireSettings();
                return;
            }
            if (!quotaFresh || enteredProviderWithoutFreshQuota) {
                if (!quotaRefreshFlight) quotaSeq.invalidate();
                if (state.needsRefresh) fireSettings();
                void refreshQuota(false);
            } else if (state.needsRefresh) {
                fireSettings();
            }
            return;
        }
        if (!quotaFresh || enteredProviderWithoutFreshQuota) {
            if (flightMatches) {
                fireQuota();
                if (state.needsRefresh) fireSettings();
                return;
            }
            if (!quotaRefreshFlight) quotaSeq.invalidate();
            fireQuota();
            if (state.needsRefresh) fireSettings();
            void refreshQuota(false);
        } else {
            fireQuota();
            if (state.needsRefresh) fireSettings();
        }
    });
    const stopSessionChanged = Sessions.Changed && typeof Sessions.Changed.Connect === "function" ? Sessions.Changed.Connect((updated) => {
        if (disposed || !updated) return;
        const routed = routedSession();
        if (!routed || updated.id !== routed.id) return;
        const nextKey = [updated.id, updated.providerId || "", updated.modelId || ""].join("|");
        if (nextKey === lastRoutedKey) return;
        const prevProvider = lastRoutedKey.split("|")[1] || "";
        lastRoutedKey = nextKey;
        fireQuota();
        if (updated.providerId === PROVIDER_ID && prevProvider !== PROVIDER_ID) {
            const requestServerKey = currentServerKey();
            if (quotaFlightMatches(requestServerKey, updated.id)) return;
            if (!quotaRefreshFlight) quotaSeq.invalidate();
            void refreshQuota(false);
        }
    }) : null;
    /** @param {string} nextKey */
    function handleServerSwitch(nextKey) {
        activeServerKey = nextKey;
        quotaSeq.invalidate();
        quotaRefreshFlight = null;
        modelsChangedGeneration += 1;
        manualRefreshSeq += 1;
        cancelRetry("settings");
        cancelRetry("quota");
        clearQuotaRefreshed();
        state.quotaServerKey = nextKey;
        state.quotaSessionId = "";
        state.quotaEntries = [];
        state.quotaUpdatedAt = 0;
        state.quotaLoading = false;
        state.block = { kind: "none" };
        state.alert = "";
        state.snapshot = undefined;
        lastSnapshotSignature = "";
        state.settingsError = "";
        state.needsRefresh = false;
        state.saving = false;
        lastLoadedPort = -1;
        quotaStateVersion += 1;
        persistQuotaMemory();
        fireSettings();
        fireQuota();
        publishModelBadges();
        if (!isOriginServerInactive()) void loadSettings();
    }

    const stopServersChanged = Servers && Servers.Changed && typeof Servers.Changed.Connect === "function" ? Servers.Changed.Connect(() => {
        if (disposed) return;
        const nextKey = currentServerKey();
        if (nextKey === activeServerKey) return;
        handleServerSwitch(nextKey);
    }) : null;
    const stopModelsChanged = Models && Models.Changed && typeof Models.Changed.Connect === "function" ? Models.Changed.Connect(() => {
        if (!disposed) {
            modelsChangedGeneration += 1;
            publishModelBadges();
        }
    }) : null;
    const stopVisibilityChanged = App && App.VisibilityChanged && typeof App.VisibilityChanged.Connect === "function" ? App.VisibilityChanged.Connect((visible) => {
        if (disposed) return;
        const wasVisible = windowVisible;
        windowVisible = visible !== false;
        if (windowVisible && !wasVisible && (!state.quotaUpdatedAt || (System.Now() - state.quotaUpdatedAt) >= 60_000)) void refreshQuota(false);
    }) : null;
    const stopPickerChanged = Composer && Composer.PickerChanged && typeof Composer.PickerChanged.Connect === "function" ? Composer.PickerChanged.Connect((kind) => {
        if (disposed || kind !== "model") return;
        modelsChangedGeneration += 1;
        publishModelBadges();
        if (!state.quotaUpdatedAt || (System.Now() - state.quotaUpdatedAt) >= 60_000) void refreshQuota(false);
    }) : null;
    publishModelBadges();
    void loadSettings();

    trackTask(task.spawn(async () => {
        while (!disposed) {
            let waitSeconds = QUOTA_REFRESH_SECONDS;
            const now = System.Now();
            if (helpers.isBlockActive(state.block, now) && typeof state.block?.untilMs === "number" && Number.isFinite(state.block.untilMs)) {
                const remainingSeconds = Math.ceil(Math.max(1000, state.block.untilMs - now + 250) / 1000);
                waitSeconds = Math.min(QUOTA_REFRESH_SECONDS, remainingSeconds);
            }
            await task.wait(waitSeconds);
            if (!disposed && windowVisible === true && state.connected === true && !helpers.isBlockActive(state.block, System.Now())) await refreshQuota(false);
        }
    }));

    const cancelAutoUpdateCheck = helpers.scheduleAutoUpdateCheck(
        {
            shouldCheck: shouldRunScheduledAutoUpdateCheck,
            run: () => {
                if (!state.connected || !isServerLive()) {
                    autoUpdatePending = true;
                    return;
                }
                autoUpdatePending = false;
                void runCheckForUpdates(false);
            },
            isDisposed: () => disposed,
        },
        {
            delayMs: helpers.AUTO_UPDATE_DELAY_MS,
            /**
             * @param {any} run
             * @param {number} ms
             * @returns {any}
             */
            schedule: (run, ms) => { const h = task.delay(ms / 1000, run); return () => { if (h && typeof h.cancel === "function") h.cancel(); }; },
        },
    );

    ctx.Disposing.Connect(() => {
        disposed = true;
        quotaSeq.invalidate();
        quotaRefreshFlight = null;
        cancelRetry("settings");
        cancelRetry("quota");
        clearQuotaRefreshed();
        cancelAutoUpdateCheck();
        autoUpdatePending = false;
        stopRpcEvents();
        if (stopRpcEventConn && typeof stopRpcEventConn.Disconnect === "function") stopRpcEventConn.Disconnect();
        if (stopServerConnected && typeof stopServerConnected.Disconnect === "function") stopServerConnected.Disconnect();
        if (stopRoutedChanged && typeof stopRoutedChanged.Disconnect === "function") stopRoutedChanged.Disconnect();
        if (stopSessionChanged && typeof stopSessionChanged.Disconnect === "function") stopSessionChanged.Disconnect();
        if (stopServersChanged && typeof stopServersChanged.Disconnect === "function") stopServersChanged.Disconnect();
        if (stopModelsChanged && typeof stopModelsChanged.Disconnect === "function") stopModelsChanged.Disconnect();
        if (stopVisibilityChanged && typeof stopVisibilityChanged.Disconnect === "function") stopVisibilityChanged.Disconnect();
        if (stopPickerChanged && typeof stopPickerChanged.Disconnect === "function") stopPickerChanged.Disconnect();
        for (const t of tasks) {
            if (t && typeof t.cancel === "function") { try { t.cancel(); } catch {} }
        }
        tasks.length = 0;
    });
});
