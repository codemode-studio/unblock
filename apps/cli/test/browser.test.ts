import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeNet from "node:net";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { type FakeChromium, startFakeChromium } from "../../../extensions/browser/test/fake-cdp.ts";
import { invoke, invokeAs, scripted, start, why } from "./scripted-kernel.ts";
import { overMcp } from "./stdio-mcp.ts";
import { runOptions } from "./test-signal.ts";

const MAIN = NodeURL.fileURLToPath(new URL("../src/main.ts", import.meta.url));
const SLOW = { timeout: 120_000 };

const BrowserTab = Schema.Struct({
  tabId: Schema.String,
  threadId: Schema.String,
  url: Schema.NullOr(Schema.String),
  title: Schema.String,
  status: Schema.Literals(["idle", "loading", "ready", "error"]),
  error: Schema.NullOr(Schema.String),
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  revision: Schema.Int,
  openedBy: Schema.Literals(["person", "agent"]),
  window: Schema.NullOr(Schema.String),
  reveal: Schema.Boolean,
  revealSeq: Schema.Int,
});

const tabOf = (output: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(output).tab;

const TabEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), tabs: Schema.Array(BrowserTab) }),
  Schema.Struct({ type: Schema.Literal("updated"), tab: BrowserTab }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    threadId: Schema.String,
    tabId: Schema.String,
  }),
]);
const decodeEvent = Schema.decodeUnknownSync(TabEvent);

const activeBrowser = (all: ReadonlyMap<string, ExtensionStatus>) =>
  all.get("browser")?.state === "active";

const untilBrowser = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  yield* client["extension.watch"]().pipe(
    Stream.scan(
      (): ReadonlyMap<string, ExtensionStatus> => new Map(),
      (current, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(current);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      },
    ),
    Stream.drop(1),
    Stream.filter(activeBrowser),
    Stream.runHead,
  );
});

const unRun = (home: string, command: string, input: object) =>
  Effect.promise(() =>
    new Promise<string>((resolve, reject) => {
      const signal = runOptions()?.signal;
      NodeChildProcess.execFile(
        process.execPath,
        [MAIN, "run", command, "--input", JSON.stringify(input)],
        {
          env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "" },
          encoding: "utf8",
          timeout: 30_000,
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          if (error !== null) reject(new Error(`${error.message}\n${stderr}`));
          else resolve(stdout);
        },
      );
    }).then((stdout) => JSON.parse(stdout) as unknown),
  );

let kernel: Awaited<ReturnType<typeof start>>;
let fakeChromium: FakeChromium | null = null;
const useRealChromium = process.env.UNBLOCK_REAL_CHROMIUM === "1";

