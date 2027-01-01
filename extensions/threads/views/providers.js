const rpc = require("./rpc");
const { isUpdating, updatable } = require("./agent-updates");
const signInTerminal = require("./sign-in-terminal");
const {
  editPresetRow,
  fit,
  fromKernelPreset,
  orderProviders,
  settingsModelPicker,
  sortModels,
  toKernelPreset,
  modelHidden,
  visibleProviders,
  withModelHidden,
} = require("./pickers");
const {
  currentUsageWindow,
  formatResetTime,
  percentUsed,
  readyProvider: ready,
  usageTone,
} = require("./usage-limits");
const {
  anchored,
  privateText,
  agentIcon,
  box,
  meterBar,
  button,
  buttonFace,
  col,
  confirmDialog,
  copyText,
  dialog,
  divider,
  feedback,
  icon,
  iconButton,
  input: textInput,
  label,
  layer,
  menu,
  menuItem,
  motion,
  openUrl,
  providerAccentColors,
  tooltip,
  radius,
  row,
  selectTrigger,
  settingsControlGap,
  settingsControls,
  sectionHeading,
  settingsSwitch,
  selection,
  spaceTile,
  textField,
  emptyState,
  control,
  grip,
} = require("./view");

const defaultModel = "threads.defaultModel";
const fallbackModel = "threads.fallbackModel";
const writerKey = "threads.writer";
const hiddenModelsKey = "threads.hiddenModels";
const modelPresetsKey = "threads.modelPresets";
const modelOrderKey = "threads.modelOrder";
const acpEnabled = "agent-acp.enabled";
const acpAgentsKey = "agent-acp.agents";
const managedExtensions = new Set([
  "agent-claude",
  "agent-codex",
  "agent-antigravity",
  "agent-grok",
  "agent-acp",
]);
const runtimes = {
  codex: {
    extension: "agent-codex",
    defaultName: "Codex",
    program: "codex",
    home: "CODEX_HOME",
    homePlaceholder: "~/.codex",
    login: " login",
  },
  claudeAgent: {
    extension: "agent-claude",
    defaultName: "Claude Code",
    program: "claude",
    home: "CLAUDE_CONFIG_DIR",
    homePlaceholder: "~/.claude",
    login: " auth login",
  },
  antigravity: {
    extension: "agent-antigravity",
    defaultName: "Antigravity",
    program: "agy",
    home: "GEMINI_HOME",
    homePlaceholder: "~/.gemini",
    login: " login",
  },
  grok: {
    extension: "agent-grok",
    defaultName: "Grok Build",
    program: "grok",
    home: "GROK_HOME",
    homePlaceholder: "~/.grok",
    login: " login",
  },
};

const acpDescriptions = {
  gemini: "Google's open-source terminal agent over ACP",
  "claude-acp": "ACP wrapper for Anthropic's Claude Agent",
  copilot: "GitHub's AI coding agent in your terminal",
  opencode: "Open-source AI coding agent over ACP",
  goose: "Extensible open-source developer agent by Block",
  qwen: "Alibaba's Qwen coding agent with native ACP",
  kimi: "Moonshot AI's Kimi terminal agent over ACP",
  "mistral-vibe": "Mistral AI's coding agent over ACP",
  auggie: "Augment Code's agent backed by codebase context",
  kiro: "AWS Kiro CLI coding agent",
  fx: "fx coding agent over ACP",
};

const INSTANCE_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;

function runtimeFor(provider) {
  if (!provider) return null;
  const info = runtimes[provider.driver];
  if (!info) return null;
  return { ...info, defaultInstance: provider.id === provider.driver };
}

function acp(provider) {
  return ["acpRegistry", "kiro", "fx"].includes(provider?.driver);
}

function hasModels(provider) {
  return ready(provider) && !!provider.models?.length;
}

function setupOption(provider) {
  return provider.installed !== false && (!ready(provider) || !!provider.models?.length);
}

function planOf(auth) {
  return auth?.label?.replace(/ Subscription$/, "") || "Signed in";
}

function plainEntry(item) {
  return { key: item.id, item, account: item, spaces: [], separate: false };
}

function status(provider) {
  if (provider.installed === false) return "Not installed";
  if (provider.auth?.status === "unauthenticated") return "Sign in required";
  if (!provider.available) return "Unavailable";
  if (!provider.models?.length) return "No models";
  if (provider.auth?.status === "authenticated") return planOf(provider.auth);
  return "Ready";
}

function quotePath(path) {
  const value = path.trim();
  if (value === "~") return '"$HOME"';
  if (value.startsWith("~/")) return '"$HOME"/' + quote(value.slice(2));
  return quote(value);
}

function quote(value) {
  return /^[a-zA-Z0-9_./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function slugifyId(name, fallback) {
  const cleaned = String(name ?? "")
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned && /^[a-zA-Z]/.test(cleaned)) return cleaned;
  if (cleaned) return "p-" + cleaned.slice(0, 46);
  return fallback;
}

function nextUniqueId(base, existingIds) {
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = base + "-" + i;
    if (!existingIds.has(candidate)) return candidate;
  }
  return base + "-" + Date.now().toString(36).slice(-4);
}

function descriptionOf(provider) {
  return provider.description || acpDescriptions[provider.id] || "ACP coding agent";
}

function loginFor(provider, preferences, instance) {
  const info = runtimeFor(provider);
  if (info) {
    const home =
      instance?.home ?? (info.defaultInstance ? preferences[info.extension + ".home"] : "");
    const program =
      instance?.program?.trim() || preferences[info.extension + ".program"]?.trim() || info.program;
    return {
      text:
        (home?.trim() ? info.home + "=" + quotePath(home) + " " : "") +
        quotePath(program) +
        info.login,
    };
  }
  if (!acp(provider)) return null;
  const programs = preferences["agent-acp.programs"] ?? {};
  const program =
    instance?.program?.trim() ||
    (Object.hasOwn(programs, provider.id) && programs[provider.id]?.trim());
  if (program) return { text: quotePath(program) };
  if (["copilot", "opencode", "gemini"].includes(provider.id)) return { text: provider.id };
  return null;
}

function usageRows(limits, keyPrefix) {
  const now = Date.now();
  return (limits?.windows ?? [])
    .filter((window) => currentUsageWindow(window, now))
    .map((window) => usageWindow(window, keyPrefix, now));
}

function usageWindow(window, keyPrefix, now = Date.now()) {
  const pct = percentUsed(window);
  const reset = window.resetsAt ? formatResetTime(window.resetsAt, now) : null;
  return col({ key: keyPrefix + window.id, w: "full", gap: 4, shrink: false }, [
    row({ w: "full", align: "center", gap: 8 }, [
      label(window.label, "meta", { color: "text-strong", grow: 1, truncate: true }),
      reset ? label("Resets " + reset, "meta", { color: "text-weaker", shrink: false }) : null,
      label(pct + "%", "reference", {
        color: pct >= 100 ? "status-danger" : "text-weak",
        shrink: false,
      }),
    ]),
    meterBar({ percent: pct, fill: usageTone(pct) ?? "accent" }),
  ]);
}

const updateDot = () => box({ w: 6, h: 6, radius: 3, shrink: false, fill: "accent" });

function heading(title) {
  return sectionHeading({ title, variant: "settings" });
}

function modelHeading(key, title) {
  return sectionHeading({ key, title, variant: "settings" });
}

function sectionDivider(title) {
  return row({ w: "full", h: 24, align: "center", gap: 10, shrink: false }, [
    box({ grow: 1, h: 1, fill: "border-weak" }),
    label(title, "meta", { weight: 500, color: "text-weak", shrink: false }),
    box({ grow: 1, h: 1, fill: "border-weak" }),
  ]);
}

function filterAgents(list, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return list;
  return list.filter((item) =>
    [item.name, item.id, descriptionOf(item)].join(" ").toLowerCase().includes(needle),
  );
}

function accentSwatches({ prefix, selected, disabled, onPick }) {
  return row({ align: "center", gap: 6, shrink: false }, [
    ...providerAccentColors.map((color) => {
      const chosen = selected === color;
      const tip = color[0].toUpperCase() + color.slice(1);
      return tooltip({ text: tip }, [
        row(
          {
            key: prefix + "-" + color,
            role: "radio",
            label: "Accent " + color,
            selected: chosen,
            focusable: !disabled,
            disabled,
            onPress: disabled ? undefined : () => onPick(chosen ? "" : color),
            w: 20,
            h: 20,
            radius: 10,
            center: true,
            border: chosen ? "border-focus" : undefined,
            borderWidth: chosen ? 2 : 0,
          },
          [box({ w: 14, h: 14, radius: 7, fill: "avatar-" + color })],
        ),
      ]);
    }),
    selected
      ? iconButton({
          key: prefix + "-none",
          title: "Clear accent color",
          symbol: "close",
          size: 20,
          iconSize: 12,
          disabled,
          onPress: disabled ? undefined : () => onPick(""),
        })
      : null,
  ]);
}

const AUTH_PHASE_RANK = {
  idle: 0,
  starting: 1,
  waiting: 2,
  verifying: 3,
  succeeded: 4,
  failed: 4,
  cancelled: 4,
};

function isAuthActive(state) {
  return (
    state &&
    (state.phase === "starting" || state.phase === "waiting" || state.phase === "verifying")
  );
}

function optimisticProvider(draft, id, name, accentColor, config) {
  const next = Object.assign({}, draft.provider, {
    id,
    name,
    available: false,
    pending: true,
    optimisticConfig: config,
  });
  if (accentColor) next.accentColor = accentColor;
  else delete next.accentColor;
  delete next.auth;
  delete next.usageLimits;
  delete next.reason;
  return next;
}

