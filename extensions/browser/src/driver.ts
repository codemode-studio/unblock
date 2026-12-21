import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Sessions from "./sessions.ts";

const CDP_TIMEOUT_MS = 15_000;
const NAV_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 15_000;
const MAX_CONSOLE_ENTRIES = 50;
const MAX_EVAL_CHARS = 16_384;
const DEFAULT_MAX_ELEMENTS = 80;
const DEFAULT_MAX_TEXT_CHARS = 4_000;
const PROFILE_PREFIX = "unblock-browser-cdp-";

export const SnapshotElement = Schema.Struct({
  ref: Schema.String,
  role: Schema.String,
  tag: Schema.String,
  name: Schema.String,
  value: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  href: Schema.optional(Schema.String),
  checked: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
});
export type SnapshotElement = typeof SnapshotElement.Type;

export const ConsoleEntry = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  at: Schema.String,
});
export type ConsoleEntry = typeof ConsoleEntry.Type;

export const ActionKind = Schema.Literals([
  "click",
  "fill",
  "type",
  "press",
  "select",
  "hover",
  "scroll",
  "wait",
  "back",
  "forward",
  "reload",
]);
export type ActionKind = typeof ActionKind.Type;

export interface PageMetadata {
  readonly url: string;
  readonly title: string;
}

export interface SnapshotResult extends PageMetadata {
  readonly tab: Sessions.BrowserTab;
  readonly elements: ReadonlyArray<SnapshotElement>;
  readonly text: string;
  readonly truncated: boolean;
  readonly consoleErrors: ReadonlyArray<ConsoleEntry>;
}

export interface ActInput {
  readonly action: ActionKind;
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
  readonly waitMs?: number | undefined;
  readonly prepare?:
    | ((tab: Sessions.BrowserTab) => Promise<{ tab: Sessions.BrowserTab; ok: boolean }>)
    | undefined;
}

export interface ActResult extends PageMetadata {
  readonly tab: Sessions.BrowserTab;
  readonly ok: boolean;
}

