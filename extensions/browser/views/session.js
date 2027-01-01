const rpc = require("./rpc");
const browser = require("./browser");
const { isTurned } = require("./browser-size");
const { signIn } = require("./browser-sign-in");

const FALLBACK_ERROR = "Browser request failed. Check the address and try again.";

const hostOf = (url) =>
  url ? url.replace(/^[a-z]+:\/\//i, "").split("/")[0] || "Browser" : "Browser";
const titleOf = (entry) => entry.title || hostOf(entry.url);
const newest = (entries) =>
  entries.toSorted((a, b) =>
    a.updatedAt === b.updatedAt ? 0 : a.updatedAt > b.updatedAt ? -1 : 1,
  )[0];

/** One Browser tab of the panel. `machine` is where its thread runs, when that isn't this one. */
module.exports = function session({ threadId, tab, machine }, call, interrupt, open, setTitle) {
  const invoke = (name, fields = {}) =>
    call("command.invoke", "browser." + name, { threadId, ...fields });

  let stream = call("stream.subscribe", "browser.tabs", { threadId });
  const tabs = new Map();
  let activeTabId = tab.browserTabId ?? null;
  let error = null;
  let opening = null;
  let going = null;
  let resizing = null;
  let detached = false;
  /** An address to open once it is known that no tab has it. */
  let wanted = tab.browserTabId ? null : (tab.url ?? null);

  const known = browser.known.get(threadId + "-" + activeTabId);
  if (known) tabs.set(activeTabId, known);

  const offered = signIn(
    call,
    () => {
      going = invoke("reload", { tabId: activeTabId });
    },
    (reason) => {
      error = reason;
    },
  );

  function bind(entry) {
    activeTabId = entry.tabId;
    tabs.set(entry.tabId, entry);
    setTitle(titleOf(entry));
    if (tab.browserTabId !== entry.tabId) {
      open({
        kind: "browser",
        id: tab.id,
        browserTabId: entry.tabId,
        url: entry.url,
        title: titleOf(entry),
      });
    }
  }

  function openUrl(url) {
    if (detached || opening) return;
    error = null;
    opening = invoke("open", { url, reveal: false });
  }

  function go(url) {
    if (detached) return;
    error = null;
    if (!tabs.has(activeTabId)) return openUrl(url);
    going = invoke("navigate", { tabId: activeTabId, url });
  }

  /** Shows the page at `size` at once, and as it was if the kernel refuses. */
  function resize(size) {
    const entry = tabs.get(activeTabId);
    if (detached || !entry) return;
    error = null;
    tabs.set(entry.tabId, { ...entry, size });
    const { device, width, height } = size ?? {};
    const input = device ? { device, turned: isTurned(size) } : size ? { width, height } : {};
    resizing = {
      id: invoke("resize", { tabId: entry.tabId, ...input }),
      before: resizing ? resizing.before : entry,
    };
  }

  function resized(frame) {
    const { before } = resizing;
    resizing = null;
    if (!frame.error) return changed(frame.result.tab);
    error = rpc.reason(frame.error, FALLBACK_ERROR);
    const entry = tabs.get(before.tabId);
    if (entry) tabs.set(before.tabId, { ...entry, size: before.size });
  }

  function changed(entry) {
    tabs.set(entry.tabId, entry);
    if (!activeTabId) bind(entry);
    else if (entry.tabId === activeTabId) setTitle(titleOf(entry));
  }

  function listed(entries) {
    tabs.clear();
    for (const entry of entries) tabs.set(entry.tabId, entry);
    const active = tabs.get(activeTabId);
    if (active) return setTitle(titleOf(active));
    // The kernel forgets its tabs when it restarts. The panel still knows the address.
    const url = wanted ?? (activeTabId ? tab.url : null);
    wanted = activeTabId = null;
    if (url) openUrl(url);
    else if (tabs.size) bind(newest([...tabs.values()]));
  }

  function hear(frame) {
    if (stream && frame.id === stream) {
      if (!frame.chunk) {
        stream = null;
        if (frame.error && !rpc.interrupted(frame.error)) {
          error = rpc.reason(frame.error, "Browser updates stopped.");
        }
        return true;
      }
      for (const { item } of frame.result) {
        if (item.type === "snapshot") listed(item.tabs ?? []);
        else if (item.type === "updated") changed(item.tab);
        else if (item.type === "closed") {
          tabs.delete(item.tabId);
          if (activeTabId === item.tabId) activeTabId = null;
        }
      }
      return true;
    }
    if (offered.receive(frame)) return true;
    if (resizing && frame.id === resizing.id) {
      resized(frame);
      return true;
    }
    if (frame.id !== opening && frame.id !== going) return false;
    const opened = frame.id === opening;
    if (opened) opening = null;
    else going = null;
    if (frame.error) error = rpc.reason(frame.error, FALLBACK_ERROR);
    else if (opened) bind(frame.result.tab);
    else changed(frame.result.tab);
    return true;
  }

  function receive(frame) {
    const heard = hear(frame);
    const shown = heard && tabs.get(activeTabId);
    if (shown) browser.known.set(threadId + "-" + activeTabId, shown);
    if (shown?.status === "ready") offered.follow(shown.url);
    return heard;
  }

  return {
    threadId,
    tabId: tab.id,
    receive,
    detach() {
      detached = true;
      if (stream) interrupt(stream);
      stream = null;
    },
    render(input) {
      if (input.tab?.browserTabId) activeTabId = input.tab.browserTabId;
      return browser({
        ...input,
        open,
        live: {
          tab: tabs.get(activeTabId) ?? null,
          signIn: offered,
          machine: machine ?? "",
          error,
          clearError() {
            error = null;
          },
          go,
          resize,
        },
      });
    },
  };
};