module.exports = function createProviders({ invoke, subscribe, unsubscribe, ctx, host }) {
  let providers;
  let selectedId;
  let selectedSignIn = null;
  let signIns = null;
  let signInsCall = null;
  let spaces = null;
  let spacesCall = null;
  let pendingSelectId = null;
  let request;
  let catalogEpoch = 0;
  let pendingRefresh = false;
  /** The extensions to ask again, and whether only about agents whose settings changed. */
  const pendingProbes = new Map();
  let saving;
  let error;
  let revealed;
  let copied;
  let checkedAccount;

  /** The agents that saved sessions on the machine shown, and whether Usage may count them. */
  const history = { stream: null, agents: [], answer: null };

  /** Which agents are behind, the calls that update or check them, and what those refused. */
  const updates = {
    stream: null,
    agents: [],
    calls: new Map(),
    checking: null,
    opening: null,
    errors: new Map(),
  };

  let authSub = null;
  const authStates = new Map();
  const authErrors = new Map();
  const authCalls = new Map();
  const retiredFlowIds = new Set();
  const autoOpenedFlows = new Set();
  let authMethodOpen = false;
  let authMethodByProvider = {};
  let authCallbackText = "";
  let authCallbackVersion = 0;
  let authCredentialValues = {};
  let authCredentialVersion = 0;
  let confirmLogoutFor = null;
  let authCopied = null;

  let picker;
  const savedModels = new Map();
  let fallbackPicker;
  let writerPicker;
  let savedWriter;
  let connectingId = null;
  let pendingEnabled;
  let pendingHidden;
  let seenHidden;
  let hiddenCall = null;
  let queuedHidden;
  let pendingInstances = {};
  let pendingCustomAcp;
  let pendingPresets;
  let seenPresets;
  const presetCalls = new Map();
  let presetDrag = null;
  let presetSub = null;
  let pendingModelOrder = {};
  let seenModelOrder;
  const modelOrderCalls = new Map();
  let modelDrag = null;

  let setupSearch = "";
  let setupSearchVersion = 0;

  let addModal = null;
  let addSearch = "";
  let addSearchVersion = 0;
  let fieldVersion = 0;

  function configuredProviders() {
    const enabled = enabledAcpIds();
    const customIds = new Set(customAcpAgents().map((a) => a.id));
    return (providers ?? []).filter((item) => {
      if (!acp(item)) return true;
      return item.available || item.pending || enabled.includes(item.id) || customIds.has(item.id);
    });
  }

  function readSignIns() {
    if (ctx.machineDefaults && !signInsCall) signInsCall = invoke("threads.signIns", {});
  }

  function receiveSignIns(frame) {
    if (frame.id === signInsCall) {
      signInsCall = null;
      signIns = Array.isArray(frame.result) ? frame.result : [];
      if (spansSpaces() && !spacesCall) spacesCall = invoke("spaces.list", {});
      return true;
    }
    if (frame.id !== spacesCall) return false;
    spacesCall = null;
    spaces = new Map((frame.result?.spaces ?? []).map((space) => [space.id, space]));
    return true;
  }

  function spansSpaces() {
    return new Set(signIns?.flatMap((each) => each.spaces)).size > 1;
  }

  function settling() {
    return ctx.machineDefaults && ((!signIns && !!signInsCall) || (!spaces && !!spacesCall));
  }

  function spaceOf(id) {
    return spaces?.get(id) ?? { id, name: id };
  }

  /** The rows of the list. Across all spaces, a sign-in that only some of them use has its own. */
  function listEntries() {
    const shown = configuredProviders();
    if (!ctx.machineDefaults || !signIns?.length) return shown.map(plainEntry);
    const several = spansSpaces();
    const entry = (item, account, separate) => ({
      key: separate ? item.id + "@" + account.spaces.join("+") : item.id,
      item,
      account: Object.assign({}, account, { models: account.hasModels ? [account.id] : [] }),
      spaces: several ? account.spaces : [],
      separate,
    });
    const known = new Set(shown.map(({ id }) => id));
    const entries = [];
    for (const item of shown) {
      const accounts = signIns.filter(({ id }) => id === item.id);
      const shared = accounts.find((account) => !account.signIn?.own);
      if (shared) entries.push(entry(item, shared, false));
      else entries.push({ ...plainEntry(item), account: accounts.length ? null : item });
      for (const account of accounts)
        if (account !== shared) entries.push(entry(account, account, true));
    }
    for (const account of signIns)
      if (!known.has(account.id) && (!acp(account) || account.available))
        entries.push(entry(account, account, true));
    return entries;
  }

  function active() {
    const list = configuredProviders();
    return list.find((p) => p.id === selectedId) ?? providers?.find((p) => p.id === selectedId);
  }

  function instancesFor(extension, settings) {
    const key = extension + ".instances";
    if (!settings && pendingInstances[extension]) return pendingInstances[extension];
    const read = settings ? (id) => settings.get(id) : settingFor;
    const raw = settings ? read(key)?.value : ctx.preferences?.[key];
    if (!Array.isArray(raw)) return [];
    if (read(key)?.layer !== "user") return raw;
    const primary = Object.keys(runtimes).find((id) => runtimes[id].extension === extension);
    return raw.map((entry) => {
      if (entry.id !== primary) return entry;
      const effective = Object.assign({}, entry);
      for (const field of ["home", "program", "launchArguments"]) {
        if (read(extension + "." + field)?.layer === "space") delete effective[field];
      }
      return effective;
    });
  }

  function customAcpAgents() {
    const raw = pendingCustomAcp ?? ctx.preferences?.[acpAgentsKey];
    return Array.isArray(raw) ? raw : [];
  }

  function enabledAcpIds() {
    const raw = pendingEnabled ?? ctx.preferences?.[acpEnabled];
    return Array.isArray(raw) ? raw : [];
  }

  function instanceConfigFor(p) {
    const info = runtimeFor(p);
    if (info) {
      return (
        instancesFor(info.extension).find((entry) => entry.id === p.id) ??
        p.optimisticConfig ??
        null
      );
    }
    if (acp(p)) {
      return customAcpAgents().find((entry) => entry.id === p.id) ?? p.optimisticConfig ?? null;
    }
    return null;
  }

  function activeAuthCall(instanceId = selectedId) {
    if (!instanceId) return null;
    for (const entry of authCalls.values()) {
      if (entry.instanceId !== instanceId) continue;
      if (entry.action === "cancel" || !retiredFlowIds.has(entry.flowId)) return entry;
    }
    return null;
  }

  function followHistory() {
    const everySpace = ctx.machineDefaults && !ctx.target?.remote;
    if (!ctx.countsHistory) return stopHistory();
    if (!ctx.connected || everySpace || history.stream) return;
    history.stream = subscribe(
      "usage.agents",
      {},
      ctx.target?.remote ? ctx.target.machine : undefined,
    );
  }

  function stopHistory() {
    if (history.stream) unsubscribe(history.stream);
    Object.assign(history, { stream: null, agents: [] });
  }

  function historyRow(p) {
    const entry = history.agents.find(({ agent }) => agent === p.id);
    if (!entry) return null;
    const title = "Count its history in Usage";
    return row({ key: "provider-history", w: "full", h: 48, gap: 12, align: "center" }, [
      col({ grow: 1, minW: 0 }, [
        label(title, "setting", { truncate: true }),
        label(entry.folders.join(", "), "reference", { truncate: true }),
      ]),
      settingsSwitch({
        key: "provider-history-toggle",
        title,
        checked: entry.allowed === true,
        disabled: offline() || !!history.answer,
        onPress() {
          error = null;
          history.answer = invoke("usage.allow", {
            agents: [p.id],
            allowed: entry.allowed !== true,
          });
        },
      }),
    ]);
  }

  function followUpdates() {
    if (!ctx.connected || updates.stream || ctx.agentUpdates) return;
    updates.stream = subscribe(
      "threads.providerUpdates",
      {},
      ctx.target?.remote ? ctx.target.machine : undefined,
    );
  }

  const agentsNow = () => ctx.agentUpdates ?? updates.agents;

  function stopUpdates() {
    if (updates.stream) unsubscribe(updates.stream);
    Object.assign(updates, { stream: null, agents: [], checking: null, opening: null });
    updates.calls.clear();
    updates.errors.clear();
  }

  function receiveUpdates(frame) {
    if (updates.stream && frame.id === updates.stream) {
      if (frame.chunk) updates.agents = frame.result.at(-1)?.item ?? updates.agents;
      else Object.assign(updates, { stream: null, agents: [] });
      return true;
    }
    if (updates.checking && frame.id === updates.checking) {
      updates.checking = null;
      return true;
    }
    if (updates.opening && frame.id === updates.opening.call) {
      const { id } = updates.opening;
      updates.opening = null;
      if (frame.error)
        updates.errors.set(id, rpc.reason(frame.error, "The terminal couldn’t open."));
      return true;
    }
    const ids = updates.calls.get(frame.id);
    if (!ids) return false;
    updates.calls.delete(frame.id);
    if (frame.error) {
      const reason = rpc.reason(frame.error, "The update didn’t finish.");
      for (const id of ids) updates.errors.set(id, reason);
    }
    return true;
  }

  function updateAgents(agents) {
    const ids = agents.map(({ id }) => id);
    for (const id of ids) updates.errors.delete(id);
    updates.calls.set(invoke("threads.updateProviders", { only: ids }), ids);
  }

  function openSystemUpdate(id) {
    updates.errors.delete(id);
    updates.opening = { id, call: invoke("threads.openSystemUpdate", {}) };
  }

  function updateAsked(id) {
    return [...updates.calls.values()].some((ids) => ids.includes(id));
  }

  function updateSection(p) {
    const agent = agentsNow().find(({ id }) => id === p.id);
    if (!agent) return null;
    const { version, latest, update } = agent;
    const updating = isUpdating(agent) || updateAsked(p.id);
    const stopped = ["failed", "unchanged"].includes(update?.status) ? update.message : null;
    const problem = updating ? null : (stopped ?? updates.errors.get(p.id) ?? null);
    if (!latest && !updating && !problem && !agent.checkFailed) return null;
    const title = updating
      ? "Updating" + (latest ? " to " + latest : "")
      : latest
        ? "Update available"
        : agent.checkFailed
          ? "Couldn’t check for updates"
          : "Update failed";
    const system = !updating && latest && agent.system?.canOpen ? agent.system : null;
    const manual =
      !updating && latest && !agent.canUpdate && !system ? (agent.message ?? null) : null;
    const detail = updating
      ? (update?.message ?? null)
      : latest && !manual
        ? [version, latest].filter(Boolean).join(" → ") +
          (system ? ", with the rest of the system" : "")
        : null;
    const press = agent.canUpdate
      ? button({
          key: "provider-update",
          title: updating ? "Updating" : problem ? "Try again" : "Update",
          ...(updating && { symbol: "spinner", spinning: true }),
          showTitle: true,
          disabled: offline() || updating,
          onPress: () => updateAgents([agent]),
        })
      : system
        ? iconButton({
            key: "provider-system-update",
            title: "Update with " + system.name,
            symbol: "update",
            size: control.h,
            onPress: offline() || updates.opening ? undefined : () => openSystemUpdate(p.id),
          })
        : !latest && agent.checkFailed
          ? button({
              key: "provider-check-updates",
              title: "Check again",
              disabled: offline() || !!updates.checking,
              onPress: () => {
                updates.checking = invoke("threads.providerUpdates", { fresh: true });
              },
            })
          : null;
    return col({ key: "provider-update-section", w: "full", gap: 4, py: 6, shrink: false }, [
      row({ w: "full", minH: 32, align: "center", gap: settingsControlGap }, [
        col({ grow: 1, minW: 0 }, [
          label(title, "setting", { truncate: true }),
          detail
            ? label(
                detail,
                "meta",
                updating ? { truncate: true } : { truncate: true, tabular: true },
              )
            : null,
        ]),
        press,
      ]),
      problem
        ? label(problem, "meta", {
            key: "provider-update-problem",
            color: "status-danger",
            wrap: true,
            selectable: true,
          })
        : null,
      manual ? label(manual, "meta", { wrap: true, selectable: true }) : null,
    ]);
  }

  function behind(id) {
    return agentsNow().some((agent) => agent.id === id && agent.latest);
  }

  function updateAllButton() {
    const agents = updatable(agentsNow()).filter(({ id }) => !updateAsked(id));
    if (agents.length < 2) return null;
    return button({
      key: "provider-update-all",
      title: "Update " + agents.length + " agents",
      symbol: "update",
      showTitle: true,
      disabled: offline(),
      onPress: () => updateAgents(agents),
    });
  }

  function stopAuthSub() {
    if (authSub) {
      unsubscribe?.(authSub.key);
      authSub = null;
    }
  }

  function clearAuthInputs() {
    authMethodOpen = false;
    authCallbackText = "";
    authCallbackVersion++;
    authCredentialValues = {};
    authCredentialVersion++;
    confirmLogoutFor = null;
    authCopied = null;
  }

  function clearAuthState() {
    if (ctx.connected) terminalSignIn.close();
    else terminalSignIn.forget();
    stopAuthSub();
    authStates.clear();
    authErrors.clear();
    authCalls.clear();
    retiredFlowIds.clear();
    autoOpenedFlows.clear();
    clearAuthInputs();
  }

  function dropProviderAuth(instanceId) {
    const current = authStates.get(instanceId);
    if (current?.flowId) retiredFlowIds.add(current.flowId);
    authStates.delete(instanceId);
    authErrors.delete(instanceId);
    for (const [key, call] of authCalls) {
      if (call.instanceId === instanceId) authCalls.delete(key);
    }
  }

  function ensureAuthSub(instanceId) {
    if (!ctx.connected || ctx.machineDefaults || !subscribe || !instanceId) return;
    if (authSub?.instanceId === instanceId) return;
    stopAuthSub();
    authSub = {
      key: subscribe("threads.providerAuth", { instanceId }),
      instanceId,
    };
  }

  function resumeAuth() {
    if (!ctx.connected || ctx.machineDefaults || !selectedId || authSub) return;
    const call = activeAuthCall(selectedId);
    if (isAuthActive(activeAuthFor({ id: selectedId })) || (call && call.action !== "logout")) {
      ensureAuthSub(selectedId);
    }
  }

  function authMethodsFor(p) {
    const state = activeAuthFor(p);
    const live =
      state && Array.isArray(state.methods) && state.methods.length ? state.methods : null;
    if (live) return live;
    return Array.isArray(p?.authMethods) ? p.authMethods : [];
  }

  function chosenAuthMethod(p) {
    const methods = authMethodsFor(p);
    if (!methods.length) return null;
    const picked = authMethodByProvider[p.id];
    return methods.find((m) => m.id === picked) ?? methods[0];
  }

  function requestCatalogRefresh() {
    if (!ctx.connected) return;
    if (request || saving) {
      pendingRefresh = true;
      return;
    }
    refresh(false);
  }

  function invalidateProviderAfterAuth(instanceId, { signedOut }) {
    catalogEpoch++;
    revealed = null;
    if (Array.isArray(providers)) {
      providers = providers.map((entry) => {
        if (entry.id !== instanceId) return entry;
        const next = { ...entry };
        delete next.usageLimits;
        if (signedOut) {
          next.available = false;
          next.auth = { status: "unauthenticated" };
        } else if (next.auth?.status === "authenticated") {
          next.auth = { status: "authenticated" };
        }
        return next;
      });
    }
    requestCatalogRefresh();
  }

  function applyAuthState(next, { source = "stream", callFlowId = null, callAction = null } = {}) {
    if (!next || !next.instanceId) return false;
    const nextFlowId = next.flowId || null;
    const effectiveFlowId = nextFlowId ?? callFlowId ?? null;
    if (effectiveFlowId && retiredFlowIds.has(effectiveFlowId)) return false;

    const pending = activeAuthCall(next.instanceId);
    const current = authStates.get(next.instanceId) ?? null;
    if (source === "stream") {
      if (pending?.action === "logout") return false;
      if (pending?.action === "start" && !isAuthActive(next)) {
        if (nextFlowId) pending.completion = next;
        return false;
      }
      if (current && isAuthActive(current)) {
        if (current.flowId && nextFlowId && current.flowId === nextFlowId) {
          if ((AUTH_PHASE_RANK[next.phase] ?? 0) < (AUTH_PHASE_RANK[current.phase] ?? 0)) {
            return false;
          }
        } else if (!isAuthActive(next)) {
          if (nextFlowId && nextFlowId !== current.flowId) {
            retiredFlowIds.add(nextFlowId);
            return false;
          }
          if (next.phase === "idle" && nextFlowId === null && !next.message) return false;
        }
      } else if (!isAuthActive(next) && next.phase === "succeeded") {
        if (nextFlowId) retiredFlowIds.add(nextFlowId);
        return false;
      }
    } else if (callAction !== "logout") {
      if (pending?.action === "logout") return false;
      if (current && isAuthActive(current)) {
        if (current.flowId && effectiveFlowId && current.flowId === effectiveFlowId) {
          if ((AUTH_PHASE_RANK[next.phase] ?? 0) < (AUTH_PHASE_RANK[current.phase] ?? 0)) {
            return false;
          }
        } else if (
          callAction !== "start" &&
          current.flowId &&
          effectiveFlowId &&
          current.flowId !== effectiveFlowId
        ) {
          retiredFlowIds.add(effectiveFlowId);
          return false;
        }
      }
    }

    const prevPhase = current ? current.phase : null;
    const prevInteractionId = current ? current.interaction?.id : null;
    const prevFlowId = current ? current.flowId : null;
    if (next.phase === "succeeded" || next.phase === "failed" || next.phase === "cancelled") {
      if (effectiveFlowId) retiredFlowIds.add(effectiveFlowId);
      if (nextFlowId && nextFlowId !== effectiveFlowId) retiredFlowIds.add(nextFlowId);
      if (prevFlowId && prevFlowId !== effectiveFlowId) retiredFlowIds.add(prevFlowId);
    }
    authStates.set(next.instanceId, next);
    authErrors.delete(next.instanceId);
    if (next.instanceId === selectedId && next.interaction?.id !== prevInteractionId) {
      authCallbackText = "";
      authCallbackVersion++;
      authCredentialValues = {};
      authCredentialVersion++;
      authCopied = null;
    }
    if (next.phase === "cancelled" && connectingId === next.instanceId) {
      connectingId = null;
    }
    if (
      next.phase === "succeeded" &&
      (prevPhase !== "succeeded" || (effectiveFlowId && effectiveFlowId !== prevFlowId))
    ) {
      if (confirmLogoutFor === next.instanceId) confirmLogoutFor = null;
      if (connectingId === next.instanceId) connectingId = null;
      invalidateProviderAfterAuth(next.instanceId, { signedOut: false });
    }
    return true;
  }

  const terminalSignIn = signInTerminal({
    invoke: (target, command, input) =>
      host ? host.invokeOnMachine(target, command, input) : invoke(command, input),
    onFailure: (p, problem) => authErrors.set(p.id, problem),
    onExit(p, signedIn) {
      if (signedIn && connectingId === p.id) connectingId = null;
      const extension = runtimeFor(p)?.extension;
      if (extension) pendingProbes.set(extension, false);
      refresh();
    },
  });

  /** Another space's terminals are out of this window's reach, so its person runs the command. */
  const fromTerminal = (p) => p.terminalSignIn === true && !catalogSource(ctx).startsWith("space:");

  const signsIn = (p) => p.canAuthenticate === true || fromTerminal(p);

  function startSignIn(p, methodId) {
    if (!ctx.connected || !p || activeAuthCall(p.id)) return;
    if (fromTerminal(p)) {
      authErrors.delete(p.id);
      authMethodOpen = false;
      terminalSignIn.run(p, methodId ?? chosenAuthMethod(p)?.id, ctx.target ?? null);
      return;
    }
    const current = authStates.get(p.id);
    if (isAuthActive(current)) return;
    if (current) {
      if (current.flowId) retiredFlowIds.add(current.flowId);
      authStates.delete(p.id);
    }
    revealed = null;
    authErrors.delete(p.id);
    authMethodOpen = false;
    confirmLogoutFor = null;
    ensureAuthSub(p.id);
    const chosen = methodId ?? chosenAuthMethod(p)?.id;
    const input = {
      instanceId: p.id,
      ...(chosen ? { methodId: chosen } : {}),
      callbackMode: "server",
    };
    const key = invoke("threads.providerAuthStart", input);
    authCalls.set(key, {
      action: "start",
      instanceId: p.id,
    });
  }

  function cancelSignIn(p) {
    const state = activeAuthFor(p);
    if (!ctx.connected || !p || !state?.flowId || activeAuthCall(p.id)) return;
    authErrors.delete(p.id);
    const key = invoke("threads.providerAuthCancel", {
      instanceId: p.id,
      flowId: state.flowId,
    });
    authCalls.set(key, {
      action: "cancel",
      instanceId: p.id,
      flowId: state.flowId,
    });
  }

  function completeSignIn(p) {
    const state = activeAuthFor(p);
    if (!ctx.connected || !p || !state?.flowId || activeAuthCall(p.id)) return;
    const value = authCallbackText.trim();
    if (!value) {
      authErrors.set(p.id, "Paste the code or callback link from your browser first.");
      return;
    }
    authErrors.delete(p.id);
    const key = invoke("threads.providerAuthComplete", {
      instanceId: p.id,
      flowId: state.flowId,
      callbackUrl: value,
    });
    authCalls.set(key, {
      action: "complete",
      instanceId: p.id,
      flowId: state.flowId,
    });
  }

  function respondCredentials(p, interaction) {
    const state = activeAuthFor(p);
    if (!ctx.connected || !p || !state?.flowId || !interaction || activeAuthCall(p.id)) return;
    const values = {};
    for (const field of interaction.fields ?? []) {
      const val = String(authCredentialValues[field.name] ?? "").trim();
      if (!val) {
        authErrors.set(p.id, "Enter " + field.label + " to continue.");
        return;
      }
      values[field.name] = val;
    }
    authErrors.delete(p.id);
    const key = invoke("threads.providerAuthRespond", {
      instanceId: p.id,
      flowId: state.flowId,
      interactionId: interaction.id,
      response: { type: "credentials", values },
    });
    authCalls.set(key, {
      action: "respond",
      instanceId: p.id,
      flowId: state.flowId,
    });
  }

  function signOutProvider(p) {
    if (!ctx.connected || !p || activeAuthCall(p.id)) return;
    dropProviderAuth(p.id);
    confirmLogoutFor = null;
    ensureAuthSub(p.id);
    const key = invoke("threads.providerAuthLogout", { instanceId: p.id });
    authCalls.set(key, {
      action: "logout",
      instanceId: p.id,
    });
  }

  function select(id) {
    pendingSelectId = null;
    selectedSignIn = null;
    if (selectedId !== id) {
      stopAuthSub();
      clearAuthInputs();
    }
    selectedId = id;
    checkedAccount = false;
    revealed = null;
    copied = false;
    picker = false;
    fallbackPicker = false;
    writerPicker = false;
    modelDrag = null;
    resumeAuth();
  }

  function selectVisible() {
    const visible = configuredProviders();
    if (visible.some((p) => p.id === selectedId)) return;
    select((visible.find(setupOption) ?? visible[0] ?? providers[0])?.id);
  }

  function selectWhenReady(id) {
    const visible = configuredProviders();
    if (visible.some((p) => p.id === id)) {
      select(id);
    } else {
      pendingSelectId = id;
    }
  }

  function hideTransient() {
    revealed = null;
    picker = false;
    fallbackPicker = false;
    writerPicker = false;
    copied = false;
    addModal = null;
    terminalSignIn.close();
    presetSub = null;
    presetDrag = null;
    modelDrag = null;
    stopAuthSub();
    stopHistory();
    stopUpdates();
    clearAuthInputs();
  }

  function accountRuntimes(driver, settings) {
    const { extension, program } = runtimes[driver];
    const read = (field) => settings.get(extension + "." + field)?.value;
    const result = new Map();
    for (const entry of [{ id: driver }, ...instancesFor(extension, settings)]) {
      result.set(
        entry.id,
        JSON.stringify([
          entry.program?.trim() || read("program")?.trim() || program,
          entry.launchArguments ?? read("launchArguments") ?? "",
          (entry.home ?? (entry.id === driver ? read("home") : ""))?.trim() ?? "",
        ]),
      );
    }
    return result;
  }

  function runtimeChanged(extensions, previous) {
    catalogEpoch++;
    pendingRefresh = false;
    const changedIds = new Set();
    const removedIds = new Set();
    const needsProbe = new Set();
    for (const [driver, { extension }] of Object.entries(runtimes)) {
      if (!extensions.includes(extension)) continue;
      const beforeMap = accountRuntimes(driver, previous);
      const nextMap = accountRuntimes(driver, ctx.byId);
      for (const [id, before] of beforeMap) {
        if (nextMap.get(id) === before) continue;
        if (!nextMap.has(id)) removedIds.add(id);
        else {
          changedIds.add(id);
          needsProbe.add(extension);
        }
        if (authSub?.instanceId === id) stopAuthSub();
        if (selectedId === id) clearAuthInputs();
        dropProviderAuth(id);
      }
      for (const id of nextMap.keys()) {
        if (!beforeMap.has(id)) needsProbe.add(extension);
      }
    }
    if (extensions.includes("agent-acp")) {
      if (previous) {
        const prevCustom = Array.isArray(previous.get(acpAgentsKey)?.value)
          ? previous.get(acpAgentsKey).value
          : [];
        const nextCustom = customAcpAgents();
        const prevById = new Map(prevCustom.map((a) => [a.id, a]));
        const nextById = new Map(nextCustom.map((a) => [a.id, a]));
        for (const entry of prevCustom) {
          if (!nextById.has(entry.id)) {
            removedIds.add(entry.id);
            if (authSub?.instanceId === entry.id) stopAuthSub();
            if (selectedId === entry.id) clearAuthInputs();
            dropProviderAuth(entry.id);
          } else if (nextById.get(entry.id)?.program !== entry.program) {
            changedIds.add(entry.id);
            needsProbe.add("agent-acp");
          }
        }
        for (const entry of nextCustom) {
          if (!prevById.has(entry.id)) needsProbe.add("agent-acp");
        }
        if (
          JSON.stringify(previous.get(acpEnabled)?.value) !==
            JSON.stringify(ctx.byId?.get(acpEnabled)?.value) ||
          JSON.stringify(previous.get("agent-acp.programs")?.value) !==
            JSON.stringify(ctx.byId?.get("agent-acp.programs")?.value)
        ) {
          needsProbe.add("agent-acp");
        }
      } else {
        needsProbe.add("agent-acp");
      }
    }
    for (const extension of needsProbe)
      pendingProbes.set(extension, pendingProbes.get(extension) ?? true);
    revealed = null;
    checkedAccount = false;
    if (Array.isArray(providers) && (changedIds.size || removedIds.size)) {
      const retained = [];
      for (const entry of providers) {
        if (removedIds.has(entry.id)) continue;
        if (!changedIds.has(entry.id)) {
          retained.push(entry);
          continue;
        }
        const next = Object.assign({}, entry);
        delete next.auth;
        delete next.usageLimits;
        retained.push(next);
      }
      providers = retained;
      const visible = configuredProviders();
      if (selectedId && !visible.some((p) => p.id === selectedId)) {
        select((visible.find(setupOption) ?? visible[0] ?? providers[0])?.id);
      }
    }
    if (request?.check && [...needsProbe].every((ext) => ext === request.check)) {
      pendingProbes.delete(request.check);
      request = { ...request, epoch: catalogEpoch };
      return;
    }
    if (!needsProbe.size && request) {
      pendingRefresh = true;
      return;
    }
    request = null;
    refresh();
  }

  function refresh(probe = false, extensionOverride = null, onlyChanged = false) {
    if (!ctx.connected || request || saving) return;
    error = null;
    revealed = null;
    copied = false;
    const p = active();
    const extension =
      extensionOverride ?? runtimeFor(p)?.extension ?? (acp(p) ? "agent-acp" : null);
    const [pendingProbe, pendingPartial] = pendingProbes.entries().next().value ?? [];
    const check = pendingProbe ?? (probe ? extension : null);
    const partial = pendingPartial ?? onlyChanged;
    if (!check) pendingRefresh = false;
    request = {
      key: invoke(
        check ? check + ".refresh" : "threads.providers",
        check && partial ? { onlyChanged: true } : {},
      ),
      check,
      partial,
      account: p?.id,
      epoch: catalogEpoch,
    };
    if (!check) readSignIns();
  }

  function start(initialProvider, known) {
    providers = known?.providers ?? null;
    signIns = known?.signIns ?? null;
    spaces = known?.spaces ?? null;
    signInsCall = spacesCall = null;
    pendingSelectId = null;
    request = null;
    catalogEpoch++;
    pendingRefresh = false;
    pendingProbes.clear();
    saving = null;
    hiddenCall = null;
    queuedHidden = undefined;
    seenHidden = undefined;
    pendingHidden = undefined;
    error = null;
    savedModels.clear();
    savedWriter = undefined;
    connectingId = null;
    setupSearch = "";
    setupSearchVersion++;
    addModal = null;
    addSearch = "";
    addSearchVersion++;
    clearAuthState();
    select(initialProvider ?? ctx.preferences?.[defaultModel]?.instanceId);
    if (providers) selectVisible();
    refresh();
  }

  function save(id, value, done, layerName = ctx.spaceLayer ?? "user") {
    if (offline() || saving) return;
    error = null;
    if (id !== defaultModel || value === undefined) picker = false;
    if (id !== fallbackModel || value === undefined) fallbackPicker = false;
    if (id !== writerKey) writerPicker = false;
    const input = { id, layer: layerName };
    const key =
      value === undefined
        ? invoke("settings.reset", input)
        : invoke("settings.set", { ...input, value });
    saving = {
      key,
      id,
      done,
      before: settingFor(id),
      target: ctx.target ?? null,
      machineDefaults: !!ctx.machineDefaults,
      spaceLayer: ctx.spaceLayer,
    };
    if (id === acpEnabled) pendingEnabled = value;
    if (id === hiddenModelsKey) pendingHidden = value;
    if (id === acpAgentsKey) pendingCustomAcp = value;
    if (id.endsWith(".instances")) {
      const ext = id.slice(0, -".instances".length);
      pendingInstances = { ...pendingInstances, [ext]: value };
    }
  }

  function receive(frame) {
    if (receiveSignIns(frame) || receiveUpdates(frame)) return true;
    if (history.stream && frame.id === history.stream) {
      if (frame.chunk) history.agents = frame.result.at(-1)?.item.agents ?? history.agents;
      return true;
    }
    if (history.answer && frame.id === history.answer) {
      history.answer = null;
      if (frame.error) error = rpc.reason(frame.error, "The answer couldn’t be saved.");
      return true;
    }
    if (authSub && frame.id === authSub.key) {
      const subInstanceId = authSub.instanceId;
      if (frame.chunk && Array.isArray(frame.result)) {
        for (const entry of frame.result) {
          const item = entry?.item ?? entry;
          if (item && item.instanceId === subInstanceId && item.instanceId === selectedId) {
            applyAuthState(item, { source: "stream" });
          }
        }
      } else if (frame.done || frame.error) {
        authSub = null;
      }
      return true;
    }
    if (terminalSignIn.receive(frame)) return true;
    if (authCalls.has(frame.id)) {
      const { action, instanceId, flowId, completion } = authCalls.get(frame.id);
      authCalls.delete(frame.id);
      const retired = flowId && retiredFlowIds.has(flowId);
      if (frame.error) {
        if (!retired) {
          authErrors.set(
            instanceId,
            rpc.reason(
              frame.error,
              action === "logout"
                ? "Could not sign out. Try again."
                : "Sign-in could not be completed. Try again.",
            ),
          );
        }
      } else if (frame.result) {
        if (completion && completion.flowId && completion.flowId !== frame.result.flowId) {
          retiredFlowIds.add(completion.flowId);
        }
        const result =
          completion && completion.flowId === frame.result.flowId ? completion : frame.result;
        const applied = applyAuthState(result, {
          source: "rpc",
          callFlowId: flowId ?? null,
          callAction: action,
        });
        if (action === "logout") {
          invalidateProviderAfterAuth(instanceId, { signedOut: true });
        } else if (applied && instanceId === selectedId && isAuthActive(result)) {
          ensureAuthSub(instanceId);
        }
      }
      return true;
    }
    if (request && frame.id === request.key) {
      const { check, partial, account, epoch } = request;
      request = null;
      if (frame.error) {
        if (check) pendingProbes.delete(check);
        error = "Couldn’t check providers. Try again.";
        if (pendingRefresh) refresh(false);
      } else if (check) {
        if (!partial || pendingProbes.get(check) !== false) pendingProbes.delete(check);
        checkedAccount = account === selectedId;
        refresh();
      } else if (epoch !== catalogEpoch) {
        refresh(false);
      } else {
        providers = frame.result.toSorted((a, b) => Number(hasModels(b)) - Number(hasModels(a)));
        if (pendingSelectId && configuredProviders().some((p) => p.id === pendingSelectId)) {
          select(pendingSelectId);
        } else {
          pendingSelectId = null;
          selectVisible();
        }
        if (pendingProbes.size || pendingRefresh) refresh();
      }
      return true;
    }
    if (presetCalls.has(frame.id)) {
      presetCalls.delete(frame.id);
      if (frame.error) {
        if (presetCalls.size === 0) pendingPresets = undefined;
        error = "Couldn’t save model presets. Try again.";
      } else if (Array.isArray(frame.result?.presets)) {
        pendingPresets = frame.result.presets;
      }
      return true;
    }
    if (modelOrderCalls.has(frame.id)) {
      const providerId = modelOrderCalls.get(frame.id);
      modelOrderCalls.delete(frame.id);
      if (frame.error) {
        const next = { ...pendingModelOrder };
        delete next[providerId];
        pendingModelOrder = next;
        error = "Couldn’t save model order. Try again.";
      } else if (Array.isArray(frame.result?.modelOrder)) {
        pendingModelOrder = { ...pendingModelOrder, [providerId]: frame.result.modelOrder };
      }
      return true;
    }
    if (hiddenCall && frame.id === hiddenCall.key) {
      const {
        target: saveTarget,
        machineDefaults: saveDefaults,
        spaceLayer: saveLayer,
        spaceId: saveSpaceId,
      } = hiddenCall;
      hiddenCall = null;
      if (frame.error || !frame.result) {
        if (queuedHidden !== undefined) {
          const next = queuedHidden;
          queuedHidden = undefined;
          sendHidden(next);
        } else {
          pendingHidden = undefined;
          error = "Couldn’t save the setting. Try again.";
        }
      } else {
        const masked = saveLayer === "user" && frame.result.layer === "space";
        if (saveDefaults) host?.applyMachineDefault?.(frame.result, saveTarget);
        else host?.applyLocalSetting?.(frame.result, saveTarget, saveSpaceId);
        if (queuedHidden !== undefined) {
          const next = queuedHidden;
          queuedHidden = undefined;
          sendHidden(next);
        } else if (!masked) {
          pendingHidden = frame.result.value;
        }
      }
      if (pendingProbes.size || pendingRefresh) refresh();
      return true;
    }
    if (!saving || frame.id !== saving.key) return false;
    const {
      id,
      done,
      before,
      target: saveTarget,
      machineDefaults: saveDefaults,
      spaceLayer: saveLayer,
    } = saving;
    saving = null;
    if (id === acpEnabled) pendingEnabled = undefined;
    if (id === hiddenModelsKey) pendingHidden = undefined;
    if (id === acpAgentsKey) pendingCustomAcp = undefined;
    if (id.endsWith(".instances")) {
      const ext = id.slice(0, -".instances".length);
      const next = { ...pendingInstances };
      delete next[ext];
      pendingInstances = next;
    }
    if (frame.error || !frame.result) error = "Couldn’t save the setting. Try again.";
    else {
      const masked = saveLayer === "user" && frame.result.layer === "space";
      if (saveDefaults) host?.applyMachineDefault?.(frame.result, saveTarget);
      else host?.applyLocalSetting?.(frame.result, saveTarget, ctx.spaceId ?? null);
      if (!masked && (id === defaultModel || id === fallbackModel))
        savedModels.set(id, { before, after: frame.result });
      if (id === writerKey) savedWriter = masked ? undefined : frame.result.value;
      revealed = null;
      done?.();
    }
    if (pendingProbes.size || pendingRefresh) refresh();
    return true;
  }

  function disconnect() {
    if (saving || hiddenCall) error = "Connection lost. Check the setting before trying again.";
    pendingSelectId = null;
    request = signInsCall = spacesCall = null;
    history.stream = history.answer = null;
    updates.stream = null;
    stopUpdates();
    catalogEpoch++;
    pendingRefresh = false;
    pendingProbes.clear();
    saving = null;
    hiddenCall = null;
    queuedHidden = undefined;
    seenHidden = undefined;
    connectingId = null;
    pendingEnabled = undefined;
    pendingHidden = undefined;
    pendingInstances = {};
    pendingCustomAcp = undefined;
    pendingPresets = undefined;
    seenPresets = undefined;
    presetCalls.clear();
    presetDrag = null;
    presetSub = null;
    pendingModelOrder = {};
    seenModelOrder = undefined;
    modelOrderCalls.clear();
    modelDrag = null;
    addModal = null;
    clearAuthState();
    select(selectedId);
  }

  function busy() {
    return !!(request || saving || offline());
  }

  function offline() {
    return !ctx.connected || !!ctx.defaultsPending;
  }

  function identityIds() {
    const ids = new Set((providers ?? []).map((item) => item.id));
    for (const { extension } of Object.values(runtimes)) {
      for (const item of instancesFor(extension)) ids.add(item.id);
    }
    for (const item of customAcpAgents()) ids.add(item.id);
    return ids;
  }

  function makeIdentityDraft(provider, mode) {
    const info = runtimeFor(provider);
    const current = instanceConfigFor(provider);
    const adding = mode === "add";
    const defaultLabel = adding
      ? provider.name + (info ? " (Work)" : "")
      : (current?.name ?? provider.name);
    const suggestedId = adding
      ? nextUniqueId(
          info
            ? (provider.driver === "claudeAgent" ? "claude" : provider.driver) + "-work"
            : provider.id,
          identityIds(),
        )
      : provider.id;
    const pathValue = info
      ? adding
        ? ""
        : (current?.home ??
          (info.defaultInstance ? (ctx.preferences?.[info.extension + ".home"] ?? "") : ""))
      : (current?.program ?? ctx.preferences?.["agent-acp.programs"]?.[provider.id] ?? provider.id);
    const accentColor = adding ? "" : (current?.accentColor ?? provider.accentColor ?? "");
    fieldVersion++;
    return {
      mode,
      provider,
      kind: info ? "runtime" : "acp",
      extension: info ? info.extension : "agent-acp",
      label: defaultLabel,
      id: suggestedId,
      idTouched: !adding,
      accentColor,
      path: pathValue,
      initial: {
        label: defaultLabel,
        id: suggestedId,
        accentColor,
        path: pathValue,
      },
      originalId: adding ? null : provider.id,
      version: fieldVersion,
      idVersion: fieldVersion,
      validationError: null,
    };
  }

  function upsertOptimistic(entry) {
    if (!Array.isArray(providers)) return;
    const index = providers.findIndex((item) => item.id === entry.id);
    providers = index >= 0 ? providers.with(index, entry) : [...providers, entry];
  }

  function saveIdentityDraft(draft, onDone) {
    const trimmedName = draft.label.trim();
    const trimmedId = draft.id.trim();
    const trimmedPath = draft.path.trim();
    if (!trimmedName) {
      draft.validationError = "Enter a label for this provider.";
      return;
    }
    if (!INSTANCE_ID_RE.test(trimmedId)) {
      draft.validationError =
        "Instance ID must start with a letter and use letters, digits, '-' or '_'.";
      return;
    }
    const isDefaultKnown =
      draft.kind === "acp" &&
      draft.mode === "add" &&
      trimmedId === draft.provider.id &&
      trimmedName === draft.provider.name &&
      !draft.accentColor &&
      (!trimmedPath || trimmedPath === draft.provider.id);
    if (draft.mode === "add" && !isDefaultKnown && identityIds().has(trimmedId)) {
      draft.validationError = "An instance with ID '" + trimmedId + "' already exists.";
      return;
    }
    draft.validationError = null;
    if (draft.kind === "runtime") {
      const info = runtimeFor(draft.provider);
      const isDefaultUnrenamed =
        draft.mode === "edit" &&
        info?.defaultInstance &&
        trimmedId === draft.provider.id &&
        trimmedName === draft.initial?.label?.trim() &&
        draft.accentColor === (draft.initial?.accentColor ?? "");
      if (isDefaultUnrenamed) {
        save(
          draft.extension + ".home",
          trimmedPath,
          () => {
            refresh(true, draft.extension, true);
            onDone?.();
          },
          ctx.spaceLayer ?? "space",
        );
        return;
      }
      const list = instancesFor(draft.extension).filter(
        (entry) => entry.id !== trimmedId && entry.id !== draft.originalId,
      );
      const entry = {
        id: trimmedId,
        name: trimmedName,
        ...(draft.accentColor ? { accentColor: draft.accentColor } : {}),
        ...(trimmedPath ? { home: trimmedPath } : {}),
      };
      save(draft.extension + ".instances", [...list, entry], () => {
        upsertOptimistic(
          optimisticProvider(draft, trimmedId, trimmedName, draft.accentColor, entry),
        );
        selectWhenReady(trimmedId);
        onDone?.();
        refresh(true, draft.extension, true);
      });
      return;
    }
    if (isDefaultKnown) {
      const enabled = enabledAcpIds();
      const next = enabled.includes(trimmedId) ? enabled : [...enabled, trimmedId];
      save(acpEnabled, next, () => {
        selectWhenReady(trimmedId);
        onDone?.();
        refresh(true, "agent-acp", true);
      });
      return;
    }
    const list = customAcpAgents().filter(
      (entry) => entry.id !== trimmedId && entry.id !== draft.originalId,
    );
    const entry = {
      id: trimmedId,
      name: trimmedName,
      program: trimmedPath || draft.provider.id,
      ...(draft.accentColor ? { accentColor: draft.accentColor } : {}),
    };
    save(acpAgentsKey, [...list, entry], () => {
      upsertOptimistic(optimisticProvider(draft, trimmedId, trimmedName, draft.accentColor, entry));
      selectWhenReady(trimmedId);
      onDone?.();
      refresh(true, "agent-acp", true);
    });
  }

  function applyOptimisticAccent(id, color) {
    if (!Array.isArray(providers)) return;
    const updated = [];
    for (const item of providers) {
      if (item.id !== id) {
        updated.push(item);
        continue;
      }
      const next = Object.assign({}, item);
      if (color) next.accentColor = color;
      else delete next.accentColor;
      updated.push(next);
    }
    providers = updated;
  }

  function updateAccent(p, color) {
    const info = runtimeFor(p);
    if (info) {
      const existing = instanceConfigFor(p);
      const list = instancesFor(info.extension).filter((entry) => entry.id !== p.id);
      const nextEntry = {
        ...(existing ?? { id: p.id, name: p.name }),
        ...(color ? { accentColor: color } : {}),
      };
      if (!color) delete nextEntry.accentColor;
      const keepDefault =
        !info.defaultInstance ||
        nextEntry.accentColor ||
        nextEntry.name !== info.defaultName ||
        nextEntry.home !== undefined ||
        nextEntry.program !== undefined ||
        nextEntry.launchArguments !== undefined;
      save(info.extension + ".instances", keepDefault ? [...list, nextEntry] : list, () => {
        applyOptimisticAccent(p.id, color);
        refresh(false, info.extension);
      });
      return;
    }
    if (acp(p)) {
      const existing = instanceConfigFor(p);
      const list = customAcpAgents().filter((entry) => entry.id !== p.id);
      const nextEntry = {
        ...(existing ?? {
          id: p.id,
          name: p.name,
          program: ctx.preferences?.["agent-acp.programs"]?.[p.id] || p.id,
        }),
        ...(color ? { accentColor: color } : {}),
      };
      if (!color) delete nextEntry.accentColor;
      save(acpAgentsKey, [...list, nextEntry], () => {
        applyOptimisticAccent(p.id, color);
        refresh(false, "agent-acp");
      });
    }
  }

  function removeIdentity(p) {
    const info = runtimeFor(p);
    if (info && !info.defaultInstance) {
      const next = instancesFor(info.extension).filter((entry) => entry.id !== p.id);
      save(info.extension + ".instances", next, () => {
        dropProviderAuth(p.id);
        if (Array.isArray(providers)) {
          providers = providers.filter((entry) => entry.id !== p.id);
        }
        select(p.driver);
        refresh(true, info.extension, true);
      });
      return;
    }
    if (acp(p)) {
      const list = customAcpAgents();
      if (list.some((entry) => entry.id === p.id)) {
        save(
          acpAgentsKey,
          list.filter((entry) => entry.id !== p.id),
          () => {
            dropProviderAuth(p.id);
            if (Array.isArray(providers)) {
              providers = providers.filter((entry) => entry.id !== p.id);
            }
            const visible = configuredProviders();
            if (selectedId === p.id) {
              select((visible.find(setupOption) ?? visible[0] ?? providers?.[0])?.id);
            }
            refresh(true, "agent-acp", true);
          },
        );
      }
    }
  }

  function privateValue(id, title, text, style = "reference") {
    return privateText({
      key: "provider-reveal-" + id,
      title,
      text,
      style,
      revealed: revealed === id,
      onPress() {
        revealed = revealed === id ? null : id;
      },
    });
  }

  function activeAuthFor(p) {
    return p?.id ? (authStates.get(p.id) ?? null) : null;
  }

  function authErrorFor(instanceId) {
    return instanceId ? (authErrors.get(instanceId) ?? null) : null;
  }

  function authSection(p, { showRefresh = true, showRemove = false, compact = false } = {}) {
    const canAuth = signsIn(p) && p.installed !== false;
    const state = activeAuthFor(p);
    const activeFlow = isAuthActive(state);
    const methods = authMethodsFor(p);
    const selectedMethod = chosenAuthMethod(p);
    const isSignedIn = p.auth?.status === "authenticated";
    const email = p.auth?.email;
    const interaction = activeFlow ? state.interaction : null;
    const url = activeFlow
      ? (state.authorizationUrl ??
        (interaction?.type === "browser" || interaction?.type === "deviceCode"
          ? interaction.url
          : null))
      : null;

    let statusDetail = null;
    if (activeFlow) {
      if (state.phase === "starting") statusDetail = "Starting sign-in…";
      else if (state.phase === "verifying") statusDetail = "Checking your account…";
      else if (interaction?.type === "deviceCode")
        statusDetail = "Enter the code below in your browser.";
      else if (interaction?.type === "browser" && interaction.acceptsCallback) {
        statusDetail =
          p.driver === "antigravity"
            ? "Finish signing in in your browser, then paste the code from the Antigravity page."
            : "Finish signing in in your browser, then paste the code below.";
      } else if (interaction?.type === "credentials") {
        statusDetail = "Enter your credentials below.";
      } else {
        statusDetail = "Finish signing in in your browser.";
      }
    } else if (p.installed === false) {
      statusDetail = "Install " + p.name + " or set its executable, then refresh.";
    } else if (isSignedIn) {
      statusDetail = planOf(p.auth);
    } else if (p.auth?.status === "unauthenticated") {
      statusDetail = canAuth ? "Sign in to start using " + p.name + "." : "Sign in required.";
    } else if (p.reason) {
      statusDetail = p.reason;
    }

    const methodTriggerKey = "provider-auth-method-" + p.id;
    const showMethodPicker =
      canAuth && !activeFlow && !isSignedIn && methods.length > 1 && confirmLogoutFor !== p.id;
    const needsManualCallback = interaction?.type === "browser" && interaction.acceptsCallback;

    const methodDropdown =
      showMethodPicker && authMethodOpen && !offline()
        ? anchored(
            {
              key: methodTriggerKey + "-popover",
              anchor: methodTriggerKey,
              side: "bottom",
              align: "end",
              gap: 4,
              onDismiss: () => {
                authMethodOpen = false;
              },
              focusReturn: methodTriggerKey,
            },
            [
              menu(
                { key: methodTriggerKey + "-menu", width: 224, label: "Sign-in method" },
                methods.map((method) =>
                  menuItem({
                    key: methodTriggerKey + "-" + method.id,
                    title: method.name,
                    detail: method.description || undefined,
                    wrapDetail: true,
                    marked: selectedMethod?.id === method.id,
                    onPress: () => {
                      authMethodByProvider = { ...authMethodByProvider, [p.id]: method.id };
                      authMethodOpen = false;
                    },
                  }),
                ),
              ),
            ],
          )
        : null;

    const remove = showRemove
      ? iconButton({
          key: "provider-remove-identity",
          title: "Remove provider",
          symbol: "delete",
          size: control.h,
          color: "status-danger",
          onPress: offline() || saving || activeFlow ? undefined : () => removeIdentity(p),
        })
      : null;

    const pendingCall = activeAuthCall(p.id);
    const ext = runtimeFor(p)?.extension ?? (acp(p) ? "agent-acp" : null);
    const probing = !!p.pending || (!!ext && (pendingProbes.has(ext) || request?.check === ext));
    if (ctx.machineDefaults && !(ctx.target?.remote && fromTerminal(p))) return remove;
    const controls = [];
    const credentialFields = interaction?.type === "credentials" ? interaction.fields : null;
    const cancel =
      activeFlow && canAuth
        ? button({
            key: "provider-auth-cancel",
            title: "Cancel",
            disabled: offline() || !!pendingCall || !state?.flowId,
            onPress: () => cancelSignIn(p),
          })
        : null;
    if (canAuth || (isSignedIn && p.canLogout)) {
      if (activeFlow) {
        if (url) {
          const openKey = (state.flowId ?? p.id) + "\0" + url;
          const autoOpen = !autoOpenedFlows.has(openKey);
          if (autoOpen) autoOpenedFlows.add(openKey);
          controls.push(
            openUrl({ key: "provider-auth-open-" + state.flowId, url, autoOpen }, [
              button({
                key: "provider-auth-open-browser",
                title: "Open browser",
                primary: !needsManualCallback,
                onPress: () => {},
              }),
            ]),
            copyText(
              {
                text: url,
                onCopied() {
                  authCopied = "url";
                },
              },
              [
                iconButton({
                  key: "provider-auth-copy-url",
                  title: authCopied === "url" ? "Copied link" : "Copy sign-in link",
                  symbol: authCopied === "url" ? "check" : "copy",
                  size: control.h,
                  onPress: () => {},
                }),
              ],
            ),
          );
        }
        if (!credentialFields?.length) controls.push(cancel);
      } else {
        if (showMethodPicker) {
          const methodDisabled = offline() || !!pendingCall || probing;
          controls.push(
            selectTrigger({
              key: methodTriggerKey,
              title: "Sign-in method",
              valueText: selectedMethod.name,
              open: authMethodOpen,
              disabled: methodDisabled,
              onPress: () => {
                authMethodOpen = !authMethodOpen;
              },
            }),
          );
        }
        if (isSignedIn) {
          if (canAuth) {
            controls.push(
              button({
                key: "provider-change-account",
                title: "Change account",
                disabled: offline() || !!pendingCall || probing,
                onPress: () => startSignIn(p),
              }),
            );
          }
          if (p.canLogout && !ctx.machineDefaults) {
            controls.push(
              button({
                key: "provider-sign-out",
                title: "Sign out",
                disabled: offline() || !!pendingCall || probing,
                onPress: () => {
                  confirmLogoutFor = p.id;
                },
              }),
            );
          }
        } else {
          const retry = state?.phase === "failed" || state?.phase === "cancelled";
          controls.push(
            button({
              key: "provider-sign-in",
              title: retry ? "Retry sign-in" : "Sign in",
              primary: true,
              disabled: offline() || !!pendingCall || probing,
              onPress: () => startSignIn(p),
            }),
          );
        }
      }
    }

    const refreshButton =
      showRefresh && !activeFlow
        ? iconButton({
            key: "provider-refresh",
            title: !canAuth && p.auth?.status === "unauthenticated" ? "Check sign-in" : "Refresh",
            symbol: "reload",
            size: control.h,
            onPress: offline() || request ? undefined : () => refresh(true),
          })
        : null;

    const showEmail = !activeFlow && isSignedIn && !!email;
    const summary = col({ grow: 1, minW: 0, gap: 2, clip: true }, [
      label("Account", "body", { color: "text-strong", shrink: false }),
      row({ w: "full", align: "center", gap: 6, minW: 0 }, [
        showEmail ? privateValue("account", "account", email, "meta") : null,
        showEmail && statusDetail
          ? label("·", "meta", { color: "text-weaker", shrink: false })
          : null,
        statusDetail
          ? label(statusDetail, "meta", {
              color: activeFlow
                ? "text-weak"
                : p.auth?.status === "unauthenticated" || p.installed === false
                  ? "status-warning"
                  : "text-weak",
              grow: 1,
              minW: 0,
              truncate: showEmail,
              wrap: !showEmail,
            })
          : null,
      ]),
    ]);
    const actions = settingsControls(controls);
    const blocks = [
      col({ w: "full", py: 4, align: "start", gap: settingsControlGap, shrink: false }, [
        row({ w: "full", align: "center", gap: settingsControlGap }, [
          summary,
          refreshButton,
          remove,
          showRefresh ? null : actions,
        ]),
        showRefresh ? actions : null,
        methodDropdown,
      ]),
    ];

    if (interaction?.type === "deviceCode") {
      blocks.push(
        row(
          {
            key: "provider-auth-device-code",
            w: "full",
            px: 12,
            py: 8,
            gap: 10,
            align: "center",
            radius: radius.lg,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            shrink: false,
          },
          [
            label("Code", "meta", { color: "text-weak", shrink: false }),
            label(interaction.userCode, "reference", {
              color: "text-strong",
              weight: 600,
              grow: 1,
              selectable: true,
            }),
            copyText(
              {
                text: interaction.userCode,
                onCopied() {
                  authCopied = "code";
                },
              },
              [
                button({
                  key: "provider-auth-copy-code",
                  title: authCopied === "code" ? "Copied" : "Copy code",
                  minW: 90,
                  onPress: () => {},
                }),
              ],
            ),
          ],
        ),
      );
    }

    if (interaction?.type === "browser" && interaction.acceptsCallback) {
      const placeholder =
        p.driver === "antigravity"
          ? "Paste code or callback URL from Antigravity"
          : "Paste the sign-in code";
      blocks.push(
        row(
          {
            key: "provider-auth-callback-row",
            w: "full",
            gap: 8,
            align: "center",
            pt: 2,
            shrink: false,
          },
          [
            textInput({
              id: "provider-auth-callback-" + p.id,
              name: "Sign-in code",
              placeholder,
              value: authCallbackText,
              valueVersion: authCallbackVersion,
              mono: true,
              keepText: true,
              transient: true,
              autoFocus: true,
              w: undefined,
              grow: 1,
              minW: 0,
              onChange: ({ text }) => {
                authCallbackText = text;
                authErrors.delete(p.id);
              },
              onSubmit: () => completeSignIn(p),
            }),
            button({
              key: "provider-auth-continue",
              title: "Continue",
              primary: true,
              disabled: offline() || !!pendingCall,
              onPress: () => completeSignIn(p),
            }),
          ],
        ),
      );
    }

    if (credentialFields?.length) {
      const credentialRow = compact ? col : row;
      const submit = settingsControls([
        button({
          key: "provider-auth-connect",
          title: "Connect",
          primary: true,
          disabled: offline() || !!pendingCall,
          onPress: () => respondCredentials(p, interaction),
        }),
        cancel,
      ]);
      blocks.push(
        col(
          {
            key: "provider-auth-credentials",
            w: "full",
            gap: 8,
            pt: 2,
            shrink: false,
          },
          credentialFields.map((field, index) =>
            credentialRow(
              {
                key: "provider-auth-cred-" + field.name,
                w: "full",
                gap: 8,
                align: compact ? "end" : "center",
              },
              [
                textInput({
                  id: "provider-auth-cred-input-" + p.id + "-" + field.name,
                  name: field.label,
                  placeholder: field.label,
                  value: authCredentialValues[field.name] ?? "",
                  valueVersion: authCredentialVersion,
                  mono: true,
                  keepText: true,
                  transient: true,
                  autoFocus: index === 0,
                  grow: compact ? undefined : 1,
                  minW: 0,
                  onChange: ({ text }) => {
                    authCredentialValues = { ...authCredentialValues, [field.name]: text };
                    authErrors.delete(p.id);
                  },
                  onSubmit: () => respondCredentials(p, interaction),
                }),
                index === credentialFields.length - 1 ? submit : null,
              ],
            ),
          ),
        ),
      );
    }

    const failedDetail =
      authErrorFor(p.id) || (state?.phase === "failed" && state.message ? state.message : null);
    if (failedDetail) {
      blocks.push(
        feedback("provider-auth-error-" + p.id, failedDetail, {
          dismiss: () => {
            authErrors.delete(p.id);
            if (authStates.get(p.id)?.phase === "failed") authStates.delete(p.id);
          },
        }),
      );
    }

    if (
      p.installed !== false &&
      p.auth?.status === "unauthenticated" &&
      (!canAuth || (fromTerminal(p) && authErrorFor(p.id)))
    ) {
      blocks.push(signIn(p));
    }

    return col(
      {
        key: "provider-auth-section-" + p.id,
        w: "full",
        gap: 8,
        pb: showRefresh ? 10 : 0,
        shrink: false,
        enter: "none",
        exit: "none",
      },
      [...blocks, showRefresh ? box({ w: "full", pt: 4, shrink: false }, [divider()]) : null],
    );
  }

  function signIn(p) {
    const cfg = instanceConfigFor(p);
    const command = loginFor(p, ctx.preferences ?? {}, cfg);
    const hidden = command?.private && revealed !== "command";
    return col({ w: "full", gap: 10, shrink: false }, [
      checkedAccount
        ? row({ w: "full", gap: 8, align: "center" }, [
            icon("attention", "status-warning"),
            label("Sign-in incomplete. Finish in the terminal.", "control", {
              color: "text-strong",
              wrap: true,
            }),
          ])
        : label(
            command
              ? "Run this in a terminal to sign in."
              : "Sign in with " + p.name + " on this machine, then check sign-in.",
            "control",
            { color: "text-strong", wrap: true },
          ),
      command
        ? row({ w: "full", align: "center", gap: 8 }, [
            row(
              {
                grow: 1,
                minW: 0,
                h: control.h,
                px: 12,
                gap: 6,
                radius: radius.lg,
                fill: "bg-weak",
                align: "center",
              },
              [
                command.private
                  ? privateValue("command", "sign-in command", command.text)
                  : label(command.text, "reference", {
                      grow: 1,
                      truncate: true,
                      color: "text-weak",
                      selectable: true,
                    }),
              ],
            ),
            hidden
              ? null
              : copyText(
                  {
                    text: command.text,
                    onCopied() {
                      copied = true;
                    },
                  },
                  [
                    button({
                      key: "provider-copy-command",
                      title: copied ? "Copied" : "Copy command",
                      minW: 118,
                      onPress() {},
                    }),
                  ],
                ),
          ])
        : null,
    ]);
  }

  function enableControl(p) {
    const enabled = enabledAcpIds();
    if (!acp(p) || customAcpAgents().some((a) => a.id === p.id)) return null;
    const checked = enabled.includes(p.id);
    return row({ w: "full", h: 43, align: "center", shrink: false }, [
      label("Enabled", "body", { color: "text-strong", grow: 1 }),
      settingsSwitch({
        key: "provider-enabled",
        title: "Enable " + p.name,
        checked,
        disabled: offline(),
        onPress: () =>
          save(acpEnabled, checked ? enabled.filter((id) => id !== p.id) : [...enabled, p.id], () =>
            refresh(true, "agent-acp"),
          ),
      }),
    ]);
  }

  function identityEditor(draft, { prefix }) {
    const info = runtimeFor(draft.provider);
    const idReadOnly = draft.mode === "edit" && !!info?.defaultInstance;
    const pathTitle = info ? "Config folder" : "Program";
    const pathHint = info
      ? "Separate login folder (" + info.home + ")."
      : "Executable path or command name.";
    const pathPlaceholder = info ? info.homePlaceholder : draft.provider.id;
    return col({ key: prefix + "-editor", w: "full", gap: 10, shrink: false }, [
      row({ w: "full", align: "center", gap: 10, pb: 4 }, [
        agentIcon(draft.provider.driver, 20, draft.provider.id, draft.accentColor || null),
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(draft.label.trim() || draft.provider.name, "card", { truncate: true }),
          label(
            draft.provider.version
              ? "v" + draft.provider.version + " · " + draft.extension
              : draft.extension,
            "meta",
            { truncate: true },
          ),
        ]),
      ]),
      divider(),
      row({ w: "full", align: "center", gap: 12 }, [
        col({ grow: 1, minW: 0, gap: 2 }, [
          label("Label", "control", { color: "text-strong", weight: 500 }),
          label("Shown in the provider list.", "meta"),
        ]),
        textInput({
          id: prefix + "-label",
          name: "Label",
          placeholder: draft.provider.name,
          value: draft.label,
          valueVersion: draft.version,
          keepText: true,
          transient: true,
          w: 220,
          onChange: ({ text }) => {
            draft.label = text;
            draft.validationError = null;
            if (!draft.idTouched && !idReadOnly) {
              draft.id = nextUniqueId(slugifyId(text, draft.id), identityIds());
              draft.idVersion = ++fieldVersion;
            }
          },
        }),
      ]),
      row({ w: "full", align: "center", gap: 12 }, [
        col({ grow: 1, minW: 0, gap: 2 }, [
          label("Instance ID", "control", { color: "text-strong", weight: 500 }),
          label("Letters, digits, '-', or '_'.", "meta"),
        ]),
        idReadOnly
          ? label(draft.id, "reference", { color: "text-weak" })
          : textInput({
              id: prefix + "-id",
              name: "Instance ID",
              placeholder: "claude-work",
              value: draft.id,
              valueVersion: draft.idVersion,
              mono: true,
              keepText: true,
              transient: true,
              w: 220,
              onChange: ({ text }) => {
                draft.id = text;
                draft.idTouched = true;
                draft.validationError = null;
              },
            }),
      ]),
      row({ w: "full", align: "center", gap: 12 }, [
        col({ grow: 1, minW: 0, gap: 2 }, [
          label("Accent color", "control", { color: "text-strong", weight: 500 }),
          label("Optional marker shown in the picker.", "meta"),
        ]),
        accentSwatches({
          prefix: prefix + "-color",
          selected: draft.accentColor,
          disabled: offline() || !!saving,
          onPick: (color) => {
            draft.accentColor = color;
          },
        }),
      ]),
      row({ w: "full", align: "center", gap: 12 }, [
        col({ grow: 1, minW: 0, gap: 2 }, [
          label(pathTitle, "control", { color: "text-strong", weight: 500 }),
          label(pathHint, "meta"),
        ]),
        textInput({
          id: prefix + "-path",
          name: pathTitle,
          placeholder: pathPlaceholder,
          value: draft.path,
          valueVersion: draft.version,
          mono: true,
          keepText: true,
          transient: true,
          w: 220,
          onChange: ({ text }) => {
            draft.path = text;
          },
        }),
      ]),
      draft.validationError
        ? label(draft.validationError, "meta", { color: "status-danger", wrap: true })
        : null,
    ]);
  }

  function cards(items, narrow, { keyPrefix = "setup-provider-", onPick, badgeOf, actionOf } = {}) {
    if (!items.length) return [];
    return [
      row(
        { w: "full", cols: narrow ? 1 : 2, gap: 8, shrink: false },
        items.map((item) => {
          const badgeText = ctx.machineDefaults ? null : badgeOf?.(item);
          const itemReady = hasModels(item);
          const needsAuth = item.auth?.status === "unauthenticated";
          const dotFill = itemReady
            ? "status-success"
            : needsAuth
              ? "status-warning"
              : "border-strong";
          const statusColor = itemReady
            ? "text-weak"
            : needsAuth
              ? "status-warning"
              : "text-weaker";
          return row(
            {
              key: keyPrefix + item.id,
              label: item.name,
              ...(onPick
                ? {
                    role: "button",
                    focusable: !busy(),
                    onPress: busy() ? undefined : () => onPick(item),
                    hover: "surface-2",
                  }
                : {}),
              w: "full",
              minW: 0,
              h: 54,
              pl: 13,
              pr: actionOf ? 12 : 13,
              align: "center",
              gap: 10,
              fill: "surface-1",
              radius: radius.lg,
              shadow: "raised",
            },
            [
              agentIcon(item.driver, 18, item.id, item.accentColor),
              col({ grow: 1, minW: 0, gap: 2 }, [
                label(item.name, "card", { truncate: true }),
                ctx.machineDefaults
                  ? null
                  : row({ align: "center", gap: 5 }, [
                      box({ w: 6, h: 6, radius: 3, fill: dotFill, shrink: false }),
                      label(status(item), "meta", { color: statusColor, truncate: true }),
                    ]),
              ]),
              badgeText
                ? label(badgeText, "meta", { color: "text-weaker", shrink: false })
                : (actionOf?.(item) ?? null),
            ],
          );
        }),
      ),
    ];
  }

  function acpRegistryBox({
    items,
    query,
    version,
    searchId,
    rowKeyPrefix,
    onQuery,
    onClear,
    onSelectRow,
    actionTitleOf,
    listMaxH = 212,
  }) {
    const filtered = filterAgents(items, query);
    return box(
      {
        w: "full",
        shrink: false,
        radius: radius.panel,
        fill: "surface-1",
        shadow: "raised",
      },
      [
        col({ w: "full", radius: radius.panel, clip: true }, [
          row({ w: "full", h: 38, px: 12, gap: 8, align: "center", shrink: false }, [
            icon("find", "icon-weak", 14),
            col({ grow: 1, minW: 0 }, [
              textField({
                id: searchId,
                name: "Search ACP Registry",
                placeholder: "Search ACP Registry",
                value: query,
                valueVersion: version,
                maxLines: 1,
                keepText: true,
                transient: true,
                onChange: ({ text }) => onQuery(text),
              }),
            ]),
            query
              ? iconButton({
                  key: searchId + "-clear",
                  title: "Clear search",
                  symbol: "close",
                  size: 20,
                  iconSize: 12,
                  onPress: onClear,
                })
              : null,
          ]),
          divider(),
          col(
            { key: searchId + "-list", w: "full", maxH: listMaxH, scrollY: true },
            filtered.length
              ? filtered.map((item, index) => {
                  const actionTitle = actionTitleOf(item);
                  return col({ key: rowKeyPrefix + "wrap-" + item.id, w: "full", shrink: false }, [
                    index > 0 ? divider() : null,
                    row(
                      {
                        key: rowKeyPrefix + item.id,
                        role: "button",
                        label: item.name,
                        focusable: !busy(),
                        onPress: busy() ? undefined : () => onSelectRow(item),
                        w: "full",
                        minH: 52,
                        px: 12,
                        py: 8,
                        gap: 10,
                        align: "center",
                        hover: "surface-hover",
                      },
                      [
                        agentIcon(item.driver, 18, item.id, item.accentColor),
                        col({ grow: 1, minW: 0, gap: 2 }, [
                          row({ w: "full", align: "center", gap: 6 }, [
                            label(item.name, "card", { truncate: true }),
                            item.version
                              ? label(item.version, "count", {
                                  mono: true,
                                  color: "text-weaker",
                                  shrink: false,
                                })
                              : null,
                          ]),
                          label(descriptionOf(item), "meta", {
                            color: "text-weaker",
                            truncate: true,
                          }),
                        ]),
                        actionTitle
                          ? buttonFace({ title: actionTitle, compact: true, disabled: busy() })
                          : null,
                      ],
                    ),
                  ]);
                })
              : [
                  row({ w: "full", h: 48, center: true }, [
                    label("No ACP agents match '" + query.trim() + "'.", "meta"),
                  ]),
                ],
          ),
        ]),
      ],
    );
  }

  function signInOpen(p) {
    if (!p || connectingId !== p.id || hasModels(p) || p.auth?.status !== "unauthenticated")
      return false;
    if (!signsIn(p)) return true;
    const state = activeAuthFor(p);
    return (
      authMethodsFor(p).length > 1 ||
      !!activeAuthCall(p.id) ||
      !!authErrorFor(p.id) ||
      isAuthActive(state) ||
      state?.phase === "failed"
    );
  }

  function connect(p) {
    select(p.id);
    connectingId = p.id;
    if (signsIn(p) && authMethodsFor(p).length <= 1 && !isAuthActive(activeAuthFor(p))) {
      startSignIn(p);
    }
  }

  function recheck(p) {
    select(p.id);
    refresh(true);
  }

  function connectAction(p) {
    if (hasModels(p) || (signInOpen(p) && signsIn(p))) return null;
    const signedOut = p.installed !== false && p.auth?.status === "unauthenticated";
    const checking = signedOut && connectingId === p.id && !signsIn(p);
    return button({
      key: "setup-connect-" + p.id,
      title: !signedOut ? "Refresh" : checking ? "Check sign-in" : "Sign in",
      compact: true,
      disabled: busy() || !!activeAuthCall(p.id),
      onPress: () => (signedOut && !checking ? connect(p) : recheck(p)),
    });
  }

  function choices(narrow) {
    const configured = new Set(configuredProviders().map((item) => item.id));
    const allOptions = (providers ?? []).filter(
      (item) => item.installed === false || setupOption(item),
    );
    const featured = allOptions.filter((item) => !acp(item) || configured.has(item.id));
    const acpList = allOptions.filter((item) => acp(item) && !configured.has(item.id));
    const title = featured.some(hasModels) ? "Ready on this machine" : "Providers on this machine";
    const enabled = enabledAcpIds();
    const connecting = featured.find((item) => item.id === connectingId);
    return col({ key: "setup-provider-list", w: "full", gap: 10, shrink: false }, [
      row({ w: "full", h: 20, align: "center", gap: 8, shrink: false }, [
        icon(ctx.machineIcons.here(), "icon-base", 16),
        label(title, "card", { grow: 1, truncate: true }),
      ]),
      ...cards(featured, narrow, { actionOf: connectAction }),
      signInOpen(connecting)
        ? col({ key: "setup-sign-in", w: "full", gap: 6, shrink: false }, [
            signsIn(connecting)
              ? authSection(connecting, { showRefresh: false, showRemove: false })
              : signIn(connecting),
          ])
        : null,
      acpList.length ? sectionDivider("ACP Registry") : null,
      acpList.length
        ? acpRegistryBox({
            items: acpList,
            query: setupSearch,
            version: setupSearchVersion,
            searchId: "setup-acp-search",
            rowKeyPrefix: "setup-provider-",
            onQuery: (text) => {
              setupSearch = text;
            },
            onClear: () => {
              setupSearch = "";
              setupSearchVersion++;
            },
            onSelectRow: (item) =>
              save(acpEnabled, [...enabled, item.id], () => {
                select(item.id);
                refresh(true, "agent-acp");
              }),
            actionTitleOf: () => "Add",
            listMaxH: 212,
          })
        : null,
      !featured.length && !acpList.length && providers
        ? label("No models available.", "control")
        : null,
      terminalSignIn.render(),
    ]);
  }

  function runtimeRow(extension, field, title, provider) {
    const setting = ctx.byId?.get(extension + "." + field);
    if (!setting) return null;
    const options = { title, inputWidth: 220 };
    const primary = provider && instanceConfigFor(provider);
    const instances = settingFor(extension + ".instances");
    if (!instances || primary?.[field] === undefined) return host.settingRow(setting, options);
    const effective = { ...setting, value: primary[field], layer: instances.layer };
    if (instances.layer === host.settingLayer(setting)) {
      effective.onWrite = (value) => {
        const next = instances.value.map((entry) => {
          if (entry.id !== provider.id) return entry;
          const updated = { ...entry };
          if (value === undefined) delete updated[field];
          else updated[field] = value;
          return updated;
        });
        host.writeSetting(instances, next);
      };
    }
    return host.settingRow(effective, options);
  }

  function hiddenMap() {
    const raw = ctx.preferences?.[hiddenModelsKey];
    if (raw !== seenHidden) {
      seenHidden = raw;
      if (!hiddenCall && queuedHidden === undefined) pendingHidden = undefined;
    }
    const current = pendingHidden ?? raw;
    return current && typeof current === "object" ? current : {};
  }

  function sendHidden(value) {
    const layerName = ctx.spaceLayer ?? "user";
    const key = invoke("settings.set", { id: hiddenModelsKey, layer: layerName, value });
    hiddenCall = {
      key,
      target: ctx.target ?? null,
      machineDefaults: !!ctx.machineDefaults,
      spaceLayer: ctx.spaceLayer,
      spaceId: ctx.spaceId ?? null,
    };
  }

  function modelOrderMap() {
    const raw = ctx.preferences?.[modelOrderKey];
    if (raw !== seenModelOrder) {
      seenModelOrder = raw;
      if (modelOrderCalls.size === 0) pendingModelOrder = {};
    }
    const base = raw && typeof raw === "object" ? raw : {};
    return { ...base, ...pendingModelOrder };
  }

  function savedPresets() {
    const raw = ctx.preferences?.[modelPresetsKey];
    if (raw !== seenPresets) {
      seenPresets = raw;
      if (presetCalls.size === 0) pendingPresets = undefined;
    }
    const list = pendingPresets ?? (Array.isArray(raw) ? raw : []);
    return list.map(fromKernelPreset).filter(Boolean);
  }

  function saveOrder(command, input) {
    return invoke(command, ctx.spaceLayer === "user" ? { ...input, layer: "user" } : input);
  }

  function savePreset(item) {
    if (offline()) return;
    error = null;
    const payload = toKernelPreset(item);
    const key = saveOrder("threads.savePreset", payload);
    presetCalls.set(key, "save");
    const current = savedPresets().map(toKernelPreset);
    if (payload.id) {
      const index = current.findIndex((entry) => entry.id === payload.id);
      pendingPresets = index >= 0 ? current.with(index, payload) : [...current, payload];
    } else {
      pendingPresets = [...current, { ...payload, id: "pending-" + key }];
    }
  }

  function removePreset(chosen) {
    if (offline()) return;
    error = null;
    const key = saveOrder("threads.removePreset", { id: chosen.id });
    presetCalls.set(key, "remove");
    pendingPresets = savedPresets()
      .filter((entry) => entry.id !== chosen.id)
      .map(toKernelPreset);
  }

  function resetPresets() {
    if (ctx.spaceLayer !== "space" || offline() || presetCalls.size) return;
    error = null;
    presetSub = null;
    presetDrag = null;
    presetCalls.set(invoke("threads.resetPresets", { layer: "space" }), "reset");
  }

  function reorderPreset(id, { phase, steps, keyboard }) {
    if (offline() || (keyboard && presetDrag)) return;
    const source = savedPresets();
    if (!presetDrag) {
      const from = source.findIndex((entry) => entry.id === id);
      if (from < 0) return;
      presetDrag = { from, order: source, current: source };
    }
    const { from, order } = presetDrag;
    if (phase === "move") {
      const to = Math.min(order.length - 1, Math.max(0, from + steps));
      presetDrag.current = order.toSpliced(from, 1).toSpliced(to, 0, order[from]);
      return;
    }
    const finalOrder = presetDrag.current;
    presetDrag = null;
    if (phase === "cancel") return;
    const changed =
      finalOrder.length === order.length &&
      finalOrder.some((entry, index) => entry.id !== order[index]?.id);
    if (!changed) return;
    error = null;
    const ids = finalOrder.map((entry) => entry.id);
    const key = saveOrder("threads.reorderPresets", { ids });
    presetCalls.set(key, "reorder");
    pendingPresets = finalOrder.map(toKernelPreset);
  }

  function defaultPresetCandidate(readyProviders) {
    const chosen = modelValue();
    if (chosen?.instanceId && chosen?.model) {
      const provider = readyProviders.find((entry) => entry.id === chosen.instanceId);
      const model = provider?.models?.find((entry) => entry.slug === chosen.model);
      if (provider && model) {
        const opts = Array.isArray(chosen.options)
          ? Object.fromEntries(chosen.options.map(({ id, value }) => [id, value]))
          : {};
        return { provider: provider.id, slug: model.slug, options: fit(model, opts) };
      }
    }
    const current = active();
    const provider =
      (current && readyProviders.find((entry) => entry.id === current.id)) ?? readyProviders[0];
    const model = provider?.models?.find((entry) => entry.isDefault) ?? provider?.models?.[0];
    if (!provider || !model) return null;
    return { provider: provider.id, slug: model.slug, options: fit(model, {}) };
  }

  function reorderModel(
    providerId,
    group,
    slug,
    shownModels,
    hiddenModels,
    { phase, steps, keyboard },
  ) {
    if (offline() || (keyboard && modelDrag)) return;
    const groupModels = group === "shown" ? shownModels : hiddenModels;
    const slugs = groupModels.map((entry) => entry.slug);
    if (!modelDrag || modelDrag.providerId !== providerId || modelDrag.group !== group) {
      const from = slugs.indexOf(slug);
      if (from < 0) return;
      modelDrag = { providerId, group, from, order: slugs, current: slugs };
    }
    const { from, order } = modelDrag;
    if (phase === "move") {
      const to = Math.min(order.length - 1, Math.max(0, from + steps));
      modelDrag.current = order.toSpliced(from, 1).toSpliced(to, 0, order[from]);
      return;
    }
    const finalSlugs = modelDrag.current;
    modelDrag = null;
    if (phase === "cancel") return;
    const changed =
      finalSlugs.length === order.length &&
      finalSlugs.some((entry, index) => entry !== order[index]);
    if (!changed) return;
    const shownSlugs = group === "shown" ? finalSlugs : shownModels.map((entry) => entry.slug);
    const hiddenSlugs = group === "hidden" ? finalSlugs : hiddenModels.map((entry) => entry.slug);
    const nextOrder = [...shownSlugs, ...hiddenSlugs];
    error = null;
    const key = saveOrder("threads.reorderModels", {
      instanceId: providerId,
      modelOrder: nextOrder,
    });
    modelOrderCalls.set(key, providerId);
    pendingModelOrder = { ...pendingModelOrder, [providerId]: nextOrder };
  }

  function toggleModelVisibility(providerId, model) {
    if (offline()) return;
    error = null;
    const current = hiddenMap();
    const list = current[providerId];
    const nextList = withModelHidden(model, list, !modelHidden(model, list));
    const next = { ...current };
    if (nextList.length) next[providerId] = nextList;
    else delete next[providerId];
    pendingHidden = next;
    if (hiddenCall) {
      queuedHidden = next;
    } else {
      sendHidden(next);
    }
  }

  function spaceStack(ids) {
    const shown = ids.slice(0, ids.length > 3 ? 2 : 3).map(spaceOf);
    const names = ids.map((id) => spaceOf(id).name).join(", ");
    return tooltip({ text: names }, [
      row({ align: "center", shrink: false }, [
        ...shown.map((space, index) =>
          box({ ml: index ? -3 : 0, shrink: false }, [
            spaceTile(space, 16, { halo: index ? 1 : 0, haloFill: "bg-base" }),
          ]),
        ),
        ids.length > shown.length
          ? box({ pl: 4, shrink: false }, [label("+" + (ids.length - shown.length), "count")])
          : null,
      ]),
    ]);
  }

  function separateSignIn({ item, account }) {
    const line = (title, value) =>
      row({ w: "full", h: 36, align: "center", gap: 12, shrink: false }, [
        label(title, "body", { color: "text-strong", shrink: false }),
        box({ grow: 1 }),
        value,
      ]);
    return col(
      {
        key: "provider-sign-in-" + item.id,
        grow: 1,
        minW: 0,
        h: "full",
        scrollY: true,
        px: 20,
        py: 8,
        enter: "none",
        exit: "none",
      },
      [
        line(
          "Account",
          label(status(account), "body", {
            color: ready(account) ? "text-weak" : "status-warning",
            truncate: true,
            minW: 0,
          }),
        ),
        account.signIn?.folder
          ? line(
              "Config folder",
              label(account.signIn.folder, "reference", {
                color: "text-weak",
                truncate: true,
                minW: 0,
                selectable: true,
              }),
            )
          : null,
        heading("Spaces"),
        ...account.spaces.map(spaceOf).map((space) =>
          row({ w: "full", h: 40, align: "center", gap: 10, shrink: false }, [
            spaceTile(space, 20),
            label(space.name, "body", {
              color: "text-strong",
              grow: 1,
              minW: 0,
              truncate: true,
            }),
            space.path && !ctx.target?.remote
              ? button({
                  key: "provider-edit-in-" + space.id,
                  title: "Edit settings",
                  disabled: offline() || !host.canOpenSpace(space),
                  onPress: () => host.editInSpace(space),
                })
              : null,
          ]),
        ),
      ],
    );
  }

  function details(p, width) {
    const compact = width < 380;
    const accentRow = compact ? col : row;
    const info = runtimeFor(p);
    const usage =
      ready(p) && !ctx.machineDefaults ? usageRows(p.usageLimits, "provider-usage-") : [];
    const shownUsage = [...usage, historyRow(p)].filter(Boolean);
    const isAcp = acp(p);
    const customCfg = instanceConfigFor(p);
    const isCustomInstance = (info && !info.defaultInstance) || (isAcp && !!customCfg);
    const hidden = hiddenMap()[p.id];
    const orderMap = modelOrderMap();
    const sortedModels = sortModels(p.models ?? [], orderMap[p.id]);
    const baseShown = sortedModels.filter((m) => !modelHidden(m, hidden));
    const baseHidden = sortedModels.filter((m) => modelHidden(m, hidden));
    const applyDrag = (group, list) => {
      if (modelDrag?.providerId !== p.id || modelDrag.group !== group) return list;
      const bySlug = new Map(list.map((m) => [m.slug, m]));
      const reordered = modelDrag.current.map((s) => bySlug.get(s)).filter(Boolean);
      return reordered.length === list.length ? reordered : list;
    };
    const dragging = modelDrag?.providerId === p.id;
    const shownModels = applyDrag("shown", baseShown);
    const hiddenModels = applyDrag("hidden", baseHidden);
    const runtimeRows =
      info && info.defaultInstance
        ? [
            runtimeRow(info.extension, "program", "Executable", p),
            runtimeRow(info.extension, "launchArguments", "Launch arguments", p),
            runtimeRow(info.extension, "home", "Config folder", p),
          ].filter(Boolean)
        : isAcp && !customCfg
          ? [
              runtimeRow("agent-acp", "programs", "Executable overrides"),
              runtimeRow("agent-acp", "agents", "Custom ACP agents"),
            ].filter(Boolean)
          : [];
    const modelRow = (model, shown) =>
      row(
        {
          key: "provider-model-" + model.slug,
          w: "full",
          h: 36,
          gap: 8,
          align: "center",
          shrink: false,
          enter: "none",
          exit: "none",
        },
        [
          grip({
            key: "provider-model-grip-" + model.slug,
            title: "Reorder " + model.name,
            pitch: 36,
            onMove: offline()
              ? undefined
              : (gesture) =>
                  reorderModel(
                    p.id,
                    shown ? "shown" : "hidden",
                    model.slug,
                    baseShown,
                    baseHidden,
                    gesture,
                  ),
          }),
          label(model.name, "body", {
            color: ready(p) && shown ? "text-strong" : "text-weaker",
            truncate: true,
            grow: 1,
            minW: 0,
          }),
          settingsSwitch({
            key: "provider-model-toggle-" + model.slug,
            title: (shown ? "Hide " : "Show ") + model.name + " in picker",
            checked: shown,
            disabled: offline(),
            onPress: () => toggleModelVisibility(p.id, model),
          }),
        ],
      );
    return col(
      {
        key: "provider-details-" + p.id,
        grow: 1,
        minW: 0,
        h: "full",
        scrollY: true,
        px: 20,
        py: 8,
        enter: "none",
        exit: "none",
      },
      [
        enableControl(p),
        updateSection(p),
        authSection(p, { showRemove: isCustomInstance, compact }),
        isCustomInstance
          ? col({ w: "full", gap: 4, py: 4, shrink: false }, [
              heading("Identity", 28),
              row({ w: "full", h: 32, align: "center", gap: 8 }, [
                label("Instance ID", "body", { color: "text-strong", grow: 1 }),
                label(p.id, "reference", { color: "text-weak" }),
              ]),
              customCfg?.home || customCfg?.program
                ? row({ w: "full", h: 32, align: "center", gap: 8 }, [
                    label(info ? "Config folder" : "Program", "body", {
                      color: "text-strong",
                      grow: 1,
                    }),
                    label(customCfg.home || customCfg.program, "reference", {
                      color: "text-weak",
                      truncate: true,
                    }),
                  ])
                : null,
              accentRow(
                compact
                  ? { w: "full", align: "start", gap: settingsControlGap }
                  : { w: "full", h: 32, align: "center", gap: settingsControlGap },
                [
                  label("Accent color", "body", { color: "text-strong", grow: compact ? 0 : 1 }),
                  accentSwatches({
                    prefix: "provider-accent",
                    selected: p.accentColor ?? "",
                    disabled: offline() || !!saving,
                    onPick: (color) => updateAccent(p, color),
                  }),
                ],
              ),
            ])
          : null,
        shownUsage.length
          ? col({ key: "provider-usage", w: "full", gap: 6, py: 4, shrink: false }, [
              heading("Usage", 28),
              ...shownUsage,
            ])
          : null,
        runtimeRows.length ? heading("Runtime", 28) : null,
        ...runtimeRows,
        p.models?.length
          ? row({ w: "full", h: 32, align: "center", shrink: false }, [
              label("Models", "settingGroup", {
                weight: 500,
                color: "text-weak",
                grow: 1,
              }),
              label("Show in picker", "meta", { color: "text-weaker" }),
            ])
          : null,
        shownModels.length
          ? motion(
              { key: "provider-models-shown", moveFrame: dragging },
              shownModels.map((model) => modelRow(model, true)),
            )
          : null,
        hiddenModels.length
          ? row({ w: "full", h: 30, pt: 6, align: "center", shrink: false }, [
              label("Hidden from picker", "meta", {
                color: "text-weaker",
                weight: 500,
              }),
            ])
          : null,
        hiddenModels.length
          ? motion(
              { key: "provider-models-hidden", moveFrame: dragging },
              hiddenModels.map((model) => modelRow(model, false)),
            )
          : null,
      ],
    );
  }

  function renderAddModal() {
    if (!addModal) return null;
    const all = providers ?? [];
    const featured = all.filter(
      (item) => !acp(item) && runtimeFor(item)?.defaultInstance !== false,
    );
    const acpAgents = all.filter(acp);
    const enabled = enabledAcpIds();
    const customIds = new Set(customAcpAgents().map((a) => a.id));
    return dialog(
      {
        key: "add-provider-modal",
        label: "Add provider",
        title: addModal.step === "identity" ? "Provider identity" : "Add provider",
        width: 560,
        maxH: 600,
        focusReturn: "provider-add",
        closeKey: "add-provider-close",
        onDismiss: () => {
          addModal = null;
        },
        scrollY: true,
        pending: !!saving,
        cancelKey: "add-identity-cancel",
        footerLeft:
          addModal.step === "identity"
            ? button({
                key: "add-identity-back",
                title: "Back",
                compact: true,
                disabled: !!saving,
                onPress: () => {
                  addModal = { step: "pick" };
                },
              })
            : null,
        submit:
          addModal.step === "identity"
            ? {
                key: "add-identity-save",
                title: "Add provider",
                disabled: offline(),
                onPress: () =>
                  saveIdentityDraft(addModal.draft, () => {
                    addModal = null;
                  }),
              }
            : null,
      },
      [
        addModal.step === "identity"
          ? identityEditor(addModal.draft, { prefix: "add-identity" })
          : col({ key: "add-provider-step-pick", w: "full", gap: 12, shrink: false }, [
              ...cards(featured, false, {
                keyPrefix: "add-provider-card-",
                onPick: (item) => {
                  addModal = { step: "identity", draft: makeIdentityDraft(item, "add") };
                },
                badgeOf: (item) => (ready(item) ? "Added" : null),
              }),
              acpAgents.length ? sectionDivider("ACP Registry") : null,
              acpAgents.length
                ? acpRegistryBox({
                    items: acpAgents,
                    query: addSearch,
                    version: addSearchVersion,
                    searchId: "add-provider-acp-search",
                    rowKeyPrefix: "add-provider-acp-",
                    onQuery: (text) => {
                      addSearch = text;
                    },
                    onClear: () => {
                      addSearch = "";
                      addSearchVersion++;
                    },
                    onSelectRow: (item) => {
                      addModal = {
                        step: "identity",
                        draft: makeIdentityDraft(item, "add"),
                      };
                    },
                    actionTitleOf: (item) =>
                      enabled.includes(item.id) || customIds.has(item.id) ? "Added" : "Add",
                    listMaxH: 220,
                  })
                : null,
            ]),
      ],
    );
  }

  function settingFor(id) {
    return ctx.byId ? ctx.byId.get(id) : ctx.localSetting?.(id);
  }

  function modelSetting(id) {
    const setting = settingFor(id);
    const saved = savedModels.get(id);
    return saved && saved.before === setting ? saved.after : setting;
  }

  function modelValue(id = defaultModel) {
    const setting = modelSetting(id);
    return setting ? setting.value : ctx.preferences?.[id];
  }

  function saveModel(id, value, done) {
    const writeLayer = ctx.spaceLayer ?? (modelSetting(id)?.layer === "space" ? "space" : "user");
    save(id, value, done, writeLayer);
  }

  function readyCatalog() {
    return orderProviders(providers?.filter(ready) ?? null, modelOrderMap());
  }

  function suggestedModel() {
    const readyProviders = readyCatalog();
    const visibleReady = visibleProviders(readyProviders, hiddenMap());
    const pool = visibleReady?.length ? visibleReady : readyProviders;
    const current = modelValue();
    const valid = pool.some(
      (p) => p.id === current?.instanceId && p.models?.some((m) => m.slug === current.model),
    );
    if (valid) return current;
    const candidate = defaultPresetCandidate(pool);
    return candidate ? { instanceId: candidate.provider, model: candidate.slug } : null;
  }

  function openPicker(which) {
    picker = which === defaultModel;
    fallbackPicker = which === fallbackModel;
    writerPicker = which === writerKey;
    if (which) presetSub = null;
  }

  function modelSettingRow(key, title, chosen, reset) {
    return row({ key, w: "full", h: 43, align: "center", gap: settingsControlGap, shrink: false }, [
      label(title, "body", { color: "text-strong", grow: 1, truncate: true }),
      reset
        ? iconButton({
            ...reset,
            symbol: "revert",
            size: control.h,
            onPress: offline() ? undefined : reset.onPress,
          })
        : null,
      chosen.trigger,
      chosen.overlay,
      chosen.options,
    ]);
  }

  function modelRows({ defaultValue = modelValue(), writer = false, mt = 12 } = {}) {
    const shared = {
      providers: providers ? readyCatalog() : null,
      hiddenModels: hiddenMap(),
      modelOrder: modelOrderMap(),
      presets: presetDrag ? presetDrag.current : savedPresets(),
      error,
      disabled: offline(),
      refresh,
    };
    const model = settingsModelPicker({
      ...shared,
      value: defaultValue,
      open: picker,
      onOpen: () => openPicker(defaultModel),
      onDismiss: () => {
        picker = false;
      },
      onChange: (value) => saveModel(defaultModel, value),
    });
    const fallback = settingsModelPicker({
      ...shared,
      key: "setting-fallback-model",
      placeholder: "None",
      labelPrefix: "Fallback model: ",
      value: modelValue(fallbackModel),
      open: fallbackPicker,
      onOpen: () => openPicker(fallbackModel),
      onDismiss: () => {
        fallbackPicker = false;
      },
      onChange: (value) => saveModel(fallbackModel, value),
      onClear: () => {
        fallbackPicker = false;
        saveModel(fallbackModel, null);
      },
    });
    function resetModel(id, key, title) {
      if (ctx.spaceLayer === "space") {
        if (modelSetting(id)?.layer !== "space") return null;
        title = "Inherit from All spaces";
      } else if (modelSetting(id)?.layer === "space" || !modelValue(id)) return null;
      return { key, title, onPress: () => saveModel(id) };
    }
    const rows = [
      modelHeading("provider-new-threads-heading", "New threads", mt),
      modelSettingRow(
        "provider-default-model-row",
        "Default model",
        model,
        resetModel(defaultModel, "provider-reset-model", "Clear default model"),
      ),
      modelSettingRow(
        "provider-fallback-model-row",
        "Fallback model",
        fallback,
        resetModel(fallbackModel, "provider-reset-fallback-model", "Clear fallback model"),
      ),
    ];
    if (!writer) return rows;
    const text = settingsModelPicker({
      ...shared,
      writer: true,
      value: (savedWriter === undefined ? ctx.preferences?.[writerKey] : savedWriter) ?? {},
      open: writerPicker,
      onOpen: () => openPicker(writerKey),
      onDismiss: () => {
        writerPicker = false;
      },
      onChange: (value) => save(writerKey, value),
    });
    return [
      ...rows,
      modelHeading("provider-text-generation-heading", "Text generation", 12),
      modelSettingRow("provider-writer-row", "Model", text, null),
    ];
  }

  function render(state) {
    const { width, page } = state;
    const listWidth = width < 680 ? 172 : 222;
    const listing = !!providers && !settling();
    const entries = listing ? listEntries() : [];
    const separate = entries.find((entry) => entry.separate && entry.key === selectedSignIn);
    const p = listing ? active() : null;
    const readyProviders = readyCatalog();
    const visibleReadyProviders = visibleProviders(readyProviders, hiddenMap());
    const presetList = presetDrag ? presetDrag.current : savedPresets();
    const presetCandidate = defaultPresetCandidate(
      visibleReadyProviders?.length ? visibleReadyProviders : readyProviders,
    );
    let presetFloating = null;
    const remaining = page.entries.filter(
      ({ setting }) =>
        setting.id !== defaultModel &&
        setting.id !== fallbackModel &&
        setting.id !== hiddenModelsKey &&
        setting.id !== modelPresetsKey &&
        setting.id !== modelOrderKey &&
        !managedExtensions.has(setting.extensionId),
    );
    return [
      !request && !p
        ? iconButton({
            key: "providers-refresh",
            title: "Refresh providers",
            symbol: "reload",
            size: control.h,
            onPress: offline() ? undefined : () => refresh(true),
          })
        : null,
      error
        ? label(error, "control", { key: "provider-error", color: "status-danger", wrap: true })
        : null,
      box(
        {
          key: "provider-panes",
          w: "full",
          h: 500,
          shrink: false,
          shadow: "raised",
          radius: radius.panel,
        },
        [
          row({ w: "full", h: "full", radius: radius.panel, clip: true }, [
            col(
              {
                key: "provider-list",
                w: listWidth,
                h: "full",
                shrink: false,
                pad: 8,
                gap: 8,
                fill: "bg-base",
              },
              [
                col(
                  { w: "full", grow: 1, minH: 0, scrollY: true, clip: true, gap: 2 },
                  entries.map((entry) => {
                    const { key, item, account } = entry;
                    const selected = separate ? entry === separate : item === p;
                    const updated = entry.separate
                      ? null
                      : agentsNow().find(({ id }) => id === item.id);
                    const version = account && (updated?.version ?? account.version);
                    const tab = row(
                      {
                        key: "provider-" + key,
                        role: "tab",
                        label: [
                          item.name,
                          ...entry.spaces.map((id) => spaceOf(id).name),
                          ...(behind(item.id) ? ["update available"] : []),
                        ].join(", "),
                        selected,
                        focusable: true,
                        onPress: () => {
                          if (entry.separate) selectedSignIn = key;
                          else select(item.id);
                        },
                        w: "full",
                        h: 56,
                        px: 10,
                        py: 9,
                        gap: 10,
                        shrink: false,
                        radius: radius.lg,
                        hover: selected ? undefined : "surface-hover",
                      },
                      [
                        selection("providers", selected, radius.lg, false),
                        agentIcon(item.driver, 20, item.id, item.accentColor),
                        col({ grow: 1, minW: 0, gap: 3 }, [
                          row({ w: "full", align: "center", gap: 6 }, [
                            label(item.name, "card", { grow: 1, truncate: true }),
                            version && width >= 680
                              ? label("v" + version, "count", {
                                  mono: true,
                                  truncate: true,
                                })
                              : null,
                            behind(item.id) ? updateDot() : null,
                          ]),
                          account && !item.pending
                            ? row({ w: "full", h: 16, align: "center", gap: 6 }, [
                                label(status(account), "meta", {
                                  color: ready(account) ? "text-weak" : "status-warning",
                                  grow: 1,
                                  minW: 0,
                                  truncate: true,
                                }),
                                entry.spaces.length ? spaceStack(entry.spaces) : null,
                              ])
                            : null,
                        ]),
                      ],
                    );
                    return selected ? layer(-1, tab) : tab;
                  }),
                ),
                updateAllButton(),
                row(
                  {
                    key: "provider-add",
                    role: "button",
                    label: "Add provider",
                    focusable: !offline(),
                    disabled: offline(),
                    w: "full",
                    h: 32,
                    px: 10,
                    gap: 6,
                    center: true,
                    shrink: false,
                    radius: radius.lg,
                    fill: "surface-hover",
                    hover: "surface-2",
                    press: "surface-press",
                    shadow: "button",
                    onPress: () => {
                      addSearch = "";
                      addSearchVersion++;
                      addModal = { step: "pick" };
                    },
                  },
                  [
                    icon("plus", "icon-base", 14),
                    label("Add provider", "control", { color: "text-strong", weight: 500 }),
                  ],
                ),
              ],
            ),
            separate
              ? separateSignIn(separate)
              : p
                ? details(p, width - listWidth)
                : listing
                  ? emptyState({ symbol: "agent", title: "No providers found" })
                  : null,
          ]),
        ],
      ),
      row(
        {
          key: "provider-presets-heading",
          w: "full",
          mt: 16,
          h: 32,
          gap: settingsControlGap,
          align: "center",
          shrink: false,
        },
        [
          label("Presets", "settingGroup", {
            weight: 500,
            color: "text-weak",
            grow: 1,
          }),
          ctx.spaceLayer === "space" && settingFor(modelPresetsKey)?.layer === "space"
            ? button({
                key: "provider-presets-reset",
                quiet: true,
                title: "Use shared presets",
                disabled: offline() || presetCalls.size > 0,
                onPress: resetPresets,
              })
            : null,
          button({
            key: "provider-presets-add",
            title: "Add preset",
            symbol: "plus",
            showTitle: true,
            disabled: offline() || !presetCandidate,
            onPress: offline() || !presetCandidate ? undefined : () => savePreset(presetCandidate),
          }),
        ],
      ),
      col(
        {
          key: "provider-presets-list",
          w: "full",
          py: 2,
          shrink: false,
        },
        [
          presetList.length
            ? motion(
                { moveFrame: true },
                presetList.map((chosen, index) =>
                  editPresetRow({
                    chosen,
                    index,
                    providers: readyProviders,
                    selectableProviders: visibleReadyProviders,
                    keyPrefix: "provider-preset-",
                    activeSub: presetSub,
                    onToggleSub: (key) => {
                      openPicker(null);
                      presetSub = presetSub === key ? null : key;
                    },
                    onOpenSub: (key) => {
                      openPicker(null);
                      presetSub = key;
                    },
                    onCloseSub: () => {
                      presetSub = null;
                    },
                    onFloating: (node) => {
                      presetFloating = node;
                    },
                    onMove: reorderPreset,
                    onUpdate: savePreset,
                    onDelete: removePreset,
                    disabled: offline(),
                    inset: 0,
                  }),
                ),
              )
            : row({ key: "provider-presets-empty", w: "full", h: 36, align: "center" }, [
                label("No presets saved", "meta", { color: "text-weaker" }),
              ]),
        ],
      ),
      ...modelRows(),
      ...(remaining.length ? host.renderSections({ ...page, entries: remaining }, state) : []),
      presetFloating,
      renderAddModal(),
      terminalSignIn.render(),
      confirmLogoutFor && p && confirmLogoutFor === p.id
        ? confirmDialog({
            key: "provider-logout-dialog",
            title: "Sign out of " + p.name + "?",
            message: "Signing out stops active runs on this account. Your thread history stays.",
            cancelKey: "provider-logout-cancel",
            confirmKey: "provider-logout-confirm",
            confirmTitle: "Sign out",
            confirmSymbol: null,
            disabled: !!activeAuthCall(p.id),
            confirmDisabled: offline(),
            focusReturn: "provider-sign-out",
            onCancel: () => {
              confirmLogoutFor = null;
            },
            onConfirm: () => signOutProvider(p),
          })
        : null,
    ];
  }

  return {
    start,
    refresh,
    resumeAuth,
    followHistory,
    followUpdates,
    runtimeChanged,
    receive,
    disconnect,
    hideTransient,
    render,
    choices,
    busy,
    modelValue,
    modelRows,
    suggestedModel,
    pending: () => (!providers && !!request) || settling(),
    selected: () => (selectedSignIn ? selectedSignIn.split("@")[0] : selectedId),
    catalog: () => providers && { providers, ...(signIns && { signIns, spaces }) },
    canContinue: () => !!providers?.some(hasModels),
    error: () => error,
    saveDefault: (value, done) => saveModel(defaultModel, value, done),
  };
};

