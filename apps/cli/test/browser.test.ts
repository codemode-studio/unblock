import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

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
  reveal: Schema.Boolean,
  revealSeq: Schema.Int,
});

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

describe("browser extension", () => {
  beforeAll(async () => {
    kernel = await start("browser");
    await kernel.run(untilBrowser);
  }, SLOW.timeout);

  afterAll(async () => {
    await kernel?.stop();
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
            yield* Queue.take(queue);

            const forward = Schema.decodeUnknownSync(
              Schema.Struct({ tab: BrowserTab, navigated: Schema.Boolean }),
            )(yield* unRun(kernel.home, "browser.forward", { threadId, tabId: opened.tab.tabId }));
            yield* Queue.take(queue);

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
              forward,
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
      expect(observed.navigated.canGoBack).toBe(true);
      expect(observed.afterNav.type).toBe("updated");
      expect(observed.reported?.title).toBe("Docs Home");
      expect(observed.reported?.status).toBe("ready");
      expect(observed.afterReport.type).toBe("updated");
      expect(observed.back.navigated).toBe(true);
      expect(observed.back.tab.url).toBe("http://127.0.0.1:4123/home");
      expect(observed.forward.tab.url).toBe("http://127.0.0.1:4123/docs");
      expect(observed.reloaded.reloaded).toBe(true);
      expect(observed.reloaded.tab.revision).toBeGreaterThan(observed.forward.tab.revision);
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

      expect(mcp.browserTools).toEqual(["browser_close", "browser_list", "browser_open"]);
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
    },
    SLOW.timeout,
  );
});