export interface EvalResult extends PageMetadata {
  readonly tab: Sessions.BrowserTab;
  readonly value: unknown;
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface ScreenshotResult extends PageMetadata {
  readonly tab: Sessions.BrowserTab;
  readonly path: string;
  readonly bytes: number;
}

export interface BrowserDriver {
  readonly snapshot: (
    tab: Sessions.BrowserTab,
    options: {
      readonly maxElements?: number | undefined;
      readonly maxTextChars?: number | undefined;
      readonly includeConsole?: boolean | undefined;
    },
  ) => Effect.Effect<SnapshotResult, Command.Failure>;
  readonly act: (
    tab: Sessions.BrowserTab,
    input: ActInput,
  ) => Effect.Effect<ActResult, Command.Failure>;
  readonly screenshot: (
    tab: Sessions.BrowserTab,
    options: { readonly fullPage?: boolean | undefined },
  ) => Effect.Effect<ScreenshotResult, Command.Failure>;
  readonly evaluate: (
    tab: Sessions.BrowserTab,
    expression: string,
  ) => Effect.Effect<EvalResult, Command.Failure>;
  readonly markReload: (threadId: string, tabId: string) => void;
  readonly closeTab: (threadId: string, tabId: string) => Effect.Effect<void>;
}

const fail = (reason: string) => new Command.Failure({ reason });

class NavigationError extends Error {}

const hasExited = (child: NodeChildProcess.ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const waitWithTimeout = async (
  promise: Promise<void>,
  ms: number,
  message: string,
): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => reject(new NavigationError(message)), ms);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

const isFile = (candidate: string): boolean => {
  try {
    return NodeFS.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

export const findChromium = (): string | null => {
  const override = process.env.UNBLOCK_CHROMIUM?.trim();
  if (override && isFile(override)) return override;
  const candidates = [
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  const home = process.env.HOME;
  if (home) {
    const pwDir = NodePath.join(home, ".cache", "ms-playwright");
    try {
      for (const entry of NodeFS.readdirSync(pwDir)) {
        if (!entry.startsWith("chromium-")) continue;
        for (const sub of [
          "chrome-linux/chrome",
          "chrome-linux64/chrome",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
        ]) {
          const full = NodePath.join(pwDir, entry, sub);
          if (isFile(full)) return full;
        }
      }
    } catch {
      // Playwright cache absent
    }
  }
  return null;
};

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

class CdpConnection {
  private readonly ws: WebSocket;
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly userDataDir: string;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Set<(message: CdpMessage) => void>();
  private closed = false;

  constructor(ws: WebSocket, child: NodeChildProcess.ChildProcess, userDataDir: string) {
    this.ws = ws;
    this.child = child;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let parsed: CdpMessage;
      try {
        parsed = JSON.parse(raw) as CdpMessage;
      } catch {
        return;
      }
      if (typeof parsed.id === "number") {
        const entry = this.pending.get(parsed.id);
        if (!entry) return;
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        if (parsed.error) {
          entry.reject(new Error(parsed.error.message ?? "CDP command failed."));
        } else {
          entry.resolve(parsed.result ?? {});
        }
        return;
      }
      for (const listener of this.listeners) {
        listener(parsed);
      }
    });

    const handleClose = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error(reason);
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      this.listeners.clear();
    };

    ws.addEventListener("close", () => handleClose("Chromium CDP connection closed."));
    ws.addEventListener("error", () => handleClose("Chromium CDP connection errored."));
    child.once("exit", () => handleClose("Chromium process exited."));
  }

  get isClosed(): boolean {
    return this.closed || this.ws.readyState >= WebSocket.CLOSING;
  }

  onEvent(listener: (message: CdpMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs: number = CDP_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (this.isClosed) {
      return Promise.reject(new Error("Chromium session is closed."));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser timed out waiting for ${method}.`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        const payload: Record<string, unknown> = { id, method, params };
        if (sessionId !== undefined) payload.sessionId = sessionId;
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      const err = new Error("Browser driver shut down.");
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      this.listeners.clear();
    }
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
    const cleanupDir = () => {
      try {
        NodeFS.rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    };
    if (hasExited(this.child)) {
      cleanupDir();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killer);
        clearTimeout(giveUp);
        cleanupDir();
        resolve();
      };
      this.child.once("exit", finish);
      const killer = setTimeout(() => {
        if (!hasExited(this.child)) {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, 1_000);
      killer.unref();
      const giveUp = setTimeout(finish, 3_000);
      giveUp.unref();
      if (!hasExited(this.child) && !this.child.killed) {
        try {
          this.child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    });
  }
}

const launchChromium = (): Promise<CdpConnection> =>
  new Promise((resolve, reject) => {
    const bin = findChromium();
    if (bin === null) {
      reject(
        new Error("Chromium or Chrome was not found. Install chromium or set UNBLOCK_CHROMIUM."),
      );
      return;
    }
    const suffix = `${process.pid}-${Date.now()}-${NodeCrypto.randomBytes(4).toString("hex")}`;
    const userDataDir = NodePath.join(NodeOS.tmpdir(), `${PROFILE_PREFIX}${suffix}`);
    try {
      NodeFS.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    const args = [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-extensions",
      "--disable-file-system",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--password-store=basic",
      "--use-mock-keychain",
      "--mute-audio",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];
    if (process.env.UNBLOCK_CHROMIUM_NO_SANDBOX === "1") {
      args.unshift("--no-sandbox");
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: userDataDir,
      XDG_CACHE_HOME: userDataDir,
      CHROMIUM_USER_FLAGS: "",
    };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;

    const child = NodeChildProcess.spawn(bin, args, {
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });

    let settled = false;
    const stderrLines: Array<string> = [];
    const removeDir = () => {
      try {
        NodeFS.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };
    const cleanupOnFail = () => {
      if (!hasExited(child) && child.pid !== undefined) {
        let removed = false;
        const finishCleanup = () => {
          if (removed) return;
          removed = true;
          clearTimeout(fallback);
          removeDir();
        };
        const fallback = setTimeout(finishCleanup, 1_500);
        fallback.unref();
        child.once("exit", finishCleanup);
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      } else {
        removeDir();
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupOnFail();
      reject(new Error("Timed out starting headless Chromium."));
    }, LAUNCH_TIMEOUT_MS);
    timer.unref();

    const failLaunch = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupOnFail();
      reject(new Error(message));
    };

    child.once("error", (error) => failLaunch(`Failed to spawn Chromium: ${error.message}`));
    child.once("exit", (code, signal) => {
      const detail = stderrLines.slice(-4).join(" ").trim();
      failLaunch(
        `Chromium exited before DevTools was ready (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`,
      );
    });

    const rl = NodeReadline.createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      if (stderrLines.length < 20) stderrLines.push(line);
      const marker = "DevTools listening on ";
      const idx = line.indexOf(marker);
      if (idx < 0 || settled) return;
      const wsUrl = line.slice(idx + marker.length).trim();
      rl.close();
      child.stderr.resume();
      const ws = new WebSocket(wsUrl);
      ws.addEventListener("open", () => {
        if (settled) {
          ws.close();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(new CdpConnection(ws, child, userDataDir));
      });
      ws.addEventListener("error", () => {
        failLaunch("Could not connect to Chromium DevTools WebSocket.");
      });
    });
  });

const ensureHttpUrl = (raw: string): string => {
  const parsed = URL.parse(raw);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error(
      `Browser navigated to unsupported URL "${raw}". Only http and https pages are allowed.`,
    );
  }
  return parsed.href;
};

interface PageHandle {
  readonly threadId: string;
  readonly tabId: string;
  readonly targetId: string;
  readonly sessionId: string;
  mainFrameId: string;
  lastRevision: number;
  lastUrl: string | null;
  readonly consoleEntries: Array<ConsoleEntry>;
  unsubscribe: () => void;
}

const KEY_DEFS: Record<
  string,
  { readonly key: string; readonly code: string; readonly keyCode: number; readonly text?: string }
> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const snapshotExpression = (maxElements: number, maxTextChars: number): string => `(() => {
  const INTERACTIVE = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "textarea",
    "select",
    "summary",
    "[role=button]",
    "[role=link]",
    "[role=textbox]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=combobox]",
    "[role=option]",
    "[contenteditable=true]",
    "[contenteditable='']"
  ].join(",");
  const refs = new Map();
  window.__unblockRefs = refs;
  const clean = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();
  const labelFor = (el) => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const labelledBy = clean(el.getAttribute("aria-labelledby"));
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => clean(document.getElementById(id)?.textContent)).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) {
        const t = clean(lbl.textContent);
        if (t) return t;
      }
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const t = clean(parentLabel.textContent);
      if (t) return t;
    }
    const text = clean(el.innerText || el.textContent);
    if (text) return text.slice(0, 120);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "");
  };
  const roleOf = (el) => {
    const explicit = clean(el.getAttribute("role"));
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return tag;
  };
  const visible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const elements = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    if (elements.length >= ${maxElements}) break;
    if (seen.has(el) || !visible(el)) continue;
    seen.add(el);
    const ref = "e" + (elements.length + 1);
    refs.set(ref, el);
    const tag = el.tagName.toLowerCase();
    const item = {
      ref,
      role: roleOf(el),
      tag,
      name: labelFor(el).slice(0, 120),
    };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        item.checked = Boolean(el.checked);
      } else if (type === "password") {
        item.value = el.value ? "•••" : "";
      } else {
        item.value = String(el.value ?? "").slice(0, 200);
      }
      const placeholder = clean(el.getAttribute("placeholder"));
      if (placeholder) item.placeholder = placeholder.slice(0, 120);
    }
    if (tag === "a") {
      const href = el.href;
      if (href && (href.startsWith("http://") || href.startsWith("https://"))) {
        item.href = href.slice(0, 300);
      }
    }
    if (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true") {
      item.disabled = true;
    }
    elements.push(item);
  }
  const rawText = (document.body?.innerText ?? "").replace(/\\n{3,}/g, "\\n\\n").trim();
  const limit = ${maxTextChars};
  const truncated = rawText.length > limit;
  const text = truncated ? rawText.slice(0, limit) : rawText;
  return {
    url: location.href,
    title: document.title || "",
    elements,
    text,
    truncated,
  };
})()`;

const resolveTargetExpression = (
  ref: string | undefined,
  selector: string | undefined,
  extraBody: string,
): string => `(() => {
  const refKey = ${JSON.stringify(ref ? ref.replace(/^@/, "") : null)};
  const selector = ${JSON.stringify(selector ?? null)};
  let el = null;
  if (refKey) {
    el = window.__unblockRefs?.get(refKey) ?? null;
    if (!el || !el.isConnected) {
      return { error: "Element ref @" + refKey + " is no longer on the page. Run browser.snapshot again." };
    }
  } else if (selector) {
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return { error: "Invalid CSS selector: " + String(e && e.message || e) };
    }
    if (!el) {
      return { error: "No element matched selector: " + selector };
    }
  } else {
    return { error: "Pass ref (from browser.snapshot) or selector." };
  }
  ${extraBody}
})()`;

const sanitizeFilePart = (raw: string): string =>
  raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "tab";

const keyOf = (threadId: string, tabId: string): string => `${threadId}\0${tabId}`;

export interface CdpDriverOptions {
  readonly capturesDir: string;
  readonly navTimeoutMs?: number | undefined;
  readonly resolveTab?:
    | ((threadId: string, tabId: string) => Promise<Sessions.BrowserTab | null>)
    | undefined;
  readonly onSynced?:
    | ((tab: Sessions.BrowserTab, meta: PageMetadata) => Promise<Sessions.BrowserTab>)
    | undefined;
  readonly onNavigationError?:
    | ((tab: Sessions.BrowserTab, reason: string) => Promise<void>)
    | undefined;
}

export const makeCdpDriver = (
  config: string | CdpDriverOptions,
): Effect.Effect<BrowserDriver, never, Scope.Scope> =>
  Effect.gen(function* () {
    const capturesDir = typeof config === "string" ? config : config.capturesDir;
    const navTimeoutMs =
      typeof config === "string" ? NAV_TIMEOUT_MS : (config.navTimeoutMs ?? NAV_TIMEOUT_MS);
    const resolveTab = typeof config === "string" ? undefined : config.resolveTab;
    const onSynced = typeof config === "string" ? undefined : config.onSynced;
    const onNavigationError = typeof config === "string" ? undefined : config.onNavigationError;
    let conn: CdpConnection | null = null;
    let launching: Promise<CdpConnection> | null = null;
    let disposed = false;
    const contexts = new Map<string, string>();
    const creatingContexts = new Map<string, Promise<string>>();
    const pages = new Map<string, PageHandle>();
    const creatingPages = new Map<string, Promise<PageHandle>>();
    const tabQueues = new Map<string, Promise<void>>();
    const tabGen = new Map<string, number>();
    const pendingReloads = new Set<string>();

    const isStale = (key: string, gen: number): boolean =>
      disposed || (tabGen.get(key) ?? 0) !== gen;

    const resetState = () => {
      for (const page of pages.values()) {
        page.unsubscribe();
      }
      pages.clear();
      creatingPages.clear();
      contexts.clear();
      creatingContexts.clear();
      pendingReloads.clear();
    };

    const getConnection = async (): Promise<CdpConnection> => {
      if (disposed) throw new Error("Browser extension is shutting down.");
      if (conn !== null && !conn.isClosed) return conn;
      if (conn !== null && conn.isClosed) {
        const stale = conn;
        conn = null;
        resetState();
        await stale.close();
      }
      if (launching === null) {
        launching = launchChromium()
          .then(async (created) => {
            if (disposed) {
              await created.close();
              throw new Error("Browser extension is shutting down.");
            }
            conn = created;
            launching = null;
            return created;
          })
          .catch((error) => {
            launching = null;
            throw error;
          });
      }
      return launching;
    };

    const getOrCreateContext = (cdp: CdpConnection, threadId: string): Promise<string> => {
      const existing = contexts.get(threadId);
      if (existing !== undefined) return Promise.resolve(existing);
      const pending = creatingContexts.get(threadId);
      if (pending !== undefined) return pending;
      const created = cdp
        .send("Target.createBrowserContext", { disposeOnDetach: true })
        .then((res) => {
          const browserContextId = String(res.browserContextId ?? "");
          if (!browserContextId) throw new Error("Failed to create isolated browser context.");
          contexts.set(threadId, browserContextId);
          return browserContextId;
        })
        .finally(() => {
          creatingContexts.delete(threadId);
        });
      creatingContexts.set(threadId, created);
      return created;
    };

    const getOrCreatePage = (
      cdp: CdpConnection,
      tab: Sessions.BrowserTab,
      gen: number,
    ): Promise<PageHandle> => {
      const key = keyOf(tab.threadId, tab.tabId);
      const existing = pages.get(key);
      if (existing !== undefined) return Promise.resolve(existing);
      const pending = creatingPages.get(key);
      if (pending !== undefined) return pending;

      const created = (async (): Promise<PageHandle> => {
        const browserContextId = await getOrCreateContext(cdp, tab.threadId);
        if (isStale(key, gen)) {
          throw new Error("Browser tab was closed.");
        }
        const target = await cdp.send("Target.createTarget", {
          url: "about:blank",
          browserContextId,
        });
        const targetId = String(target.targetId ?? "");
        if (!targetId) throw new Error("Failed to create browser tab target.");

        if (isStale(key, gen)) {
          try {
            await cdp.send("Target.closeTarget", { targetId });
          } catch {
            // ignore
          }
          throw new Error("Browser tab was closed.");
        }

        const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        const sessionId = String(attached.sessionId ?? "");
        if (!sessionId) throw new Error("Failed to attach to browser tab target.");

        const [, , , , frameTree] = await Promise.all([
          cdp.send("Page.enable", {}, sessionId),
          cdp.send("Runtime.enable", {}, sessionId),
          cdp.send("Log.enable", {}, sessionId),
          cdp.send(
            "Emulation.setDeviceMetricsOverride",
            { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
            sessionId,
          ),
          cdp.send("Page.getFrameTree", {}, sessionId).catch(() => ({})),
        ]);
        const mainFrameId = String(
          (
            (frameTree as Record<string, unknown>).frameTree as
              | { frame?: { id?: string } }
              | undefined
          )?.frame?.id ?? "",
        );

        const consoleEntries: Array<ConsoleEntry> = [];
        const pushConsole = (level: string, text: string) => {
          const trimmed = text.trim().slice(0, 500);
          if (!trimmed) return;
          consoleEntries.push({ level, text: trimmed, at: new Date().toISOString() });
          if (consoleEntries.length > MAX_CONSOLE_ENTRIES) {
            consoleEntries.splice(0, consoleEntries.length - MAX_CONSOLE_ENTRIES);
          }
        };

        const unsubscribe = cdp.onEvent((msg) => {
          if (msg.sessionId !== sessionId) return;
          if (msg.method === "Runtime.consoleAPICalled") {
            const type = String(msg.params?.type ?? "log");
            const args = Array.isArray(msg.params?.args) ? msg.params.args : [];
            const text = args
              .map((arg) => {
                const rec = arg as Record<string, unknown>;
                if (typeof rec.value === "string") return rec.value;
                if (rec.value !== undefined) return JSON.stringify(rec.value);
                return String(rec.description ?? rec.type ?? "");
              })
              .join(" ");
            pushConsole(type, text);
          } else if (msg.method === "Runtime.exceptionThrown") {
            const details = msg.params?.exceptionDetails as Record<string, unknown> | undefined;
            const exception = details?.exception as Record<string, unknown> | undefined;
            const text = String(exception?.description ?? details?.text ?? "Uncaught exception");
            pushConsole("error", text);
          } else if (msg.method === "Log.entryAdded") {
            const entry = msg.params?.entry as Record<string, unknown> | undefined;
            const level = String(entry?.level ?? "info");
            const text = String(entry?.text ?? "");
            pushConsole(level, text);
          }
        });

        if (isStale(key, gen)) {
          unsubscribe();
          try {
            await cdp.send("Target.closeTarget", { targetId });
          } catch {
            // ignore
          }
          throw new Error("Browser tab was closed.");
        }

        const handle: PageHandle = {
          threadId: tab.threadId,
          tabId: tab.tabId,
          targetId,
          sessionId,
          mainFrameId,
          lastRevision: -1,
          lastUrl: null,
          consoleEntries,
          unsubscribe,
        };
        pages.set(key, handle);
        return handle;
      })().finally(() => {
        creatingPages.delete(key);
      });

      creatingPages.set(key, created);
      return created;
    };

    const navigateAndWait = async (
      cdp: CdpConnection,
      page: PageHandle,
      url: string,
    ): Promise<boolean> => {
      ensureHttpUrl(url);
      let sawStart = false;
      let loadedResolve: (() => void) | null = null;
      const loaded = new Promise<void>((resolve) => {
        loadedResolve = resolve;
      });
      let withinDocResolve: (() => void) | null = null;
      const withinDoc = new Promise<void>((resolve) => {
        withinDocResolve = resolve;
      });
      const off = cdp.onEvent((msg) => {
        if (msg.sessionId !== page.sessionId) return;
        const eventFrameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : "";
        const isMain = !page.mainFrameId || !eventFrameId || eventFrameId === page.mainFrameId;
        if (msg.method === "Page.frameStartedLoading" && isMain) {
          sawStart = true;
        }
        if (
          msg.method === "Page.loadEventFired" ||
          (sawStart && msg.method === "Page.frameStoppedLoading" && isMain)
        ) {
          loadedResolve?.();
          withinDocResolve?.();
        }
        if (msg.method === "Page.navigatedWithinDocument" && isMain) {
          withinDocResolve?.();
        }
      });
      try {
        const nav = await cdp.send("Page.navigate", { url }, page.sessionId, navTimeoutMs);
        if (!page.mainFrameId && typeof nav.frameId === "string" && nav.frameId.length > 0) {
          page.mainFrameId = nav.frameId;
        }
        if (typeof nav.errorText === "string" && nav.errorText.length > 0) {
          page.lastUrl = null;
          throw new NavigationError(`Navigation failed: ${nav.errorText}`);
        }
        const didDocumentLoad = typeof nav.loaderId === "string" && nav.loaderId.length > 0;
        if (didDocumentLoad) {
          await waitWithTimeout(loaded, navTimeoutMs, "Navigation timed out.");
        } else if (sawStart || (page.lastUrl !== null && page.lastUrl !== url)) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          try {
            await Promise.race([
              withinDoc,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.min(500, navTimeoutMs));
                timer.unref();
              }),
            ]);
          } finally {
            if (timer !== null) clearTimeout(timer);
          }
        }
        return didDocumentLoad;
      } finally {
        off();
      }
    };

    const reloadAndWait = async (cdp: CdpConnection, page: PageHandle): Promise<void> => {
      let sawStart = false;
      let loadedResolve: (() => void) | null = null;
      const loaded = new Promise<void>((resolve) => {
        loadedResolve = resolve;
      });
      const off = cdp.onEvent((msg) => {
        if (msg.sessionId !== page.sessionId) return;
        const eventFrameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : "";
        const isMain = !page.mainFrameId || !eventFrameId || eventFrameId === page.mainFrameId;
        if (msg.method === "Page.frameStartedLoading" && isMain) {
          sawStart = true;
        }
        if (
          msg.method === "Page.loadEventFired" ||
          (sawStart && msg.method === "Page.frameStoppedLoading" && isMain)
        ) {
          loadedResolve?.();
        }
      });
      try {
        await cdp.send("Page.reload", {}, page.sessionId, navTimeoutMs);
        await waitWithTimeout(loaded, navTimeoutMs, "Reload timed out.");
      } finally {
        off();
      }
    };

    const readMeta = async (cdp: CdpConnection, page: PageHandle): Promise<PageMetadata> => {
      const res = await cdp.send(
        "Runtime.evaluate",
        {
          expression:
            "({ url: location.href, title: document.title || '', text: location.href.startsWith('chrome-error://') ? (document.body?.innerText || '').slice(0, 300) : '' })",
          returnByValue: true,
        },
        page.sessionId,
      );
      const val = (
        res.result as { value?: { url?: string; title?: string; text?: string } } | undefined
      )?.value;
      const rawUrl = String(val?.url ?? "");
      if (rawUrl.startsWith("chrome-error://")) {
        page.lastUrl = null;
        const errMatch = /\bERR_[A-Z0-9_]+\b/.exec(String(val?.text ?? ""));
        throw new NavigationError(
          errMatch
            ? `Navigation failed: net::${errMatch[0]}`
            : "Navigation failed: page failed to load.",
        );
      }
      let url: string;
      try {
        url = ensureHttpUrl(rawUrl);
      } catch (error) {
        page.lastUrl = null;
        throw error;
      }
      const title = String(val?.title ?? "").slice(0, Sessions.MAX_TITLE_LENGTH);
      page.lastUrl = url;
      return { url, title };
    };

    const withPage = <A extends PageMetadata>(
      initialTab: Sessions.BrowserTab,
      fn: (cdp: CdpConnection, page: PageHandle, tab: Sessions.BrowserTab) => Promise<A>,
      prepare?: (tab: Sessions.BrowserTab) => Promise<Sessions.BrowserTab>,
      forceReload = false,
    ): Effect.Effect<A & { readonly tab: Sessions.BrowserTab }, Command.Failure> =>
      Effect.tryPromise({
        try: async () => {
          if (disposed) throw new Error("Browser extension is shutting down.");
          const key = keyOf(initialTab.threadId, initialTab.tabId);
          const gen = tabGen.get(key) ?? 0;

          const run = async (): Promise<A & { readonly tab: Sessions.BrowserTab }> => {
            if (isStale(key, gen)) throw new Error("Browser tab was closed.");
            const cdp = await getConnection();
            if (isStale(key, gen)) throw new Error("Browser tab was closed.");
            let tab = resolveTab
              ? await resolveTab(initialTab.threadId, initialTab.tabId)
              : initialTab;
            if (tab === null || isStale(key, gen)) {
              throw new Error("Browser tab was closed.");
            }
            if (prepare) {
              tab = await prepare(tab);
              if (isStale(key, gen)) throw new Error("Browser tab was closed.");
            }
            if (tab.url === null) {
              throw new Error("Browser tab has no URL yet. Call browser.open with a url first.");
            }
            const page = await getOrCreatePage(cdp, tab, gen);
            if (pages.get(key) !== page || isStale(key, gen)) {
              throw new Error("Browser tab was closed.");
            }
            const hadPendingReload = pendingReloads.delete(key);
            const wantReload = forceReload || hadPendingReload;
            let syncingNavigation = false;
            try {
              if (page.lastRevision !== tab.revision || page.lastUrl !== tab.url || wantReload) {
                syncingNavigation = true;
                if (
                  page.lastUrl === tab.url &&
                  (page.lastRevision !== tab.revision || wantReload)
                ) {
                  await reloadAndWait(cdp, page);
                } else {
                  const loadedDocument = await navigateAndWait(cdp, page, tab.url);
                  if (wantReload && !loadedDocument) {
                    await reloadAndWait(cdp, page);
                  }
                }
                const loadedMeta = await readMeta(cdp, page);
                page.lastRevision = tab.revision;
                page.lastUrl = loadedMeta.url;
                syncingNavigation = false;
              }
              const result = await fn(cdp, page, tab);
              if (isStale(key, gen)) throw new Error("Browser tab was closed.");
              const synced = onSynced
                ? await onSynced(tab, { url: result.url, title: result.title })
                : tab;
              return { ...result, tab: synced };
            } catch (error) {
              if (syncingNavigation || error instanceof NavigationError) {
                page.lastUrl = null;
                const reason = error instanceof Error ? error.message : String(error);
                if (onNavigationError && !isStale(key, gen)) {
                  await onNavigationError(tab, reason).catch(() => undefined);
                }
              }
              throw error;
            }
          };

          const prev = tabQueues.get(key) ?? Promise.resolve();
          const next = prev.then(run, run);
          const tail = next.then(
            () => undefined,
            () => undefined,
          );
          tabQueues.set(key, tail);
          void tail.finally(() => {
            if (tabQueues.get(key) === tail) tabQueues.delete(key);
          });
          return next;
        },
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      });

    const evalValue = async (
      cdp: CdpConnection,
      page: PageHandle,
      expression: string,
    ): Promise<unknown> => {
      const res = await cdp.send(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        page.sessionId,
      );
      if (res.exceptionDetails) {
        const details = res.exceptionDetails as Record<string, unknown>;
        const exception = details.exception as Record<string, unknown> | undefined;
        throw new Error(String(exception?.description ?? details.text ?? "Page script failed."));
      }
      return (res.result as { value?: unknown } | undefined)?.value;
    };

    const beginSettle = (cdp: CdpConnection, page: PageHandle) => {
      let sawNav = false;
      let loadedResolve: (() => void) | null = null;
      const loaded = new Promise<void>((resolve) => {
        loadedResolve = resolve;
      });
      const off = cdp.onEvent((msg) => {
        if (msg.sessionId !== page.sessionId) return;
        const eventFrameId = typeof msg.params?.frameId === "string" ? msg.params.frameId : "";
        const isMain = !page.mainFrameId || !eventFrameId || eventFrameId === page.mainFrameId;
        if (msg.method === "Page.frameStartedLoading" && isMain) {
          sawNav = true;
        }
        if (
          msg.method === "Page.loadEventFired" ||
          (sawNav && msg.method === "Page.frameStoppedLoading" && isMain)
        ) {
          loadedResolve?.();
        }
      });
      return {
        wait: async (ms = 120): Promise<void> => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, ms);
            t.unref();
          });
          if (sawNav) {
            await waitWithTimeout(loaded, navTimeoutMs, "Navigation timed out.");
          }
        },
        dispose: off,
      };
    };

    const driver: BrowserDriver = {
      snapshot: (tab, options) =>
        withPage(tab, async (cdp, page) => {
          const maxElements = options.maxElements ?? DEFAULT_MAX_ELEMENTS;
          const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
          const raw = (await evalValue(
            cdp,
            page,
            snapshotExpression(maxElements, maxTextChars),
          )) as {
            url: string;
            title: string;
            elements: Array<SnapshotElement>;
            text: string;
            truncated: boolean;
          };
          const rawUrl = String(raw.url ?? "");
          if (rawUrl.startsWith("chrome-error://")) {
            page.lastUrl = null;
            const errMatch = /\bERR_[A-Z0-9_]+\b/.exec(String(raw.text ?? ""));
            throw new NavigationError(
              errMatch
                ? `Navigation failed: net::${errMatch[0]}`
                : "Navigation failed: page failed to load.",
            );
          }
          let url: string;
          try {
            url = ensureHttpUrl(rawUrl);
          } catch (error) {
            page.lastUrl = null;
            throw error;
          }
          page.lastUrl = url;
          const consoleErrors = options.includeConsole
            ? [...page.consoleEntries]
            : page.consoleEntries.filter(
                (entry) => entry.level === "error" || entry.level === "warning",
              );
          return {
            url,
            title: raw.title.slice(0, Sessions.MAX_TITLE_LENGTH),
            elements: raw.elements,
            text: raw.text,
            truncated: raw.truncated,
            consoleErrors,
          };
        }),

      act: (tab, input) => {
        let actionOk = true;
        return withPage(
          tab,
          async (cdp, page) => {
            switch (input.action) {
              case "back":
              case "forward":
              case "reload":
                return { ...(await readMeta(cdp, page)), ok: actionOk };

              case "click":
              case "hover": {
                const coords = (await evalValue(
                  cdp,
                  page,
                  resolveTargetExpression(
                    input.ref,
                    input.selector,
                    `el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                     const r = el.getBoundingClientRect();
                     if (r.width === 0 || r.height === 0) return { error: "Target element is not visible." };
                     return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`,
                  ),
                )) as { error?: string; x?: number; y?: number };
                if (coords.error) throw new Error(coords.error);
                const x = coords.x ?? 0;
                const y = coords.y ?? 0;
                await cdp.send(
                  "Input.dispatchMouseEvent",
                  { type: "mouseMoved", x, y },
                  page.sessionId,
                );
                if (input.action === "click") {
                  const settle = beginSettle(cdp, page);
                  try {
                    await cdp.send(
                      "Input.dispatchMouseEvent",
                      { type: "mousePressed", x, y, button: "left", clickCount: 1 },
                      page.sessionId,
                    );
                    await cdp.send(
                      "Input.dispatchMouseEvent",
                      { type: "mouseReleased", x, y, button: "left", clickCount: 1 },
                      page.sessionId,
                    );
                    await settle.wait();
                  } finally {
                    settle.dispose();
                  }
                }
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "fill": {
                const text = input.value ?? "";
                const res = (await evalValue(
                  cdp,
                  page,
                  resolveTargetExpression(
                    input.ref,
                    input.selector,
                    `if (el.disabled || el.readOnly || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true") {
                       return { error: "Target element is disabled or read-only." };
                     }
                     el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                     el.focus();
                     const nextValue = ${JSON.stringify(text)};
                     const tag = el.tagName.toLowerCase();
                     if (tag === "input" || tag === "textarea") {
                       const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                       const desc = Object.getOwnPropertyDescriptor(proto, "value");
                       if (desc && desc.set) desc.set.call(el, nextValue);
                       else el.value = nextValue;
                       el.dispatchEvent(new Event("input", { bubbles: true }));
                       el.dispatchEvent(new Event("change", { bubbles: true }));
                       return { ok: true };
                     }
                     if (el.isContentEditable) {
                       el.textContent = nextValue;
                       el.dispatchEvent(new Event("input", { bubbles: true }));
                       return { ok: true };
                     }
                     return { error: "Target element is not fillable." };`,
                  ),
                )) as { error?: string };
                if (res?.error) throw new Error(res.error);
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "type": {
                const text = input.value ?? "";
                if (input.ref || input.selector) {
                  const focused = (await evalValue(
                    cdp,
                    page,
                    resolveTargetExpression(
                      input.ref,
                      input.selector,
                      `if (el.disabled || el.readOnly || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-readonly") === "true") {
                         return { error: "Target element is disabled or read-only." };
                       }
                       el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
                       el.focus();
                       if (document.activeElement !== el && !el.contains(document.activeElement)) {
                         return { error: "Target element could not be focused." };
                       }
                       return { ok: true };`,
                    ),
                  )) as { error?: string };
                  if (focused?.error) throw new Error(focused.error);
                }
                if (text.length > 0) {
                  await cdp.send("Input.insertText", { text }, page.sessionId);
                }
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "select": {
                const wanted = input.value ?? "";
                const res = (await evalValue(
                  cdp,
                  page,
                  resolveTargetExpression(
                    input.ref,
                    input.selector,
                    `if (el.tagName.toLowerCase() !== "select") return { error: "Target element is not a <select>." };
                     if (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true") {
                       return { error: "Target element is disabled." };
                     }
                     const wanted = ${JSON.stringify(wanted)};
                     const opt = Array.from(el.options).find((o) => o.value === wanted || o.text.trim() === wanted);
                     if (!opt) return { error: "Option not found: " + wanted };
                     if (opt.disabled || opt.matches?.(":disabled")) {
                       return { error: "Option is disabled: " + wanted };
                     }
                     el.selectedIndex = opt.index;
                     el.dispatchEvent(new Event("input", { bubbles: true }));
                     el.dispatchEvent(new Event("change", { bubbles: true }));
                     return { ok: true };`,
                  ),
                )) as { error?: string };
                if (res?.error) throw new Error(res.error);
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "press": {
                const keyName = input.key?.trim();
                if (!keyName) throw new Error("Pass key (for example Enter, Escape, Tab, or a).");
                if (input.ref || input.selector) {
                  const focused = (await evalValue(
                    cdp,
                    page,
                    resolveTargetExpression(
                      input.ref,
                      input.selector,
                      `if (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true") {
                         return { error: "Target element is disabled." };
                       }
                       el.focus();
                       if (document.activeElement !== el && !el.contains(document.activeElement)) {
                         return { error: "Target element could not be focused." };
                       }
                       return { ok: true };`,
                    ),
                  )) as { error?: string };
                  if (focused?.error) throw new Error(focused.error);
                }
                const def = KEY_DEFS[keyName] ?? {
                  key: keyName,
                  code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName,
                  keyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0,
                  ...(keyName.length === 1 ? { text: keyName } : {}),
                };
                const settle = beginSettle(cdp, page);
                try {
                  await cdp.send(
                    "Input.dispatchKeyEvent",
                    {
                      type: def.text ? "keyDown" : "rawKeyDown",
                      key: def.key,
                      code: def.code,
                      windowsVirtualKeyCode: def.keyCode,
                      ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
                    },
                    page.sessionId,
                  );
                  await cdp.send(
                    "Input.dispatchKeyEvent",
                    {
                      type: "keyUp",
                      key: def.key,
                      code: def.code,
                      windowsVirtualKeyCode: def.keyCode,
                    },
                    page.sessionId,
                  );
                  await settle.wait();
                } finally {
                  settle.dispose();
                }
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "scroll": {
                const dy = input.deltaY ?? 500;
                if (input.ref || input.selector) {
                  const res = (await evalValue(
                    cdp,
                    page,
                    resolveTargetExpression(
                      input.ref,
                      input.selector,
                      `el.scrollBy(0, ${Number.isFinite(dy) ? dy : 500}); return { ok: true };`,
                    ),
                  )) as { error?: string };
                  if (res?.error) throw new Error(res.error);
                } else {
                  await evalValue(
                    cdp,
                    page,
                    `window.scrollBy(0, ${Number.isFinite(dy) ? dy : 500});`,
                  );
                }
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }

              case "wait": {
                const limit = input.waitMs ?? (input.selector ? 5_000 : 500);
                if (input.selector) {
                  const selector = input.selector;
                  const deadline = Date.now() + limit;
                  const waitForSelector = async (): Promise<void> => {
                    const found = await evalValue(
                      cdp,
                      page,
                      `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
                    );
                    if (found === true) return;
                    if (Date.now() >= deadline) {
                      throw new Error(`Timed out waiting for selector: ${selector}`);
                    }
                    await new Promise<void>((resolve) => {
                      const t = setTimeout(resolve, 100);
                      t.unref();
                    });
                    return waitForSelector();
                  };
                  await waitForSelector();
                } else if (limit > 0) {
                  await new Promise<void>((resolve) => {
                    const t = setTimeout(resolve, limit);
                    t.unref();
                  });
                }
                return { ...(await readMeta(cdp, page)), ok: actionOk };
              }
            }
          },
          input.prepare
            ? async (currentTab) => {
                const prepared = await input.prepare!(currentTab);
                actionOk = prepared.ok;
                return prepared.tab;
              }
            : undefined,
          input.action === "reload",
        );
      },

      screenshot: (tab, options) =>
        withPage(tab, async (cdp, page) => {
          const meta = await readMeta(cdp, page);
          const res = await cdp.send(
            "Page.captureScreenshot",
            {
              format: "png",
              ...(options.fullPage ? { captureBeyondViewport: true } : {}),
            },
            page.sessionId,
          );
          const encoded = typeof res.data === "string" ? res.data : "";
          if (!encoded) throw new Error("Chromium returned an empty screenshot.");
          const bytes = Buffer.from(encoded, "base64");
          NodeFS.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
          const fileName = `${sanitizeFilePart(tab.threadId)}-${sanitizeFilePart(tab.tabId)}-${Date.now()}.png`;
          const filePath = NodePath.join(capturesDir, fileName);
          NodeFS.writeFileSync(filePath, bytes, { mode: 0o600 });
          return {
            path: filePath,
            bytes: bytes.byteLength,
            url: meta.url,
            title: meta.title,
          };
        }),

      evaluate: (tab, expression) =>
        withPage(tab, async (cdp, page) => {
          const res = await cdp.send(
            "Runtime.evaluate",
            {
              expression,
              returnByValue: true,
              awaitPromise: true,
              timeout: 10_000,
            },
            page.sessionId,
          );
          const meta = await readMeta(cdp, page);
          if (res.exceptionDetails) {
            const details = res.exceptionDetails as Record<string, unknown>;
            const exception = details.exception as Record<string, unknown> | undefined;
            return {
              ...meta,
              value: null,
              truncated: false,
              error: String(
                exception?.description ?? details.text ?? "JavaScript evaluation failed.",
              ).slice(0, 2_048),
            };
          }
          const rawValue = (res.result as { value?: unknown } | undefined)?.value ?? null;
          let serialized: string;
          try {
            serialized = JSON.stringify(rawValue) ?? "null";
          } catch {
            serialized = String(rawValue);
          }
          if (serialized.length > MAX_EVAL_CHARS) {
            return {
              ...meta,
              value: serialized.slice(0, MAX_EVAL_CHARS),
              truncated: true,
              error: null,
            };
          }
          return {
            ...meta,
            value: rawValue,
            truncated: false,
            error: null,
          };
        }),

      markReload: (threadId, tabId) => {
        pendingReloads.add(keyOf(threadId, tabId));
      },

      closeTab: (threadId, tabId) =>
        Effect.promise(async () => {
          const key = keyOf(threadId, tabId);
          pendingReloads.delete(key);
          tabGen.set(key, (tabGen.get(key) ?? 0) + 1);
          const pending = creatingPages.get(key);
          if (pending !== undefined) {
            await pending.catch(() => undefined);
          }
          const page = pages.get(key);
          if (page !== undefined) {
            pages.delete(key);
            page.unsubscribe();
            const cdp = conn;
            if (cdp !== null && !cdp.isClosed) {
              try {
                await cdp.send("Target.closeTarget", { targetId: page.targetId });
              } catch {
                // ignore
              }
            }
          }
          const pendingCtx = creatingContexts.get(threadId);
          if (pendingCtx !== undefined) {
            await pendingCtx.catch(() => undefined);
          }
          const prefix = `${threadId}\0`;
          const hasMore =
            [...pages.values()].some((p) => p.threadId === threadId) ||
            [...creatingPages.keys()].some((k) => k.startsWith(prefix));
          if (!hasMore) {
            const ctxId = contexts.get(threadId);
            if (ctxId !== undefined) {
              contexts.delete(threadId);
              const cdp = conn;
              if (cdp !== null && !cdp.isClosed) {
                try {
                  await cdp.send("Target.disposeBrowserContext", { browserContextId: ctxId });
                } catch {
                  // ignore
                }
              }
            }
          }
        }),
    };

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        disposed = true;
        resetState();
        const inFlight = launching;
        launching = null;
        if (inFlight !== null) {
          const created = await inFlight.catch(() => null);
          if (created !== null) {
            await created.close();
          }
        }
        if (conn !== null) {
          const active = conn;
          conn = null;
          await active.close();
        }
      }),
    );

    return driver;
  });