/** Which kernel lists the providers `state` shows: a linked machine's, another space's or this one's. */
function catalogSource(state) {
  if (state.target?.remote) return "machine:" + state.target.machine;
  return state.otherSpace ? "space:" + state.spaceId : "here";
}

/** The command that checks the agent `provider` and its limits again. */
module.exports.refreshCommand = (provider) => {
  const extension = runtimeFor(provider)?.extension ?? (acp(provider) ? "agent-acp" : null);
  return extension && extension + ".refresh";
};
module.exports.catalogSource = catalogSource;

module.exports.settings = function providerSettings(host) {
  let page;
  let activeScope = null;
  let source = null;
  let selected;
  const catalogs = new Map();
  const ctx = {};
  function leave() {
    const catalog = page?.catalog();
    if (catalog) catalogs.set(source, { ...catalogs.get(source), ...catalog });
    selected = page?.selected();
    page?.disconnect();
    page = null;
  }
  return {
    onHide() {
      page?.hideTransient?.();
    },
    onScopeChange() {
      page?.hideTransient?.();
    },
    onTargetChange() {
      leave();
      catalogs.clear();
      activeScope = source = selected = null;
    },
    pending: () => !!page?.pending(),
    disconnect() {
      ctx.connected = false;
      page?.disconnect();
    },
    onShow(state) {
      const targetMachine = state.target?.remote ? state.target.machine : "local";
      const targetSpace =
        state.spaceLayer === "space"
          ? (state.spaceId ?? (state.otherSpace ? "other" : "current"))
          : "user";
      const nextScope = targetMachine + ":" + targetSpace;
      if (activeScope && activeScope !== nextScope) leave();
      activeScope = nextScope;
      source = catalogSource(state);
      const previous = ctx.byId;
      const wasConnected = ctx.connected;
      ctx.machineDefaults = state.machineDefaults;
      ctx.defaultsPending = !!state.busy || !!state.disabled;
      ctx.connected = state.connected;
      ctx.spaceLayer = state.spaceLayer;
      ctx.spaceId = state.spaceId ?? null;
      ctx.target = state.target ?? null;
      ctx.otherSpace = !!state.otherSpace;
      ctx.agentUpdates = source === "here" ? (state.agentUpdates ?? []) : null;
      ctx.byId = state.byId;
      ctx.countsHistory = ["active", "warning"].includes(state.extensionStates?.get("usage"));
      ctx.preferences = Object.fromEntries(state.settings.map(({ id, value }) => [id, value]));
      let reloaded = false;
      if (page && ctx.connected && !ctx.machineDefaults) {
        const changed = state.settings.filter(({ extensionId, id, layer: scope, value }) => {
          if (!managedExtensions.has(extensionId)) return false;
          const before = previous?.get(id);
          return (
            !before ||
            before.layer !== scope ||
            (before.value !== value && JSON.stringify(before.value) !== JSON.stringify(value))
          );
        });
        if (changed.length) {
          reloaded = true;
          page.runtimeChanged(
            changed.map((setting) => setting.extensionId),
            previous,
          );
        }
      }
      if (!page && ctx.connected) {
        page = module.exports({
          ctx,
          host,
          invoke: host.invoke,
          subscribe: host.subscribe,
          unsubscribe: host.unsubscribe,
          open: host.open,
        });
        page.start(selected, catalogs.get(source));
      } else if (page && ctx.connected && !reloaded) {
        if (!wasConnected) page.refresh();
        else page.resumeAuth();
      }
      page?.followHistory();
      page?.followUpdates();
    },
    receive(frame, unwrap) {
      if (!page) return false;
      if (frame.chunk || frame.done) return page.receive(frame);
      const result = unwrap ? unwrap(frame) : frame.result;
      return page.receive(frame.error ? frame : { id: frame.id, result });
    },
    render(state) {
      if (!page) return [];
      ctx.machineDefaults = state.machineDefaults;
      ctx.defaultsPending = !!state.busy || !!state.disabled;
      ctx.connected = state.connected;
      ctx.spaceLayer = state.spaceLayer;
      ctx.spaceId = state.spaceId ?? null;
      ctx.target = state.target ?? null;
      ctx.otherSpace = !!state.otherSpace;
      ctx.byId = state.byId;
      ctx.preferences = Object.fromEntries(state.settings.map(({ id, value }) => [id, value]));
      return page.render(state);
    },
  };
};
