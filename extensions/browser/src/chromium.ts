import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import * as PreviewBrowser from "@unblock/orchestration/preview/PreviewBrowser";
import * as PreviewBrowserHost from "@unblock/orchestration/preview/PreviewBrowserHost";
import * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

import {
  CALL_TIMEOUT_MS,
  consoleEntry,
  type ConsoleEntry,
  MAX_CONSOLE_ENTRIES,
  NAV_TIMEOUT_MS,
  NavigationError,
  type Page,
  type PageState,
  waitsOnDialog,
  withTimeout,
} from "./page.ts";
import type * as Sessions from "./sessions.ts";

const LAUNCH_TIMEOUT_MS = 15_000;
const PROFILE_PREFIX = "unblock-browser-cdp-";
/** The size of a page nobody looks at that has none of its own. */
const UNSEEN = { width: 1280, height: 800 };

const hasExited = (child: NodeChildProcess.ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

class LaunchError extends Error {
  readonly output: string;

  constructor(message: string, output: string) {
    super(message);
    this.output = output;
  }
}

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
    timeoutMs: number = CALL_TIMEOUT_MS,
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

const launchChromium = (bin: string): Promise<CdpConnection> =>
  new Promise((resolve, reject) => {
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
    if (PreviewBrowserHost.sandboxDisabled(process.env)) {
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
      reject(new LaunchError(message, stderrLines.join("\n")));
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

const pageKey = (threadId: string, tabId: string): string => `${threadId}\0${tabId}`;

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** One tab's page in the hidden browser. */
class HiddenPage implements Page {
  private readonly cdp: CdpConnection;
  private readonly sessionId: string;
  private readonly mainFrameId: string;
  private readonly navTimeoutMs: number;
  private readonly lines: Array<ConsoleEntry> = [];
  private revision = -1;
  private address: string | null = null;
  private size: Sessions.BrowserTab["size"] = null;
  private loading: { readonly done: Promise<void>; readonly finish: () => void } | null = null;
  private failure: string | null = null;
  private dialog: string | null = null;
  private readonly waiting = new Set<(error: Error) => void>();
  readonly targetId: string;
  readonly forget: () => void;

  constructor(
    cdp: CdpConnection,
    target: { readonly targetId: string; readonly sessionId: string; readonly frameId: string },
    navTimeoutMs: number,
  ) {
    this.cdp = cdp;
    this.targetId = target.targetId;
    this.sessionId = target.sessionId;
    this.mainFrameId = target.frameId;
    this.navTimeoutMs = navTimeoutMs;
    this.forget = cdp.onEvent((message) => {
      if (message.sessionId === this.sessionId && message.method !== undefined) {
        this.receive(message.method, message.params ?? {});
      }
    });
  }

  private receive(method: string, params: Record<string, unknown>) {
    const line = consoleEntry({ method, params });
    if (line !== undefined) {
      this.lines.push(line);
      this.lines.splice(0, this.lines.length - MAX_CONSOLE_ENTRIES);
    }
    if (method === "Page.javascriptDialogOpening") {
      const message = text(params.message);
      this.dialog = message;
      for (const reject of this.waiting) reject(new Error(waitsOnDialog(message)));
    }
    if (method === "Page.javascriptDialogClosed") this.dialog = null;
    const frame = text(params.frameId);
    const isMain = this.mainFrameId === "" || frame === "" || frame === this.mainFrameId;
    if (!isMain) return;
    if (method === "Page.frameStartedLoading") this.begin();
    if (method === "Page.loadEventFired" || method === "Page.frameStoppedLoading") {
      this.loading?.finish();
    }
  }

  private begin() {
    if (this.loading !== null) return;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const finish = () => {
      this.loading = null;
      resolve();
    };
    this.loading = { done, finish };
  }

  readonly send = (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) => {
    if (this.dialog !== null) return Promise.reject(new Error(waitsOnDialog(this.dialog)));
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.waiting.add(reject);
      this.cdp
        .send(method, params, this.sessionId, timeoutMs)
        .then(resolve, reject)
        .finally(() => this.waiting.delete(reject));
    });
  };

  readonly answer = async (
    _tab: Sessions.BrowserTab,
    accept: boolean,
    promptText: string,
  ): Promise<boolean> => {
    if (this.dialog === null) return false;
    this.dialog = null;
    await this.cdp.send("Page.handleJavaScriptDialog", { accept, promptText }, this.sessionId);
    return true;
  };

  readonly console = () => Promise.resolve([...this.lines]);

  private readonly resize = async (size: Sessions.BrowserTab["size"]): Promise<void> => {
    if (this.size === size) return;
    this.size = size;
    const { width, height, kind } = size ?? { ...UNSEEN, kind: "desktop" };
    const mobile = kind !== "desktop";
    await Promise.all([
      this.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile,
      }),
      this.send("Emulation.setTouchEmulationEnabled", { enabled: mobile }),
    ]);
  };

  readonly sync = async (tab: Sessions.BrowserTab): Promise<void> => {
    await this.resize(tab.size);
    if (tab.url === null || (this.revision === tab.revision && this.failure === null)) return;
    const again = this.address === tab.url && this.failure === null;
    this.revision = tab.revision;
    this.address = tab.url;
    this.failure = null;
    this.loading?.finish();
    this.begin();
    const { loading } = this;
    if (again) {
      await this.send("Page.reload", {}, this.navTimeoutMs);
      return;
    }
    const started = await this.send("Page.navigate", { url: tab.url }, this.navTimeoutMs);
    if (text(started.errorText) !== "") {
      this.failure = `Navigation failed: ${text(started.errorText)}`;
    }
    // A move inside the document loads nothing.
    if (this.failure !== null || text(started.loaderId) === "") loading?.finish();
  };

  readonly settle = async (): Promise<PageState> => {
    try {
      if (this.loading !== null) {
        await withTimeout(
          this.loading.done,
          this.navTimeoutMs,
          () => new NavigationError("Navigation timed out."),
        );
      }
      if (this.failure !== null) throw new NavigationError(this.failure);
      const [read, history] = await Promise.all([
        this.send("Runtime.evaluate", {
          expression:
            "({ url: location.href, title: document.title || '', text: location.href.startsWith('chrome-error://') ? (document.body?.innerText || '').slice(0, 300) : '' })",
          returnByValue: true,
        }),
        this.history(),
      ]);
      const page = (read.result as { value?: Record<string, unknown> } | undefined)?.value;
      const url = text(page?.url);
      if (url.startsWith("chrome-error://")) {
        const code = /\bERR_[A-Z0-9_]+\b/.exec(text(page?.text))?.[0];
        throw new NavigationError(
          code === undefined
            ? "Navigation failed: page failed to load."
            : `Navigation failed: net::${code}`,
        );
      }
      if (!/^https?:/.test(url)) {
        throw new NavigationError(
          `Browser navigated to unsupported URL "${url}". Only http and https pages are allowed.`,
        );
      }
      this.address = url;
      return {
        url,
        title: text(page?.title),
        canGoBack: history.index > 0,
        canGoForward: history.index + 1 < history.entries.length,
      };
    } catch (error) {
      if (error instanceof NavigationError) this.failure = error.message;
      throw error;
    }
  };

  private async history() {
    const { currentIndex, entries } = await this.send("Page.getNavigationHistory");
    const all = Array.isArray(entries) ? (entries as ReadonlyArray<Record<string, unknown>>) : [];
    // Every page starts on the blank one it was made with.
    const blank = all[0]?.url === "about:blank" ? 1 : 0;
    return {
      index: (typeof currentIndex === "number" ? currentIndex : 0) - blank,
      entries: all.slice(blank),
    };
  }

  readonly step = async (_tab: Sessions.BrowserTab, delta: -1 | 1): Promise<boolean> => {
    const { index, entries } = await this.history();
    const entry = entries[index + delta];
    if (index + delta < 0 || entry === undefined) return false;
    this.failure = null;
    this.begin();
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    return true;
  };
}

