const rpc = require("./rpc");
const browser = require("./browser");

const FALLBACK_ERROR = "Browser request failed. Check the address and try again.";

function hostOf(url) {
  if (!url) return "Browser";
  return url.replace(/^[a-z]+:\/\//i, "").split("/")[0] || "Browser";
}

module.exports = function session({ threadId, tab }, call, interrupt, open, setTitle) {
  const invoke = (name, fields = {}) =>
    call("command.invoke", "browser." + name, { threadId, ...fields });

  let stream = call("stream.subscribe", "browser.tabs", { threadId });
  const tabs = new Map();
  let activeTabId = tab.browserTabId ?? null;
  let loaded = false;
  let error = null;
  let pendingOpen = null;
  let pendingNav = null;
  let pendingAction = null;
  const reports = new Set();
  const lastReport = new Map();
  let initialUrl = tab.browserTabId ? null : (tab.url ?? null);
  let detached = false;

  function syncTitle(entry) {
    if (!entry) return;
    const next = entry.title || hostOf(entry.url) || "Browser";
    setTitle(next);
  }

  function bindTab(entry) {
    if (!entry) return;
    activeTabId = entry.tabId;
    tabs.set(entry.tabId, entry);
    syncTitle(entry);
    if (tab.browserTabId !== entry.tabId) {
      open({
        kind: "browser",
        id: tab.id,
        browserTabId: entry.tabId,
        url: entry.url,
        title: entry.title || hostOf(entry.url) || "Browser",
      });
    }
  }

  function currentTab(panelTab) {
    const wanted = panelTab?.browserTabId ?? activeTabId;
    if (wanted && tabs.has(wanted)) return tabs.get(wanted);
    if (activeTabId && tabs.has(activeTabId)) return tabs.get(activeTabId);
    return null;
  }

  function openUrl(url) {
    if (detached || pendingOpen) return;
    error = null;
    pendingOpen = invoke("open", { url, reveal: false });
  }

  function go(url, panelTab) {
    if (detached) return;
    error = null;
    const current = currentTab(panelTab);
    if (!current) {
      openUrl(url);
      return;
    }
    pendingNav = invoke("navigate", { tabId: current.tabId, url });
  }

  function back(panelTab) {
    const current = currentTab(panelTab);
    if (detached || !current || !current.canGoBack) return;
    error = null;
    pendingAction = invoke("back", { tabId: current.tabId });
  }

  function forward(panelTab) {
    const current = currentTab(panelTab);
    if (detached || !current || !current.canGoForward) return;
    error = null;
    pendingAction = invoke("forward", { tabId: current.tabId });
  }

  function reload(panelTab) {
    const current = currentTab(panelTab);
    if (detached || !current || !current.url) return;
    error = null;
    pendingAction = invoke("reload", { tabId: current.tabId });
  }

  function reportState(entry, report) {
    if (detached || !entry || !report?.status) return;
    const revision = Number.isFinite(report.revision)
      ? Math.floor(report.revision)
      : entry.revision;
    if (revision < entry.revision) return;
    const payload = {
      tabId: entry.tabId,
      revision,
      status: report.status,
      ...(typeof report.url === "string" && report.url ? { url: report.url } : {}),
      ...(typeof report.title === "string" && report.title ? { title: report.title } : {}),
      ...(report.status === "error"
        ? {
            error:
              typeof report.error === "string" && report.error
                ? report.error
                : "Could not load page.",
          }
        : { error: null }),
    };
    const key = JSON.stringify(payload);
    if (lastReport.get(entry.tabId) === key) return;
    lastReport.set(entry.tabId, key);
    reports.add(invoke("reportStatus", payload));
  }

  function applyTab(entry) {
    tabs.set(entry.tabId, entry);
    if (!activeTabId) {
      bindTab(entry);
    } else if (entry.tabId === activeTabId) {
      syncTitle(entry);
    }
  }

  function receive(frame) {
    if (stream && frame.id === stream) {
      if (!frame.chunk) {
        stream = null;
        if (frame.error && !rpc.interrupted(frame.error)) {
          error = rpc.reason(frame.error, "Browser updates stopped.");
        }
        return true;
      }
      for (const { item } of frame.result) {
        if (item.type === "snapshot") {
          tabs.clear();
          for (const entry of item.tabs ?? []) tabs.set(entry.tabId, entry);
          loaded = true;
          if (initialUrl) {
            const url = initialUrl;
            initialUrl = null;
            openUrl(url);
          } else if (activeTabId && tabs.has(activeTabId)) {
            syncTitle(tabs.get(activeTabId));
          } else if (!activeTabId && tabs.size > 0) {
            const latest = [...tabs.values()].toSorted((a, b) =>
              a.updatedAt === b.updatedAt ? 0 : a.updatedAt > b.updatedAt ? -1 : 1,
            )[0];
            if (latest) bindTab(latest);
          }
        } else if (item.type === "updated" && item.tab) {
          applyTab(item.tab);
        } else if (item.type === "closed") {
          tabs.delete(item.tabId);
          lastReport.delete(item.tabId);
          if (activeTabId === item.tabId) {
            activeTabId = null;
            const next = tabs.values().next().value;
            if (next) bindTab(next);
            else setTitle("Browser");
          }
        }
      }
      return true;
    }

    if (pendingOpen && frame.id === pendingOpen) {
      pendingOpen = null;
      if (frame.error) {
        error = rpc.reason(frame.error, FALLBACK_ERROR);
      } else if (frame.result?.tab) {
        bindTab(frame.result.tab);
      }
      return true;
    }

    if (pendingNav && frame.id === pendingNav) {
      pendingNav = null;
      if (frame.error) {
        error = rpc.reason(frame.error, FALLBACK_ERROR);
      } else if (frame.result?.tab) {
        applyTab(frame.result.tab);
      }
      return true;
    }

    if (pendingAction && frame.id === pendingAction) {
      pendingAction = null;
      if (frame.error) {
        error = rpc.reason(frame.error, FALLBACK_ERROR);
      } else if (frame.result?.tab) {
        applyTab(frame.result.tab);
      }
      return true;
    }

    if (reports.delete(frame.id)) {
      if (!frame.error && frame.result?.tab) {
        applyTab(frame.result.tab);
      }
      return true;
    }

    return false;
  }

  function detach() {
    detached = true;
    if (stream) {
      interrupt(stream);
      stream = null;
    }
  }

  if (initialUrl) {
    const url = initialUrl;
    initialUrl = null;
    openUrl(url);
  }

  return {
    threadId,
    tabId: tab.id,
    receive,
    detach,
    render(input) {
      if (input.tab?.browserTabId && input.tab.browserTabId !== activeTabId) {
        activeTabId = input.tab.browserTabId;
      }
      const active = currentTab(input.tab);
      return browser({
        ...input,
        open,
        title: setTitle,
        browser: {
          loaded,
          tab: active,
          error,
          busy: !!pendingOpen || !!pendingNav || !!pendingAction,
          clearError() {
            error = null;
          },
          go: (url) => go(url, input.tab),
          back: () => back(input.tab),
          forward: () => forward(input.tab),
          reload: () => reload(input.tab),
          reportState,
        },
      });
    },
  };
};
