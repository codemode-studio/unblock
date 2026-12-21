import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as Driver from "../src/driver.ts";
import type * as Sessions from "../src/sessions.ts";
import { type FakeChromium, startFakeChromium } from "./fake-cdp.ts";

const sampleTab = (overrides: Partial<Sessions.BrowserTab> = {}): Sessions.BrowserTab => ({
  tabId: "tab-1",
  threadId: "t1",
  url: "http://127.0.0.1:4123/app",
  title: "App",
  status: "loading",
  error: null,
  canGoBack: false,
  canGoForward: false,
  revision: 1,
  openedBy: "agent",
  reveal: true,
  revealSeq: 1,
  updatedAt: "2026-12-21T00:00:00.000Z",
  ...overrides,
});

describe("browser CDP driver", () => {
  const previousChromium = process.env.UNBLOCK_CHROMIUM;
  let fake: FakeChromium;
  let capturesDir = "";

  beforeAll(async () => {
    fake = await startFakeChromium();
    capturesDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-cdp-caps-"));
  });

  afterAll(async () => {
    if (previousChromium === undefined) delete process.env.UNBLOCK_CHROMIUM;
    else process.env.UNBLOCK_CHROMIUM = previousChromium;
    await fake.close();
    NodeFS.rmSync(capturesDir, { recursive: true, force: true });
  });

  it("drives snapshot, act, eval, screenshot, and disposes isolated contexts on close", async () => {
    process.env.UNBLOCK_CHROMIUM = fake.bin;
    fake.seenMethods.length = 0;

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* Driver.makeCdpDriver(capturesDir);
          const tab = sampleTab();
          const snap = yield* driver.snapshot(tab, {});
          const acted = yield* driver.act(tab, { action: "click", ref: "@e4" });
          const evaluated = yield* driver.evaluate(tab, "21 * 2");
          const shot = yield* driver.screenshot(tab, {});
          yield* driver.closeTab(tab.threadId, tab.tabId);
          return { snap, acted, evaluated, shot };
        }),
      ),
    );

    expect(outcome.snap.title).toBe("Demo App");
    expect(outcome.snap.elements.some((e) => e.name === "Greet")).toBe(true);
    expect(outcome.acted.url).toBe("http://127.0.0.1:4123/app");
    expect(outcome.evaluated.value).toBe(42);
    expect(outcome.evaluated.error).toBeNull();
    expect(outcome.shot.bytes).toBeGreaterThan(100);
    expect(NodeFS.existsSync(outcome.shot.path)).toBe(true);
    expect(fake.seenMethods).toContain("Target.createBrowserContext");
    expect(fake.seenMethods).toContain("Input.dispatchMouseEvent");
    expect(fake.seenMethods).toContain("Target.closeTarget");
    expect(fake.seenMethods).toContain("Target.disposeBrowserContext");
  });

  it("shares in-flight contexts/targets, syncs same-revision desktop URLs, skips fragment load waits, ignores subframe loads, and reports navigation errors", async () => {
    process.env.UNBLOCK_CHROMIUM = fake.bin;
    fake.seenMethods.length = 0;
    const navErrors: Array<{ tabId: string; reason: string }> = [];

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* Driver.makeCdpDriver({
            capturesDir,
            onNavigationError: async (tab, reason) => {
              navErrors.push({ tabId: tab.tabId, reason });
            },
          });
          const tabA = sampleTab({ threadId: "t-concurrent", tabId: "tab-a" });
          const tabB = sampleTab({ threadId: "t-concurrent", tabId: "tab-b" });

          // Concurrent first commands for two tabs in one thread and two calls on one tab
          const [snapA1, snapA2, snapB] = yield* Effect.all(
            [driver.snapshot(tabA, {}), driver.snapshot(tabA, {}), driver.snapshot(tabB, {})],
            { concurrency: "unbounded" },
          );

          // Same-revision desktop reportStatus URL change triggers CDP navigation
          const desktopNavTab = { ...tabA, url: "http://127.0.0.1:4123/done" };
          const snapDone = yield* driver.snapshot(desktopNavTab, {});

          // Same-document fragment navigation completes without waiting 15s for loadEventFired
          const fragStart = Date.now();
          const fragTab = { ...desktopNavTab, url: "http://127.0.0.1:4123/done#top", revision: 2 };
          const snapFrag = yield* driver.snapshot(fragTab, {});
          const fragElapsed = Date.now() - fragStart;

          // Subframe frameStartedLoading during click does not stall waitSettle for 15s
          const subStart = Date.now();
          yield* driver.act(fragTab, { action: "click", selector: "#iframe-btn" });
          const subElapsed = Date.now() - subStart;

          // Navigation failure invokes onNavigationError and fails command
          const badTab = sampleTab({
            threadId: "t-concurrent",
            tabId: "tab-bad",
            url: "http://127.0.0.1:4123/fail-nav",
          });
          const badError = yield* driver.snapshot(badTab, {}).pipe(Effect.flip);

          yield* driver.closeTab("t-concurrent", "tab-a");
          yield* driver.closeTab("t-concurrent", "tab-b");
          yield* driver.closeTab("t-concurrent", "tab-bad");
          return { snapA1, snapA2, snapB, snapDone, snapFrag, fragElapsed, subElapsed, badError };
        }),
      ),
    );

    const contextCreates = fake.seenMethods.filter(
      (m) => m === "Target.createBrowserContext",
    ).length;
    const targetCreates = fake.seenMethods.filter((m) => m === "Target.createTarget").length;
    expect(contextCreates).toBe(1);
    expect(targetCreates).toBe(3); // tab-a (once), tab-b (once), tab-bad (once)
    expect(outcome.snapA1.title).toBe("Demo App");
    expect(outcome.snapA2.title).toBe("Demo App");
    expect(outcome.snapB.title).toBe("Demo App");
    expect(outcome.snapDone.url).toBe("http://127.0.0.1:4123/done");
    expect(outcome.snapDone.title).toBe("Done Page");
    expect(outcome.snapFrag.url).toBe("http://127.0.0.1:4123/done#top");
    expect(outcome.fragElapsed).toBeLessThan(2_000);
    expect(outcome.subElapsed).toBeLessThan(2_000);
    expect(outcome.badError.reason).toContain("ERR_CONNECTION_REFUSED");
    expect(navErrors).toHaveLength(1);
    expect(navErrors[0]?.tabId).toBe("tab-bad");
  });

  it("aborts snapshots closed during Chromium launch, keeps concurrent click+snapshot consistent, reloads fragments via Page.reload, reports action nav failures, and cleans up signal-exited launch profiles", async () => {
    // 1. Closing during Chromium launch must fail the snapshot and create zero targets/contexts.
    const slow = await startFakeChromium({ launchDelayMs: 120 });
    try {
      process.env.UNBLOCK_CHROMIUM = slow.bin;
      const closeErr = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* Driver.makeCdpDriver(capturesDir);
            const tab = sampleTab({ threadId: "t-launch-close", tabId: "tab-close" });
            const snapFiber = yield* Effect.forkChild(driver.snapshot(tab, {}).pipe(Effect.flip));
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
            yield* driver.closeTab(tab.threadId, tab.tabId);
            return yield* Fiber.join(snapFiber);
          }),
        ),
      );
      expect(closeErr.reason).toContain("closed");
      expect(slow.seenMethods.filter((m) => m === "Target.createTarget")).toHaveLength(0);
      expect(slow.seenMethods.filter((m) => m === "Target.createBrowserContext")).toHaveLength(0);
    } finally {
      await slow.close();
    }

    // 2. Concurrent click + snapshot preserves /done without reverting; fragment reload uses Page.reload;
    //    action-triggered chrome-error:// reports onNavigationError and recovers on next snapshot.
    process.env.UNBLOCK_CHROMIUM = fake.bin;
    fake.seenMethods.length = 0;
    const navErrors: Array<string> = [];
    let liveTab = sampleTab({ threadId: "t-serial", tabId: "tab-1" });

    const serialResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* Driver.makeCdpDriver({
            capturesDir,
            resolveTab: async () => liveTab,
            onSynced: async (tab, meta) => {
              liveTab = { ...tab, url: meta.url, title: meta.title, status: "ready", error: null };
              return liveTab;
            },
            onNavigationError: async (tab, reason) => {
              navErrors.push(reason);
              liveTab = { ...tab, status: "error", error: reason };
            },
          });

          yield* driver.snapshot(liveTab, {});
          const [clicked, snapped] = yield* Effect.all(
            [
              driver.act(liveTab, { action: "click", selector: "#next" }),
              driver.snapshot(liveTab, {}),
            ],
            { concurrency: "unbounded" },
          );

          // Navigate to fragment and reload via Page.reload
          liveTab = {
            ...liveTab,
            url: "http://127.0.0.1:4123/done#sec",
            revision: liveTab.revision + 1,
          };
          yield* driver.snapshot(liveTab, {});
          const reloaded = yield* driver.act(liveTab, {
            action: "reload",
            prepare: async (t) => {
              liveTab = { ...t, revision: t.revision + 1, status: "loading" };
              return { tab: liveTab, ok: true };
            },
          });

          // Action clicking unreachable link reports error and clears lastUrl so next snapshot recovers.
          const badClickErr = yield* driver
            .act(liveTab, { action: "click", selector: "#bad-link" })
            .pipe(Effect.flip);
          const recovered = yield* driver.snapshot(liveTab, {});

          yield* driver.closeTab(liveTab.threadId, liveTab.tabId);
          return { clicked, snapped, reloaded, badClickErr, recovered };
        }),
      ),
    );

    expect(serialResult.clicked.url).toBe("http://127.0.0.1:4123/done");
    expect(serialResult.snapped.url).toBe("http://127.0.0.1:4123/done");
    expect(serialResult.reloaded.url).toBe("http://127.0.0.1:4123/done#sec");
    expect(fake.seenMethods).toContain("Page.reload");
    expect(serialResult.badClickErr.reason).toContain("ERR_CONNECTION_REFUSED");
    expect(navErrors.some((e) => e.includes("ERR_CONNECTION_REFUSED"))).toBe(true);
    expect(serialResult.recovered.url).toBe("http://127.0.0.1:4123/done#sec");

    // 3. Signal-exited launcher removes its temporary userDataDir cleanly.
    const crashDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-cdp-crash-"));
    const crashBin = NodePath.join(crashDir, "crash-chromium");
    NodeFS.writeFileSync(
      crashBin,
      `#!${process.execPath}\nprocess.kill(process.pid, "SIGTERM");\n`,
      { mode: 0o755 },
    );
    try {
      const beforeProfiles = new Set(
        NodeFS.readdirSync(NodeOS.tmpdir()).filter((f) => f.startsWith("unblock-browser-cdp-")),
      );
      process.env.UNBLOCK_CHROMIUM = crashBin;
      const launchErr = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const driver = yield* Driver.makeCdpDriver(capturesDir);
            return yield* driver.snapshot(sampleTab({ threadId: "t-crash" }), {}).pipe(Effect.flip);
          }),
        ),
      );
      expect(launchErr.reason).toContain("exited");
      const leaked = NodeFS.readdirSync(NodeOS.tmpdir()).filter(
        (f) => f.startsWith("unblock-browser-cdp-") && !beforeProfiles.has(f),
      );
      expect(leaked).toHaveLength(0);
    } finally {
      NodeFS.rmSync(crashDir, { recursive: true, force: true });
    }

    // 4. Reload intent is preserved across a pending fragment navigation, and navigation/reload timeouts reject directly.
    process.env.UNBLOCK_CHROMIUM = fake.bin;
    fake.seenMethods.length = 0;
    const timeoutErrors: Array<string> = [];
    const timeoutOutcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const driver = yield* Driver.makeCdpDriver({
            capturesDir,
            navTimeoutMs: 120,
            onNavigationError: async (_tab, reason) => {
              timeoutErrors.push(reason);
            },
          });
          const base = sampleTab({
            threadId: "t-r3",
            tabId: "tab-1",
            url: "http://127.0.0.1:4123/app",
          });
          yield* driver.snapshot(base, {});
          // markReload -> act(reload) -> snapshot consumes the pending reload flag so snapshot does not reload again
          driver.markReload("t-r3", "tab-1");
          const fragReload = yield* driver.act(
            { ...base, url: "http://127.0.0.1:4123/app#sec", revision: 2 },
            { action: "reload" },
          );
          const reloadsBeforeSnap = fake.seenMethods.filter((m) => m === "Page.reload").length;
          yield* driver.snapshot(
            { ...base, url: "http://127.0.0.1:4123/app#sec", revision: 2 },
            {},
          );
          const reloadsAfterSnap = fake.seenMethods.filter((m) => m === "Page.reload").length;
          // Click emitting frameStartedLoading before mouseReleased reply still enforces navTimeoutMs
          const clickTimeoutErr = yield* driver
            .act(
              { ...base, url: "http://127.0.0.1:4123/app#sec", revision: 2 },
              { action: "click", selector: "#hang-link" },
            )
            .pipe(Effect.flip);
          // Hanging navigation rejects with Navigation timed out
          const navTimeoutErr = yield* driver
            .snapshot(
              sampleTab({
                threadId: "t-r3",
                tabId: "tab-hang-nav",
                url: "http://127.0.0.1:4123/hang-nav",
              }),
              {},
            )
            .pipe(Effect.flip);
          // Hanging reload rejects with Reload timed out
          const hangReloadTab = sampleTab({
            threadId: "t-r3",
            tabId: "tab-hang-reload",
            url: "http://127.0.0.1:4123/hang-reload",
          });
          yield* driver.snapshot(hangReloadTab, {});
          const reloadTimeoutErr = yield* driver
            .act({ ...hangReloadTab, revision: 2 }, { action: "reload" })
            .pipe(Effect.flip);
          yield* driver.closeTab("t-r3", "tab-1");
          yield* driver.closeTab("t-r3", "tab-hang-nav");
          yield* driver.closeTab("t-r3", "tab-hang-reload");
          return {
            fragReload,
            reloadsBeforeSnap,
            reloadsAfterSnap,
            clickTimeoutErr,
            navTimeoutErr,
            reloadTimeoutErr,
          };
        }),
      ),
    );
    expect(timeoutOutcome.fragReload.url).toBe("http://127.0.0.1:4123/app#sec");
    expect(timeoutOutcome.reloadsBeforeSnap).toBe(1);
    expect(timeoutOutcome.reloadsAfterSnap).toBe(1);
    expect(timeoutOutcome.clickTimeoutErr.reason).toContain("Navigation timed out");
    expect(timeoutOutcome.navTimeoutErr.reason).toContain("Navigation timed out");
    expect(timeoutOutcome.reloadTimeoutErr.reason).toContain("Reload timed out");
    expect(timeoutErrors.some((e) => e.includes("Navigation timed out"))).toBe(true);
    expect(timeoutErrors.some((e) => e.includes("Reload timed out"))).toBe(true);
  });
});