describe("browser extension", () => {
  beforeAll(async () => {
    if (!useRealChromium) {
      fakeChromium = await startFakeChromium();
      process.env.UNBLOCK_CHROMIUM = fakeChromium.bin;
    }
    kernel = await start("browser");
    await kernel.run(untilBrowser);
  }, SLOW.timeout);

  afterAll(async () => {
    await kernel?.stop();
    if (fakeChromium !== null) {
      delete process.env.UNBLOCK_CHROMIUM;
      await fakeChromium.close();
      fakeChromium = null;
    }
  }, SLOW.timeout);

  it(
    "drives browser commands through un run and streams tab updates",
    async () => {
      const created = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(
        await kernel.run(
          invoke("threads.create", {
            folder: null,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          }),
        ),
      );
      const { threadId } = created;

      const observed = await kernel.run(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* KernelClient.KernelClient;
            const queue = yield* Queue.unbounded<Schema.Schema.Type<typeof TabEvent>>();
            const watcher = yield* client["stream.subscribe"]({
              id: "browser.tabs",
              input: { threadId },
            }).pipe(
              Stream.runForEach(({ item }) => Queue.offer(queue, decodeEvent(item))),
              Effect.forkScoped,
            );

            const snap = yield* Queue.take(queue);
            const opened = Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(
              yield* unRun(kernel.home, "browser.open", { threadId, url: "127.0.0.1:4123/home" }),
            );
            const afterOpen = yield* Queue.take(queue);

            const navigated = Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(
              yield* unRun(kernel.home, "browser.navigate", {
                threadId,
                tabId: opened.tab.tabId,
                url: "http://127.0.0.1:4123/docs",
              }),
            );
            const afterNav = yield* Queue.take(queue);

            const reported = Schema.decodeUnknownSync(
              Schema.Struct({ tab: Schema.NullOr(BrowserTab) }),
            )(
              yield* unRun(kernel.home, "browser.reportStatus", {
                threadId,
                tabId: opened.tab.tabId,
                revision: navigated.tab.revision,
                status: "ready",
                title: "Docs Home",
              }),
            );
            const afterReport = yield* Queue.take(queue);

            const back = Schema.decodeUnknownSync(
              Schema.Struct({ tab: BrowserTab, navigated: Schema.Boolean }),
            )(yield* unRun(kernel.home, "browser.back", { threadId, tabId: opened.tab.tabId }));

            const reloaded = Schema.decodeUnknownSync(
              Schema.Struct({ tab: BrowserTab, reloaded: Schema.Boolean }),
            )(yield* unRun(kernel.home, "browser.reload", { threadId, tabId: opened.tab.tabId }));
            yield* Queue.take(queue);

            const listed = Schema.decodeUnknownSync(
              Schema.Struct({ tabs: Schema.Array(BrowserTab) }),
            )(yield* unRun(kernel.home, "browser.list", { threadId }));

            const closed = Schema.decodeUnknownSync(Schema.Struct({ closed: Schema.Boolean }))(
              yield* unRun(kernel.home, "browser.close", { threadId, tabId: opened.tab.tabId }),
            );
            const afterClose = yield* Queue.take(queue);

            yield* Fiber.interrupt(watcher);
            return {
              snap,
              opened: opened.tab,
              afterOpen,
              navigated: navigated.tab,
              afterNav,
              reported: reported.tab,
              afterReport,
              back,
              reloaded,
              listed: listed.tabs,
              closed: closed.closed,
              afterClose,
            };
          }),
        ),
      );

      expect(observed.snap).toEqual({ type: "snapshot", tabs: [] });
      expect(observed.opened.url).toBe("http://127.0.0.1:4123/home");
      expect(observed.opened.openedBy).toBe("person");
      expect(observed.afterOpen.type).toBe("updated");
      expect(observed.navigated.url).toBe("http://127.0.0.1:4123/docs");
      expect(observed.afterNav.type).toBe("updated");
      expect(observed.reported?.title).toBe("Docs Home");
      expect(observed.reported?.status).toBe("ready");
      expect(observed.afterReport.type).toBe("updated");
      // No page is open yet, so there is no history to go back through.
      expect(observed.back.navigated).toBe(false);
      expect(observed.reloaded.reloaded).toBe(true);
      expect(observed.reloaded.tab.revision).toBeGreaterThan(observed.navigated.revision);
      expect(observed.listed).toHaveLength(1);
      expect(observed.closed).toBe(true);
      expect(observed.afterClose).toEqual({
        type: "closed",
        threadId,
        tabId: observed.opened.tabId,
      });
    },
    SLOW.timeout,
  );

  it(
    "exposes browser tools over MCP and refuses unauthorized callers and unsafe URLs",
    async () => {
      const first = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(
        await kernel.run(
          invoke("threads.create", {
            folder: null,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          }),
        ),
      );
      const second = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(
        await kernel.run(
          invoke("threads.create", {
            folder: null,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          }),
        ),
      );

      const mcp = await overMcp(
        kernel.home,
        async (request) => {
          const listResult = (await request("tools/list")) as {
            tools: Array<{ name: string }>;
          };
          const browserTools = listResult.tools
            .map((tool) => tool.name)
            .filter((name) => name.startsWith("browser_"))
            .toSorted();

          const opened = (await request("tools/call", {
            name: "browser_open",
            arguments: { threadId: first.threadId, url: "http://127.0.0.1:4567/mcp" },
          })) as {
            isError?: boolean;
            content?: Array<{ type: string; text: string }>;
          };
          const openedPayload = JSON.parse(opened.content?.[0]?.text ?? "{}") as {
            tab?: { tabId: string; openedBy: string; reveal: boolean };
          };

          const reportBlocked = (await request("tools/call", {
            name: "browser_reportStatus",
            arguments: {
              threadId: first.threadId,
              tabId: openedPayload.tab?.tabId ?? "tab-1",
              revision: 1,
              status: "ready",
            },
          })) as { isError?: boolean };

          return { browserTools, opened, openedPayload, reportBlocked };
        },
        "auto-accept-edits",
      );

      expect(mcp.browserTools).toEqual([
        "browser_act",
        "browser_close",
        "browser_eval",
        "browser_list",
        "browser_open",
        "browser_resize",
        "browser_screenshot",
        "browser_snapshot",
      ]);
      expect(mcp.opened.isError).toBeFalsy();
      expect(mcp.openedPayload.tab?.openedBy).toBe("agent");
      expect(mcp.openedPayload.tab?.reveal).toBe(true);
      expect(mcp.reportBlocked).toBeUndefined();

      const readOnlyCaller: Caller = { who: "agent", level: "read-only", thread: first.threadId };
      const otherAgent: Caller = {
        who: "agent",
        level: "auto-accept-edits",
        thread: second.threadId,
      };
      const ownAgent: Caller = {
        who: "agent",
        level: "auto-accept-edits",
        thread: first.threadId,
      };

      const refusals = await kernel.run(
        Effect.gen(function* () {
          const readOnly = yield* why(
            invokeAs(readOnlyCaller, "browser.open", {
              threadId: first.threadId,
              url: "http://127.0.0.1:4567/blocked",
            }),
          );
          const wrongThread = yield* why(
            invokeAs(otherAgent, "browser.open", {
              threadId: first.threadId,
              url: "http://127.0.0.1:4567/other",
            }),
          );
          const reportByAgent = yield* why(
            invokeAs(ownAgent, "browser.reportStatus", {
              threadId: first.threadId,
              tabId: "tab-1",
              revision: 1,
              status: "ready",
            }),
          );
          const unsafeScheme = yield* why(
            invoke("browser.open", {
              threadId: first.threadId,
              url: "javascript:alert(1)",
            }),
          );
          const missingThread = yield* why(
            invoke("browser.open", {
              threadId: "no-such-thread",
              url: "http://127.0.0.1:4567/",
            }),
          );
          return { readOnly, wrongThread, reportByAgent, unsafeScheme, missingThread };
        }),
      );

      expect(refusals.readOnly).toContain("auto-accept-edits");
      expect(refusals.wrongThread).toContain("own thread");
      expect(refusals.reportByAgent).toContain("not available to agents");
      expect(refusals.unsafeScheme).toContain("Unsupported URL scheme");
      expect(refusals.missingThread).toContain("was not found");

      const inspectRefusals = await kernel.run(
        Effect.gen(function* () {
          const readOnlyAct = yield* why(
            invokeAs(readOnlyCaller, "browser.act", {
              threadId: first.threadId,
              action: "click",
              selector: "button",
            }),
          );
          const readOnlyEval = yield* why(
            invokeAs(readOnlyCaller, "browser.eval", {
              threadId: first.threadId,
              expression: "1 + 1",
            }),
          );
          const otherSnapshot = yield* why(
            invokeAs(otherAgent, "browser.snapshot", {
              threadId: first.threadId,
            }),
          );
          const otherScreenshot = yield* why(
            invokeAs(otherAgent, "browser.screenshot", {
              threadId: first.threadId,
            }),
          );
          return { readOnlyAct, readOnlyEval, otherSnapshot, otherScreenshot };
        }),
      );
      expect(inspectRefusals.readOnlyAct).toContain("auto-accept-edits");
      expect(inspectRefusals.readOnlyEval).toContain("auto-accept-edits");
      expect(inspectRefusals.otherSnapshot).toContain("own thread");
      expect(inspectRefusals.otherScreenshot).toContain("own thread");
    },
    SLOW.timeout,
  );

  it(
    "drives headless Chromium pages via snapshot, act, eval, screenshot, MCP, and per-thread isolation",
    async () => {
      let rootRequests = 0;
      const server = NodeHTTP.createServer((req, res) => {
        if (req.url === "/done") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><head><title>Done Page</title></head><body><h1>Submitted OK</h1><a href="/">Back home</a></body></html>`,
          );
          return;
        }
        if (req.url === "/favicon.ico") {
          res.writeHead(404).end();
          return;
        }
        rootRequests += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title>Demo App</title></head>
<body>
  <h1>Unblock Browser Demo</h1>
  <label for="name">Your name</label>
  <input id="name" type="text" placeholder="Enter name" />
  <label for="secret">Secret</label>
  <input id="secret" type="password" value="top-secret-password" />
  <input id="locked" type="text" disabled value="locked" />
  <fieldset disabled>
    <input id="fs-input" type="text" value="in-fieldset" />
    <select id="fs-select"><option value="a">A</option></select>
  </fieldset>
  <label for="plan">Plan</label>
  <select id="plan">
    <option value="free">Free</option>
    <option value="pro">Pro</option>
    <option value="blocked" disabled>Blocked</option>
    <option value="dup" disabled>Dup Disabled</option>
    <option value="dup">Dup Enabled</option>
  </select>
  <button id="greet" type="button" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value + ' (' + document.getElementById('plan').value + ')'; console.error('demo-error-line');">Greet</button>
  <div id="out"></div>
  <a id="next" href="/done">Go to done</a>
  <a id="bad-link" href="http://127.0.0.1:1/dead">Broken link</a>
</body>
</html>`);
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      try {
        const first = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(
          await kernel.run(
            invoke("threads.create", {
              folder: null,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            }),
          ),
        );
        const second = Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(
          await kernel.run(
            invoke("threads.create", {
              folder: null,
              modelSelection: scripted,
              accessMode: "auto-accept-edits",
            }),
          ),
        );

        const opened = Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(
          await kernel.run(
            unRun(kernel.home, "browser.open", { threadId: first.threadId, url: baseUrl }),
          ),
        );
        const tabId = opened.tab.tabId;

        const snap1 = (await kernel.run(
          unRun(kernel.home, "browser.snapshot", { threadId: first.threadId, tabId }),
        )) as {
          title: string;
          text: string;
          elements: Array<{ ref: string; role: string; name: string; value?: string }>;
          consoleErrors: Array<{ level: string; text: string }>;
        };
        expect(snap1.title).toBe("Demo App");
        expect(snap1.text).toContain("Unblock Browser Demo");

        const nameInput = snap1.elements.find((e) => e.name === "Your name");
        const secretInput = snap1.elements.find((e) => e.name === "Secret");
        const planSelect = snap1.elements.find((e) => e.name === "Plan");
        const greetBtn = snap1.elements.find((e) => e.name === "Greet");
        const nextLink = snap1.elements.find((e) => e.name === "Go to done");
        expect(nameInput).toBeDefined();
        expect(secretInput?.value).toBe("•••");
        expect(planSelect).toBeDefined();
        expect(greetBtn).toBeDefined();
        expect(nextLink).toBeDefined();

        // Fill, select, and click using @eN refs from snapshot.
        await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "fill",
            ref: `@${nameInput!.ref}`,
            value: "Donnes",
          }),
        );
        await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "select",
            ref: planSelect!.ref,
            value: "pro",
          }),
        );
        await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "click",
            ref: greetBtn!.ref,
          }),
        );

        const snap2 = (await kernel.run(
          unRun(kernel.home, "browser.snapshot", { threadId: first.threadId, tabId }),
        )) as {
          text: string;
          consoleErrors: Array<{ level: string; text: string }>;
        };
        expect(snap2.text).toContain("Hello Donnes (pro)");
        expect(snap2.consoleErrors.some((e) => e.text.includes("demo-error-line"))).toBe(true);

        // Eval sets localStorage in thread 1 and verifies return value.
        const evalRes = (await kernel.run(
          unRun(kernel.home, "browser.eval", {
            threadId: first.threadId,
            tabId,
            expression:
              "localStorage.setItem('thread-secret', 'only-thread-1'); document.getElementById('out').textContent",
          }),
        )) as { value: unknown; error: string | null };
        expect(evalRes.error).toBeNull();
        expect(evalRes.value).toBe("Hello Donnes (pro)");

        // Thread 2 gets an isolated BrowserContext and cannot see thread 1's localStorage.
        const opened2 = Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(
          await kernel.run(
            unRun(kernel.home, "browser.open", { threadId: second.threadId, url: baseUrl }),
          ),
        );
        const isolated = (await kernel.run(
          unRun(kernel.home, "browser.eval", {
            threadId: second.threadId,
            tabId: opened2.tab.tabId,
            expression: "localStorage.getItem('thread-secret')",
          }),
        )) as { value: unknown; error: string | null };
        expect(isolated.error).toBeNull();
        expect(isolated.value).toBeNull();

        // Click link navigates to /done, then back returns to Demo App.
        const clicked = (await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "click",
            selector: "#next",
          }),
        )) as { url: string; title: string; tab: { canGoBack: boolean } };
        expect(clicked.url).toBe(`${baseUrl}/done`);
        expect(clicked.title).toBe("Done Page");
        expect(clicked.tab.canGoBack).toBe(true);

        const backed = (await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "back",
          }),
        )) as { url: string; title: string };
        expect(backed.url).toBe(`${baseUrl}/`);
        expect(backed.title).toBe("Demo App");

        // Typing or filling a disabled field fails instead of leaking text into the previous field.
        await kernel.run(
          unRun(kernel.home, "browser.act", {
            threadId: first.threadId,
            tabId,
            action: "fill",
            selector: "#name",
            value: "Keep",
          }),
        );
        const disabledFill = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "fill",
              selector: "#locked",
              value: "nope",
            }),
          ),
        );
        expect(disabledFill).toContain("disabled");
        const disabledType = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "type",
              selector: "#locked",
              value: "nope",
            }),
          ),
        );
        expect(disabledType).toContain("disabled");
        const nameAfterDisabled = (await kernel.run(
          unRun(kernel.home, "browser.eval", {
            threadId: first.threadId,
            tabId,
            expression: "document.querySelector('#name').value",
          }),
        )) as { value: unknown };
        expect(nameAfterDisabled.value).toBe("Keep");

        // Inherited disabled <fieldset> inputs/selects and disabled <option> are also rejected.
        const fieldsetFill = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "fill",
              selector: "#fs-input",
              value: "nope",
            }),
          ),
        );
        expect(fieldsetFill).toContain("disabled");
        const fieldsetSelect = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "select",
              selector: "#fs-select",
              value: "a",
            }),
          ),
        );
        expect(fieldsetSelect).toContain("disabled");
        const disabledOption = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "select",
              selector: "#plan",
              value: "blocked",
            }),
          ),
        );
        expect(disabledOption).toContain("disabled");

        // Selecting an enabled option sharing a value with an earlier disabled option picks the enabled index.
        await kernel.run(
          invoke("browser.act", {
            threadId: first.threadId,
            tabId,
            action: "select",
            selector: "#plan",
            value: "Dup Enabled",
          }),
        );
        if (useRealChromium) {
          const selectedOpt = (await kernel.run(
            invoke("browser.eval", {
              threadId: first.threadId,
              tabId,
              expression:
                "({ text: document.querySelector('#plan').selectedOptions[0].text, disabled: document.querySelector('#plan').selectedOptions[0].disabled })",
            }),
          )) as { value: { text: string; disabled: boolean } };
          expect(selectedOpt.value).toEqual({ text: "Dup Enabled", disabled: false });
        }

        // Reloading a #fragment URL (even with a pending fragment navigation) performs a real HTTP reload and preserves #section.
        const reqsBeforePendingFragReload = rootRequests;
        await kernel.run(
          invoke("browser.navigate", {
            threadId: first.threadId,
            tabId,
            url: `${baseUrl}/#section`,
          }),
        );
        await kernel.run(invoke("browser.reload", { threadId: first.threadId, tabId }));
        const reloadedFrag = (await kernel.run(
          invoke("browser.act", { threadId: first.threadId, tabId, action: "reload" }),
        )) as { url: string; ok: boolean };
        expect(reloadedFrag.ok).toBe(true);
        expect(reloadedFrag.url).toBe(`${baseUrl}/#section`);
        const reqsAfterReload = rootRequests;
        if (useRealChromium) {
          expect(reqsAfterReload).toBeGreaterThan(reqsBeforePendingFragReload);
        }
        // Snapshot after browser.reload -> act(reload) does not trigger an extra HTTP reload.
        await kernel.run(invoke("browser.snapshot", { threadId: first.threadId, tabId }));
        if (useRealChromium) {
          expect(rootRequests).toBe(reqsAfterReload);
        }

        // Clicking an unreachable link reports status="error", and a subsequent snapshot recovers.
        const badLinkErr = await kernel.run(
          why(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "click",
              selector: "#bad-link",
            }),
          ),
        );
        expect(badLinkErr).toContain("Navigation failed");
        const listedAfterBadClick = Schema.decodeUnknownSync(
          Schema.Struct({ tabs: Schema.Array(BrowserTab) }),
        )(await kernel.run(invoke("browser.list", { threadId: first.threadId })));
        expect(listedAfterBadClick.tabs.find((t) => t.tabId === tabId)?.status).toBe("error");
        const recoveredSnap = (await kernel.run(
          invoke("browser.snapshot", { threadId: first.threadId, tabId }),
        )) as { title: string; tab: { status: string } };
        expect(recoveredSnap.title).toBe("Demo App");
        expect(recoveredSnap.tab.status).toBe("ready");

        // A snapshot racing a click reads the page before or after it and never undoes the click.
        const [concClick, concSnap] = await Promise.all([
          kernel.run(
            invoke("browser.act", {
              threadId: first.threadId,
              tabId,
              action: "click",
              selector: "#next",
            }),
          ) as Promise<{ url: string; title: string }>,
          kernel.run(invoke("browser.snapshot", { threadId: first.threadId, tabId })) as Promise<{
            url: string;
            title: string;
          }>,
        ]);
        expect(concClick.url).toBe(`${baseUrl}/done`);
        expect([
          { url: `${baseUrl}/#section`, title: "Demo App" },
          { url: `${baseUrl}/done`, title: "Done Page" },
        ]).toContainEqual({ url: concSnap.url, title: concSnap.title });
        const afterBoth = (await kernel.run(
          invoke("browser.snapshot", { threadId: first.threadId, tabId }),
        )) as { url: string; title: string };
        expect(afterBoth.url).toBe(`${baseUrl}/done`);
        expect(afterBoth.title).toBe("Done Page");
        await kernel.run(
          invoke("browser.act", { threadId: first.threadId, tabId, action: "back" }),
        );

        // Screenshot produces a real PNG file inside the space data directory.
        const shot = (await kernel.run(
          unRun(kernel.home, "browser.screenshot", { threadId: first.threadId, tabId }),
        )) as { path: string; bytes: number; title: string };
        expect(shot.bytes).toBeGreaterThan(100);
        expect(shot.title).toBe("Demo App");
        const header = NodeFS.readFileSync(shot.path).subarray(0, 4);
        expect(header.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);

        // Verify browser_snapshot and browser_act work end-to-end through stdio MCP too.
        const mcpInteraction = await overMcp(
          kernel.home,
          async (request) => {
            const snapCall = (await request("tools/call", {
              name: "browser_snapshot",
              arguments: { threadId: first.threadId, tabId },
            })) as { isError?: boolean; content?: Array<{ type: string; text: string }> };
            const actCall = (await request("tools/call", {
              name: "browser_act",
              arguments: {
                threadId: first.threadId,
                tabId,
                action: "click",
                selector: "#next",
              },
            })) as { isError?: boolean; content?: Array<{ type: string; text: string }> };
            return {
              snapError: snapCall.isError ?? false,
              snap: JSON.parse(snapCall.content?.[0]?.text ?? "{}") as { title?: string },
              actError: actCall.isError ?? false,
              act: JSON.parse(actCall.content?.[0]?.text ?? "{}") as {
                url?: string;
                title?: string;
              },
            };
          },
          "auto-accept-edits",
        );
        expect(mcpInteraction.snapError).toBe(false);
        expect(mcpInteraction.snap.title).toBe("Demo App");
        expect(mcpInteraction.actError).toBe(false);
        expect(mcpInteraction.act.url).toBe(`${baseUrl}/done`);
        expect(mcpInteraction.act.title).toBe("Done Page");

        // Failed navigation reports status="error" on the tab rather than leaving it stuck loading.
        const badTab = Schema.decodeUnknownSync(Schema.Struct({ tab: BrowserTab }))(
          await kernel.run(
            invoke("browser.open", {
              threadId: first.threadId,
              url: useRealChromium ? "http://127.0.0.1:1/" : `${baseUrl}/fail-nav`,
              reuseExistingTab: false,
            }),
          ),
        );
        const navErr = await kernel.run(
          why(
            invoke("browser.snapshot", {
              threadId: first.threadId,
              tabId: badTab.tab.tabId,
            }),
          ),
        );
        expect(navErr).toContain("Navigation failed");
        const listedAfterFail = Schema.decodeUnknownSync(
          Schema.Struct({ tabs: Schema.Array(BrowserTab) }),
        )(await kernel.run(invoke("browser.list", { threadId: first.threadId })));
        const failedTab = listedAfterFail.tabs.find((t) => t.tabId === badTab.tab.tabId);
        expect(failedTab?.status).toBe("error");
        expect(failedTab?.error).toContain("Navigation failed");

        await kernel.run(unRun(kernel.home, "browser.close", { threadId: first.threadId, tabId }));
        await kernel.run(
          unRun(kernel.home, "browser.close", {
            threadId: first.threadId,
            tabId: badTab.tab.tabId,
          }),
        );
        await kernel.run(
          unRun(kernel.home, "browser.close", {
            threadId: second.threadId,
            tabId: opened2.tab.tabId,
          }),
        );
      } finally {
        server.close();
      }
    },
    SLOW.timeout,
  );

  const Work = Schema.Union([
    Schema.Struct({
      type: Schema.Literal("attached"),
      epoch: Schema.String,
      tabs: Schema.Array(Schema.Struct({ threadId: Schema.String, tabId: Schema.String })),
    }),
    Schema.Struct({
      type: Schema.Literal("ask"),
      id: Schema.Int,
      tab: Schema.Struct({ tabId: Schema.String, url: Schema.String, revision: Schema.Int }),
      ask: Schema.Struct({
        do: Schema.String,
        method: Schema.optional(Schema.String),
        delta: Schema.optional(Schema.Int),
      }),
    }),
    Schema.Struct({ type: Schema.Literal("release"), tabId: Schema.String }),
    Schema.Struct({
      type: Schema.Literal("signIns"),
      id: Schema.Int,
      ask: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ]);
  type Work = typeof Work.Type;

  const newThread = invoke("threads.create", {
    folder: null,
    modelSelection: scripted,
    accessMode: "auto-accept-edits",
  }).pipe(
    Effect.map(
      (made) => Schema.decodeUnknownSync(Schema.Struct({ threadId: Schema.String }))(made).threadId,
    ),
  );
  /** A desktop window that answers for the one page it shows, and what it was asked. */
  const fakeWindow = Effect.fnUntraced(function* (window: string, more: object = {}) {
    const client = yield* KernelClient.KernelClient;
    const seen = yield* Queue.unbounded<Work>();
    const page = { url: "", title: "Shown page", canGoBack: false, canGoForward: false };
    const answer = (work: Work): unknown => {
      if (work.type === "signIns") {
        const from = [{ source: "firefox", profile: "ana", name: "Firefox" }];
        const site = "monodrive.example";
        if (work.ask.do === "offer") return { site, from, icons: "/icons" };
        if (work.ask.do === "sites") return { sites: [{ site, signedIn: true }], icons: "/icons" };
        return work.ask.do === "import" ? { imported: 3, skipped: 1 } : {};
      }
      if (work.type !== "ask") return undefined;
      if (work.ask.do === "sync") page.url = work.tab.url;
      if (work.ask.do === "settle") return page;
      if (work.ask.do === "step") {
        Object.assign(page, { url: "http://127.0.0.1:4567/before", canGoForward: true });
        return true;
      }
      if (work.ask.do === "console") {
        const params = { type: "error", args: [{ value: "from the window" }] };
        return [{ method: "Runtime.consoleAPICalled", params, at: 0 }];
      }
      if (work.ask.method === "Runtime.evaluate") {
        const value = { elements: [], text: "What the person sees", truncated: false };
        return { result: { value } };
      }
      return null;
    };
    const following = yield* client["stream.subscribe"]({
      id: "browser.window",
      input: { window, ...more },
    }).pipe(
      Stream.runForEach(({ item }) =>
        Effect.gen(function* () {
          const work = Schema.decodeUnknownSync(Work)(item);
          yield* Queue.offer(seen, work);
          if (work.type !== "ask" && work.type !== "signIns") return;
          yield* invoke("browser.answer", { window, id: work.id, result: answer(work) });
        }),
      ),
      Effect.forkScoped,
    );
    const attached = yield* Queue.take(seen);
    if (attached.type !== "attached") throw new Error("A window attaches before anything else.");
    return { attached, seen, close: Fiber.interrupt(following) };
  });

  it(
    "gives an agent the page a window shows, and the hidden browser once no window is left",
    async () => {
      const outcome = await kernel.run(
        Effect.scoped(
          Effect.gen(function* () {
            const threadId = yield* newThread;
            const agent: Caller = { who: "agent", level: "auto-accept-edits", thread: threadId };
            const url = "http://127.0.0.1:4567/app";
            const first = yield* fakeWindow("window-one");
            const second = yield* fakeWindow("window-two");
            yield* invoke("browser.attend", { window: "window-one" });
            const { tabId } = tabOf(yield* invokeAs(agent, "browser.open", { url }));

            const read = (yield* invokeAs(agent, "browser.snapshot", {})) as {
              tab: { window: string };
              title: string;
              text: string;
              consoleErrors: ReadonlyArray<{ text: string }>;
            };
            const back = (yield* invokeAs(agent, "browser.act", { action: "back" })) as {
              ok: boolean;
              tab: { url: string; canGoForward: boolean };
            };
            const kept = tabOf(
              yield* invoke("browser.hold", { threadId, tabId, window: "window-two" }),
            );
            const taken = tabOf(
              yield* invoke("browser.hold", { threadId, tabId, window: "window-two", take: true }),
            );
            const released = yield* Queue.take(first.seen).pipe(
              Effect.repeat({ until: ({ type }) => type === "release" }),
            );
            const byAgent = yield* why(
              invokeAs(agent, "browser.hold", { threadId, tabId, window: "window-two" }),
            );

            const loose = yield* Deferred.make<void>();
            const client = yield* KernelClient.KernelClient;
            yield* client["stream.subscribe"]({ id: "browser.tabs", input: { threadId } }).pipe(
              Stream.map(({ item }) => decodeEvent(item)),
              Stream.filter(
                (event) =>
                  (event.type === "updated" && event.tab.window === null) ||
                  (event.type === "snapshot" && event.tabs.every(({ window }) => window === null)),
              ),
              Stream.runForEach(() => Deferred.succeed(loose, undefined)),
              Effect.forkScoped,
            );
            yield* first.close;
            yield* second.close;
            yield* Deferred.await(loose);
            const hidden = (yield* invokeAs(agent, "browser.snapshot", {})) as {
              title: string;
              tab: { window: string | null };
            };

            // The window comes back with the page it kept, and with one from an older kernel.
            const page = { threadId, title: "Kept", revision: 7, openedBy: "person" };
            const again = yield* fakeWindow("window-two", {
              epoch: "an older kernel",
              kept: [
                { ...page, tabId, url },
                { ...page, tabId: "tab-forgotten", url: "http://127.0.0.1:4567/kept" },
              ],
            });
            const sameEpoch = yield* fakeWindow("window-one", {
              epoch: again.attached.epoch,
              kept: [{ ...page, tabId: "tab-closed", url }],
            });
            const { tabs } = Schema.decodeUnknownSync(
              Schema.Struct({ tabs: Schema.Array(BrowserTab) }),
            )(yield* invoke("browser.list", { threadId }));
            return {
              tabId,
              read,
              back,
              kept,
              taken,
              released,
              byAgent,
              hidden,
              again: again.attached.tabs.map((tab) => tab.tabId),
              sameEpoch: sameEpoch.attached.tabs,
              tabs,
            };
          }),
        ),
      );

      expect(outcome.read).toMatchObject({
        title: "Shown page",
        text: "What the person sees",
        tab: { window: "window-one" },
      });
      expect(outcome.read.consoleErrors.map(({ text }) => text)).toEqual(["from the window"]);
      expect(outcome.back).toMatchObject({
        ok: true,
        tab: { url: "http://127.0.0.1:4567/before", canGoForward: true },
      });
      expect(outcome.kept.window).toBe("window-one");
      expect(outcome.taken.window).toBe("window-two");
      expect(outcome.released).toMatchObject({ type: "release", tabId: outcome.tabId });
      expect(outcome.byAgent).toContain("not available to agents");
      expect(outcome.hidden).toMatchObject({ title: "Demo App", tab: { window: null } });
      expect(outcome.again).toEqual([outcome.tabId, "tab-forgotten"]);
      expect(outcome.sameEpoch).toEqual([]);
      expect(outcome.tabs.map(({ tabId }) => tabId)).toEqual([outcome.tabId, "tab-forgotten"]);
    },
    SLOW.timeout,
  );

  it(
    "keeps a project's agents out of the browser once a person says so, and lets them back in",
    async () => {
      const outcome = await kernel.run(
        Effect.gen(function* () {
          const threadId = yield* newThread;
          const { projectId } = (yield* invoke("threads.exists", { threadId })) as {
            projectId: string;
          };
          const agent: Caller = { who: "agent", level: "auto-accept-edits", thread: threadId };
          const open = { url: "http://127.0.0.1:4567/app" };
          const change = (agents: boolean | null) =>
            invoke("browser.projectAccess", { projectId, agents });
          const byAgent = yield* why(
            invokeAs({ ...agent, level: "full-access" }, "browser.projectAccess", {
              projectId,
              agents: true,
            }),
          );
          const off = yield* change(false);
          const refused = yield* why(invokeAs(agent, "browser.open", open));
          const person = tabOf(yield* invoke("browser.open", { threadId, ...open }));
          const back = yield* change(null);
          const opened = tabOf(yield* invokeAs(agent, "browser.open", open));
          return { byAgent, off, refused, person, back, opened };
        }),
      );
      expect(outcome.byAgent).toContain("not available to agents");
      expect(outcome.off).toEqual({ agents: false, setting: true });
      expect(outcome.refused).toContain("can’t use the browser in this project");
      expect(outcome.person.openedBy).toBe("person");
      expect(outcome.back).toEqual({ agents: null, setting: true });
      expect(outcome.opened.url).toBe("http://127.0.0.1:4567/app");
    },
    SLOW.timeout,
  );

  it(
    "asks a window here for another browser's sign-ins, for a person alone",
    async () => {
      const chosen = { source: "firefox", profile: "ana", sites: ["monodrive.example"] };
      const outcome = await kernel.run(
        Effect.scoped(
          Effect.gen(function* () {
            const nobody = yield* why(invoke("browser.importSignIns", chosen));
            const window = yield* fakeWindow("window-signs", { draws: false });
            const imported = yield* invoke("browser.importSignIns", chosen);
            const work = yield* Queue.take(window.seen);
            yield* invoke("browser.importSignIns", { source: "firefox", profile: "ana" });
            const everything = yield* Queue.take(window.seen);
            yield* invoke("browser.clearData", {});
            const cleared = yield* Queue.take(window.seen);
            const page = { url: "https://app.monodrive.example/inbox" };
            const offered = yield* invoke("browser.signInOffer", page);
            const nearby = yield* invoke("browser.signInOffer", { url: "http://localhost:4567/" });
            yield* invoke("browser.declineSignIn", { site: "monodrive.example" });
            const declined = yield* invoke("browser.signInOffer", page);
            const threadId = yield* newThread;
            const agent: Caller = { who: "agent", level: "full-access", thread: threadId };
            const byAgent = yield* why(invokeAs(agent, "browser.importSignIns", chosen));
            const clearedByAgent = yield* why(invokeAs(agent, "browser.clearData", {}));
            const tab = tabOf(
              yield* invoke("browser.open", { threadId, url: "http://127.0.0.1:4567/app" }),
            );
            yield* invoke("browser.snapshot", { threadId, tabId: tab.tabId });
            const { tabs } = (yield* invoke("browser.list", { threadId })) as {
              tabs: ReadonlyArray<{ window: string | null }>;
            };
            return {
              nobody,
              imported,
              work,
              everything,
              cleared,
              offered,
              nearby,
              declined,
              byAgent,
              clearedByAgent,
              tabs,
            };
          }),
        ),
      );
      expect(outcome.nobody).toContain("Open this space in the Unblock app");
      expect(outcome.imported).toEqual({ imported: 3, skipped: 1 });
      expect(outcome.work).toMatchObject({ type: "signIns", ask: { do: "import", ...chosen } });
      expect(outcome.byAgent).toContain("not available to agents");
      expect(outcome.everything).toMatchObject({
        ask: { do: "import", source: "firefox", profile: "ana" },
      });
      expect(outcome.everything).not.toHaveProperty("ask.sites");
      expect(outcome.cleared).toMatchObject({ type: "signIns", ask: { do: "clear" } });
      expect(outcome.clearedByAgent).toContain("not available to agents");
      expect(outcome.offered).toMatchObject({ offer: { site: "monodrive.example" } });
      expect(outcome.nearby).toEqual({ offer: null });
      expect(outcome.declined).toEqual({ offer: null });
      expect(outcome.tabs.map(({ window }) => window)).toEqual([null]);
    },
    SLOW.timeout,
  );

  it(
    "carries a page's connection to what runs on this machine, for a person with full access",
    async () => {
      const server = NodeNet.createServer((socket) => {
        socket.once("data", (bytes) => socket.end(`echo:${bytes.toString("utf8")}`));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as NodeNet.AddressInfo;
      const Item = Schema.Struct({
        type: Schema.Literals(["open", "data", "end"]),
        data: Schema.optional(Schema.String),
        error: Schema.optional(Schema.NullOr(Schema.String)),
      });
      const tunnel = (id: string, to: number, level: Caller["level"]) =>
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          return yield* client["stream.subscribe"]({
            id: "browser.tunnel",
            input: { id, host: "127.0.0.1", port: to },
            caller: { level },
          }).pipe(
            Stream.map(({ item }) => Schema.decodeUnknownSync(Item)(item)),
            Stream.tap(({ type }) =>
              type === "open"
                ? invoke("browser.tunnelWrite", {
                    id,
                    data: Buffer.from("hello").toString("base64"),
                  })
                : Effect.void,
            ),
            Stream.runCollect,
          );
        });
      try {
        const items = await kernel.run(tunnel("tunnel-one", port, "full-access"));
        expect(items.map(({ type }) => type)).toEqual(["open", "data", "end"]);
        expect(Buffer.from(items[1]?.data ?? "", "base64").toString("utf8")).toBe("echo:hello");
        const closed = await kernel.run(
          why(invoke("browser.tunnelWrite", { id: "tunnel-one", data: "" })),
        );
        expect(closed).toContain("closed");
        const dead = await kernel.run(tunnel("tunnel-two", 1, "full-access"));
        expect(dead.map(({ type }) => type)).toEqual(["end"]);
        expect(dead[0]?.error).toContain("ECONNREFUSED");
        const refused = await kernel.run(
          tunnel("tunnel-three", port, "auto-accept-edits").pipe(Effect.flip),
        );
        expect(String(refused.message)).toContain("full access");
      } finally {
        server.close();
      }
    },
    SLOW.timeout,
  );
});
