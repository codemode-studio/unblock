import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PreviewBrowser from "@unblock/orchestration/preview/PreviewBrowser";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import * as Chromium from "../src/chromium.ts";
import * as Driver from "../src/driver.ts";
import type * as Sessions from "../src/sessions.ts";
import { type FakeChromium, startFakeChromium } from "./fake-cdp.ts";

const BASE = "http://127.0.0.1:4123";

const sampleTab = (overrides: Partial<Sessions.BrowserTab> = {}): Sessions.BrowserTab => ({
  tabId: "tab-1",
  threadId: "t1",
  url: `${BASE}/app`,
  title: "App",
  status: "loading",
  error: null,
  canGoBack: false,
  canGoForward: false,
  revision: 1,
  openedBy: "agent",
  window: null,
  reveal: true,
  revealSeq: 1,
  size: null,
  updatedAt: "2026-12-21T00:00:00.000Z",
  ...overrides,
});

/** The profiles browsers this process started have on disk. */
const profiles = () =>
  NodeFS.readdirSync(NodeOS.tmpdir()).filter((name) =>
    name.startsWith(`unblock-browser-cdp-${process.pid}-`),
  );

describe("pages in the hidden browser", () => {
  let bin = "";
  let fake: FakeChromium;
  let capturesDir = "";

  /** The driver over the hidden browser, with the tabs a test moves on by hand. */
  const withDriver = <A>(
    use: (browser: {
      readonly driver: Driver.BrowserDriver;
      readonly hidden: Chromium.HiddenBrowser;
      readonly put: (tab: Sessions.BrowserTab) => Sessions.BrowserTab;
      readonly now: (tabId: string) => Sessions.BrowserTab;
      readonly close: (tabId: string) => void;
    }) => Effect.Effect<A, unknown, Scope.Scope>,
    navTimeoutMs?: number,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const hidden = yield* Chromium.makeHidden(navTimeoutMs).pipe(
            Effect.provideService(PreviewBrowser.PreviewBrowser, {
              executable: Effect.sync(() => bin),
              installed: Effect.succeedNone,
            }),
            Effect.provide(NodeServices.layer),
          );
          const tabs = new Map<string, Sessions.BrowserTab>();
          const change = (tab: Sessions.BrowserTab, next: Partial<Sessions.BrowserTab>) => {
            const changed = { ...tab, ...next };
            tabs.set(tab.tabId, changed);
            return changed;
          };
          const driver = Driver.make({
            capturesDir,
            current: (_threadId, tabId) => tabs.get(tabId),
            pageOf: ({ threadId, tabId }) => hidden.open(threadId, tabId, () => !tabs.has(tabId)),
            loaded: async (tab, state) => change(tab, { ...state, status: "ready", error: null }),
            failed: async (tab, error) => {
              change(tab, { status: "error", error });
            },
          });
          return yield* use({
            driver,
            hidden,
            put: (tab) => change(tab, {}),
            now: (tabId) => tabs.get(tabId)!,
            close: (tabId) => {
              tabs.delete(tabId);
            },
          });
        }),
      ),
    );

  const count = (method: string) => fake.seenMethods.filter((seen) => seen === method).length;

  beforeAll(async () => {
    fake = await startFakeChromium();
    capturesDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-cdp-caps-"));
  });

  beforeEach(() => {
    bin = fake.bin;
    fake.seenMethods.length = 0;
  });

  afterAll(async () => {
    await fake.close();
    NodeFS.rmSync(capturesDir, { recursive: true, force: true });
  });

  it("reads, acts on and pictures a page, then lets go of it", async () => {
    const outcome = await withDriver(({ driver, hidden, put }) =>
      Effect.gen(function* () {
        const tab = put(sampleTab());
        const snap = yield* driver.snapshot(tab, {});
        const acted = yield* driver.act(tab, { action: "click", ref: "@e4" });
        const evaluated = yield* driver.evaluate(tab, "21 * 2");
        const shot = yield* driver.screenshot(tab, {});
        yield* Effect.promise(() => hidden.close(tab.threadId, tab.tabId));
        return { snap, acted, evaluated, shot };
      }),
    );

    expect(outcome.snap.title).toBe("Demo App");
    expect(outcome.snap.elements.some((e) => e.name === "Greet")).toBe(true);
    expect(outcome.acted.url).toBe(`${BASE}/app`);
    expect(outcome.evaluated).toMatchObject({ value: 42, error: null });
    expect(outcome.shot.bytes).toBeGreaterThan(100);
    expect(NodeFS.existsSync(outcome.shot.path)).toBe(true);
    expect(fake.seenMethods).toContain("Target.closeTarget");
    expect(fake.seenMethods).toContain("Target.disposeBrowserContext");
  });

  it("shares one page between requests on a tab, and one context between a thread's tabs", async () => {
    const titles = await withDriver(({ driver, put }) =>
      Effect.gen(function* () {
        const a = put(sampleTab({ tabId: "tab-a" }));
        const b = put(sampleTab({ tabId: "tab-b" }));
        const snaps = yield* Effect.all(
          [driver.snapshot(a, {}), driver.snapshot(a, {}), driver.snapshot(b, {})],
          { concurrency: "unbounded" },
        );
        return snaps.map(({ title }) => title);
      }),
    );
    expect(titles).toEqual(["Demo App", "Demo App", "Demo App"]);
    expect(count("Target.createBrowserContext")).toBe(1);
    expect(count("Target.createTarget")).toBe(2);
    expect(count("Page.navigate")).toBe(2);
  });

  it("follows the tab: a fragment loads nothing, a newer revision there loads it again", async () => {
    const outcome = await withDriver(
      ({ driver, put, now }) =>
        Effect.gen(function* () {
          const tab = put(sampleTab());
          yield* driver.snapshot(tab, {});
          const next = { url: `${BASE}/app#sec`, revision: 2 };
          const moved = yield* driver.snapshot(put({ ...now(tab.tabId), ...next }), {});
          const reloadsBefore = count("Page.reload");
          const reloaded = yield* driver.act(put({ ...now(tab.tabId), revision: 3 }), {
            action: "reload",
          });
          yield* driver.snapshot(tab, {});
          return { moved: moved.url, reloaded: reloaded.url, reloadsBefore };
        }),
      400,
    );
    expect(outcome).toEqual({
      moved: `${BASE}/app#sec`,
      reloaded: `${BASE}/app#sec`,
      reloadsBefore: 0,
    });
    expect(count("Page.reload")).toBe(1);
  });

  it("goes back and forward through the page's own history", async () => {
    const steps = await withDriver(({ driver, put }) =>
      Effect.gen(function* () {
        const tab = put(sampleTab());
        const first = yield* driver.step(tab, -1);
        const clicked = yield* driver.act(tab, { action: "click", selector: "#next" });
        const back = yield* driver.step(tab, -1);
        const forward = yield* driver.act(tab, { action: "forward" });
        return { first, clicked, back, forward };
      }),
    );
    expect(steps.first.navigated).toBe(false);
    expect(steps.clicked.tab).toMatchObject({ url: `${BASE}/done`, canGoBack: true });
    expect(steps.back.navigated).toBe(true);
    expect(steps.back.tab).toMatchObject({
      url: `${BASE}/app`,
      canGoBack: false,
      canGoForward: true,
    });
    expect(steps.forward).toMatchObject({ ok: true, url: `${BASE}/done` });
  });

  it("reports a page that fails to load, and tries its address again next time", async () => {
    const outcome = await withDriver(({ driver, put, now }) =>
      Effect.gen(function* () {
        const bad = put(sampleTab({ tabId: "tab-bad", url: `${BASE}/fail-nav` }));
        const refused = yield* driver.snapshot(bad, {}).pipe(Effect.flip);
        const tab = put(sampleTab());
        const badClick = yield* driver
          .act(tab, { action: "click", selector: "#bad-link" })
          .pipe(Effect.flip);
        const after = now(tab.tabId);
        const recovered = yield* driver.snapshot(tab, {});
        return { refused: refused.reason, bad: now("tab-bad"), badClick, after, recovered };
      }),
    );
    expect(outcome.refused).toContain("ERR_CONNECTION_REFUSED");
    expect(outcome.bad.status).toBe("error");
    expect(outcome.badClick.reason).toContain("ERR_CONNECTION_REFUSED");
    expect(outcome.after.status).toBe("error");
    expect(outcome.recovered).toMatchObject({ url: `${BASE}/app`, title: "Demo App" });
    expect(outcome.recovered.tab.status).toBe("ready");
  });

  it("gives up on a load that never ends, but waits for no frame inside the page", async () => {
    const outcome = await withDriver(
      ({ driver, put }) =>
        Effect.gen(function* () {
          const tab = put(sampleTab());
          yield* driver.act(tab, { action: "click", selector: "#iframe-btn" });
          const click = yield* driver
            .act(tab, { action: "click", selector: "#hang-link" })
            .pipe(Effect.flip);
          const hang = put(sampleTab({ tabId: "tab-hang", url: `${BASE}/hang-nav` }));
          const load = yield* driver.snapshot(hang, {}).pipe(Effect.flip);
          return { click: click.reason, load: load.reason };
        }),
      400,
    );
    expect(outcome.click).toContain("Navigation timed out");
    expect(outcome.load).toContain("Navigation timed out");
  });

  it("makes no page for a tab that closed while the browser started", async () => {
    const slow = await startFakeChromium({ launchDelayMs: 120 });
    try {
      bin = slow.bin;
      const refused = await withDriver(({ driver, put, close }) =>
        Effect.gen(function* () {
          const tab = put(sampleTab());
          const reading = yield* Effect.forkChild(driver.snapshot(tab, {}).pipe(Effect.flip), {
            startImmediately: true,
          });
          close(tab.tabId);
          return yield* Fiber.join(reading);
        }),
      );
      expect(refused.reason).toContain("closed");
      expect(slow.seenMethods).not.toContain("Target.createTarget");
      expect(slow.seenMethods).not.toContain("Target.createBrowserContext");
    } finally {
      await slow.close();
    }
  });

  it("removes the profile of a browser that never started", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-cdp-crash-"));
    bin = NodePath.join(dir, "crash-chromium");
    NodeFS.writeFileSync(bin, `#!${process.execPath}\nprocess.kill(process.pid, "SIGTERM");\n`, {
      mode: 0o755,
    });
    try {
      const before = profiles();
      const refused = await withDriver(({ driver, put }) =>
        driver.snapshot(put(sampleTab()), {}).pipe(Effect.flip),
      );
      expect(refused.reason).toContain("exited");
      expect(profiles()).toEqual(before);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