export interface HiddenBrowser {
  /** The tab's page, if it has one. */
  readonly get: (threadId: string, tabId: string) => Page | undefined;
  /** The tab's page, made on first use. `gone` says the tab closed meanwhile. */
  readonly open: (threadId: string, tabId: string, gone: () => boolean) => Promise<Page>;
  readonly close: (threadId: string, tabId: string) => Promise<void>;
}

/**
 * The browser nobody sees, for tabs no window shows. It starts with the first page and keeps each
 * thread's cookies and storage apart.
 */
export const makeHidden = (
  navTimeoutMs: number = NAV_TIMEOUT_MS,
): Effect.Effect<
  HiddenBrowser,
  never,
  Scope.Scope | PreviewBrowser.PreviewBrowser | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const browser = yield* PreviewBrowser.PreviewBrowser;
    const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
    let connecting: Promise<CdpConnection> | null = null;
    let disposed = false;
    const contexts = new Map<string, Promise<string>>();
    const pages = new Map<string, Promise<HiddenPage>>();
    const ready = new Map<string, HiddenPage>();

    const reset = () => {
      for (const page of ready.values()) page.forget();
      ready.clear();
      pages.clear();
      contexts.clear();
    };

    const launch = async (): Promise<CdpConnection> => {
      const executable = await Effect.runPromise(browser.executable);
      if (disposed) throw new Error("Browser extension is shutting down.");
      try {
        return await launchChromium(executable);
      } catch (error) {
        if (!(error instanceof LaunchError)) throw error;
        const { output } = error;
        throw (
          (await Effect.runPromiseWith(services)(
            PreviewBrowserHost.diagnoseLaunchFailure({ executable, output }),
          )) ?? error
        );
      }
    };

    const connect = async (): Promise<CdpConnection> => {
      if (disposed) throw new Error("Browser extension is shutting down.");
      const current = connecting;
      if (current !== null) {
        const cdp = await current;
        if (!cdp.isClosed) return cdp;
        if (connecting === current) {
          connecting = null;
          reset();
          await cdp.close();
        }
        return connect();
      }
      const launching = launch();
      connecting = launching;
      launching.catch(() => {
        if (connecting === launching) connecting = null;
      });
      return launching;
    };

    const contextFor = (cdp: CdpConnection, threadId: string): Promise<string> => {
      const existing = contexts.get(threadId);
      if (existing !== undefined) return existing;
      const created = cdp
        .send("Target.createBrowserContext", { disposeOnDetach: true })
        .then((made) => text(made.browserContextId));
      contexts.set(threadId, created);
      created.catch(() => contexts.delete(threadId));
      return created;
    };

    const make = async (threadId: string, gone: () => boolean): Promise<HiddenPage> => {
      const check = () => {
        if (gone()) throw new Error("Browser tab was closed.");
      };
      const cdp = await connect();
      check();
      const browserContextId = await contextFor(cdp, threadId);
      check();
      const target = await cdp.send("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      const targetId = text(target.targetId);
      try {
        check();
        const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
        const sessionId = text(attached.sessionId);
        const tree = await Promise.all([
          cdp.send("Page.getFrameTree", {}, sessionId),
          cdp.send("Page.enable", {}, sessionId),
          cdp.send("Runtime.enable", {}, sessionId),
          cdp.send("Log.enable", {}, sessionId),
          cdp.send(
            "Emulation.setDeviceMetricsOverride",
            { ...UNSEEN, deviceScaleFactor: 1, mobile: false },
            sessionId,
          ),
        ]).then(([{ frameTree }]) => frameTree as { frame?: { id?: string } } | undefined);
        check();
        return new HiddenPage(
          cdp,
          { targetId, sessionId, frameId: tree?.frame?.id ?? "" },
          navTimeoutMs,
        );
      } catch (error) {
        await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
        throw error;
      }
    };

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        disposed = true;
        reset();
        const cdp = await connecting?.catch(() => null);
        await cdp?.close();
      }),
    );

    return {
      get: (threadId, tabId) => ready.get(pageKey(threadId, tabId)),
      open: (threadId, tabId, gone) => {
        const key = pageKey(threadId, tabId);
        const existing = pages.get(key);
        if (existing !== undefined) return existing;
        const made = make(threadId, gone).then((page) => {
          ready.set(key, page);
          return page;
        });
        pages.set(key, made);
        made.catch(() => pages.delete(key));
        return made;
      },
      close: async (threadId, tabId) => {
        const key = pageKey(threadId, tabId);
        const page = await pages.get(key)?.catch(() => undefined);
        pages.delete(key);
        ready.delete(key);
        page?.forget();
        const cdp = await connecting?.catch(() => null);
        if (!cdp || cdp.isClosed) return;
        if (page !== undefined) {
          await cdp.send("Target.closeTarget", { targetId: page.targetId }).catch(() => undefined);
        }
        if ([...pages.keys()].some((other) => other.startsWith(`${threadId}\0`))) return;
        const context = await contexts.get(threadId)?.catch(() => undefined);
        contexts.delete(threadId);
        if (context !== undefined) {
          await cdp
            .send("Target.disposeBrowserContext", { browserContextId: context })
            .catch(() => undefined);
        }
      },
    };
  });
