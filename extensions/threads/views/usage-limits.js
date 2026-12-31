function readyProvider(provider) {
  return (
    !!provider?.available &&
    provider.installed !== false &&
    provider.auth?.status !== "unauthenticated"
  );
}

function parseIsoMs(iso) {
  if (!iso || typeof iso !== "string") return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function currentUsageWindow(window, now = Date.now()) {
  const reset = parseIsoMs(window?.resetsAt);
  return reset === null || reset > now;
}

function limitsModel(window, provider, model) {
  if (Array.isArray(window.modelIds) && !window.modelIds.includes(model)) return false;
  if (
    Array.isArray(window.providerIds) &&
    !window.providerIds.includes(String(model).split("/")[0] ?? "")
  )
    return false;
  switch (provider.driver) {
    case "antigravity": {
      const slug = provider.models?.find((entry) => entry.aliases?.includes(model))?.slug ?? model;
      const family = slug.match(/^(gemini|claude|gpt)-/)?.[1];
      const pool = window.id.match(/^(gemini|3p)-/)?.[1];
      return (
        pool === undefined || family === undefined || (pool === "gemini") === (family === "gemini")
      );
    }
    case "claudeAgent": {
      if (!window.id.startsWith("seven_day_")) return true;
      const token = String(model)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_");
      return token.includes(window.id.slice("seven_day_".length));
    }
    case "opencode":
      return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
    default:
      return true;
  }
}

function usageWindowsFor(provider, model, now = Date.now()) {
  if (!readyProvider(provider)) return [];
  return (provider.usageLimits?.windows ?? []).filter(
    (window) =>
      currentUsageWindow(window, now) &&
      (model === undefined || limitsModel(window, provider, model)),
  );
}

function percentUsed(window) {
  const used = Number.isFinite(window.usedPercent) ? window.usedPercent : 0;
  return Math.max(0, Math.min(100, Math.round(used)));
}

function usageTone(percent) {
  return percent >= 100 ? "status-danger" : percent >= 80 ? "status-warning" : null;
}

function exhaustedUsageWindow(provider, now = Date.now(), model) {
  const exhausted = usageWindowsFor(provider, model, now).filter(
    (window) => (window.usedPercent ?? 0) >= 100,
  );
  if (exhausted.length === 0) return null;
  if (model === undefined) return exhausted[0];

  switch (provider?.driver) {
    case "cursor": {
      const api = exhausted.find((w) => w.id === "apiPercentUsed") ?? null;
      const auto = exhausted.find((w) => w.id === "autoPercentUsed") ?? null;
      return /^(auto|default|grok|composer)/.test(model) ? auto && api : api;
    }
    case "codex": {
      const hasPlan = provider.usageLimits.windows.some(
        (w) => currentUsageWindow(w, now) && (w.id === "primary" || w.id === "secondary"),
      );
      return exhausted.find((w) => w.id !== "individual" || !hasPlan) ?? null;
    }
    default:
      return exhausted[0];
  }
}

function resolveModelLabel(providers, selection) {
  if (!selection) return "";
  const provider = providers?.find((p) => p.id === selection.instanceId);
  const model = provider?.models?.find(
    (m) => m.slug === selection.model || m.aliases?.includes(selection.model),
  );
  return model?.name ?? selection.model ?? "";
}

function resolveNewThreadModelSelection({
  defaultSelection,
  explicitSelection,
  fallbackSelection,
  providers,
  now = Date.now(),
}) {
  const selection = explicitSelection ?? defaultSelection ?? null;
  const unchanged = { selection, fallback: null };
  if (explicitSelection || !selection || !fallbackSelection) return unchanged;
  if (
    fallbackSelection.instanceId === selection.instanceId &&
    fallbackSelection.model === selection.model
  ) {
    return unchanged;
  }
  const provider = providers?.find((entry) => entry.id === selection.instanceId);
  const window = exhaustedUsageWindow(provider, now, selection.model);
  const fallback = providers?.find((entry) => entry.id === fallbackSelection.instanceId);
  if (
    !provider ||
    !window ||
    !readyProvider(fallback) ||
    exhaustedUsageWindow(fallback, now, fallbackSelection.model)
  ) {
    return unchanged;
  }
  return {
    selection: fallbackSelection,
    fallback: {
      provider,
      defaultSelection: selection,
      defaultProviderName: provider.name,
      defaultModelName: resolveModelLabel(providers, selection),
      fallbackModelName: resolveModelLabel(providers, fallbackSelection),
      resetsAt: window.resetsAt ?? null,
    },
  };
}

function formatResetTime(iso, nowMs = Date.now()) {
  const ms = parseIsoMs(iso);
  if (ms === null) return null;
  const target = new Date(ms);
  const current = new Date(nowMs);
  const hours = target.getHours();
  const minutes = String(target.getMinutes()).padStart(2, "0");
  const period = hours >= 12 ? "PM" : "AM";
  const h12 = hours % 12 || 12;
  const timeStr = `${h12}:${minutes} ${period}`;
  const sameDay =
    target.getFullYear() === current.getFullYear() &&
    target.getMonth() === current.getMonth() &&
    target.getDate() === current.getDate();
  if (sameDay) return timeStr;
  return `${target.getMonth() + 1}/${target.getDate()} ${timeStr}`;
}

function tokens(count) {
  const units = ["", "K", "M", "B", "T"];
  let size = count;
  let unit = 0;
  while (size >= (unit ? 999.95 : 1000) && unit < units.length - 1) {
    size /= 1000;
    unit++;
  }
  return size.toFixed(1).replace(/\.0$/, "") + units[unit];
}

module.exports = {
  tokens,
  readyProvider,
  currentUsageWindow,
  usageWindowsFor,
  percentUsed,
  usageTone,
  exhaustedUsageWindow,
  resolveNewThreadModelSelection,
  formatResetTime,
};
