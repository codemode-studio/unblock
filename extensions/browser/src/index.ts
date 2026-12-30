import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { AccessLevel, linkConnection, mayGrant } from "@unblock/contracts/caller";
import { Calls, Command, DataDirectory, Extension, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import * as Chromium from "./chromium.ts";
import * as Driver from "./driver.ts";
import { ConsoleEntry } from "./page.ts";
import * as Sessions from "./sessions.ts";
import * as Tunnel from "./tunnel.ts";
import * as Windows from "./windows.ts";

type Caller = NonNullable<Calls.As["for"]>;

const agents = ["palette", "cli", "agent", "link"] as const;
const people = ["palette", "cli", "link"] as const;
const clients = ["cli", "link"] as const;
const ThreadId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const TabId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
const Url = Schema.String.check(Schema.isMaxLength(Sessions.MAX_URL_LENGTH));

const List = Command.make("browser.list", {
  title: "List browser tabs",
  description: "A thread's browser tabs with their URL, title and load status.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
  }),
  output: Schema.Struct({ tabs: Schema.Array(Sessions.BrowserTab) }),
});

const Open = Command.make("browser.open", {
  title: "Open a browser tab",
  description:
    "Shows url in a thread's browser panel. Reuses your tab, or tabId's; reuseExistingTab false opens another.",
  access: "write",
  expose: ["cli", "agent", "link"],
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    url: Schema.optional(Url),
    tabId: Schema.optional(TabId),
    reuseExistingTab: Schema.optional(Schema.Boolean),
    reveal: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Navigate = Command.make("browser.navigate", {
  title: "Navigate a browser tab",
  description: "Loads url in a thread's browser tab.",
  access: "write",
  expose: people,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    url: Url,
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Back = Command.make("browser.back", {
  title: "Go back in browser",
  description: "Navigates back one entry in a thread's browser tab history.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, navigated: Schema.Boolean }),
});

const Forward = Command.make("browser.forward", {
  title: "Go forward in browser",
  description: "Navigates forward one entry in a thread's browser tab history.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, navigated: Schema.Boolean }),
});

const Reload = Command.make("browser.reload", {
  title: "Reload a browser tab",
  description: "Reloads the current page in a thread's browser tab.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab, reloaded: Schema.Boolean }),
});

const Close = Command.make("browser.close", {
  title: "Close a browser tab",
  description: "Closes a browser tab in a thread.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: TabId,
  }),
  output: Schema.Struct({ closed: Schema.Boolean }),
});

const Snapshot = Command.make("browser.snapshot", {
  title: "Snapshot a browser page",
  description:
    "Reads a tab's interactive elements (with @eN refs), visible text, and console errors.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    maxElements: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    maxTextChars: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16_000 })),
    ),
    includeConsole: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    elements: Schema.Array(Driver.SnapshotElement),
    text: Schema.String,
    truncated: Schema.Boolean,
    consoleErrors: Schema.Array(ConsoleEntry),
  }),
});

const Act = Command.make("browser.act", {
  title: "Interact with a browser page",
  description:
    "Clicks, fills, types, presses keys, selects, hovers, scrolls, waits, navigates or answers a dialog (accept, dismiss) in a tab, using @eN refs or CSS selectors.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    action: Driver.ActionKind,
    ref: Schema.optional(Schema.String.check(Schema.isMaxLength(32))),
    selector: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
    value: Schema.optional(Schema.String.check(Schema.isMaxLength(16_384))),
    key: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
    deltaY: Schema.optional(Schema.Number),
    waitMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15_000 }))),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    ok: Schema.Boolean,
  }),
});

const Screenshot = Command.make("browser.screenshot", {
  title: "Screenshot a browser page",
  description: "Saves a PNG screenshot of a tab and returns its file path.",
  access: "read",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    fullPage: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    path: Schema.String,
    bytes: Schema.Int,
    url: Schema.String,
    title: Schema.String,
  }),
});

const Eval = Command.make("browser.eval", {
  title: "Evaluate JS in a browser page",
  description: "Evaluates a JavaScript expression in a tab and returns its JSON value.",
  access: "write",
  expose: agents,
  input: Schema.Struct({
    threadId: Schema.optional(ThreadId.annotate({ description: "Omit for your own thread." })),
    tabId: Schema.optional(TabId),
    expression: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
  }),
  output: Schema.Struct({
    tab: Sessions.BrowserTab,
    url: Schema.String,
    title: Schema.String,
    value: Schema.Unknown,
    truncated: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
});

const ReportStatus = Command.make("browser.reportStatus", {
  title: "Report browser tab state",
  description: "Updates a tab's load status, URL, title or error from the client rendering it.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: ThreadId,
    tabId: TabId,
    revision: Schema.Int,
    status: Schema.Literals(["loading", "ready", "error"]),
    url: Schema.optional(Url),
    title: Schema.optional(Schema.String.check(Schema.isMaxLength(Sessions.MAX_TITLE_LENGTH))),
    error: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048)))),
    canGoBack: Schema.optional(Schema.Boolean),
    canGoForward: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Schema.NullOr(Sessions.BrowserTab) }),
});

const Tabs = Stream.make("browser.tabs", {
  title: "Browser tabs as they change",
  description:
    "A thread's browser tabs, or all tabs when threadId is omitted: snapshot, then changes.",
  input: Schema.Struct({ threadId: Schema.optional(ThreadId) }),
  item: Sessions.TabEvent,
  access: "read",
});

const Hold = Command.make("browser.hold", {
  title: "Show a browser tab in a window",
  description:
    "Opens the tab's page in this desktop window. take moves it here from the window that has it, which loads it again.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    threadId: ThreadId,
    tabId: TabId,
    window: Windows.WindowId,
    take: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({ tab: Sessions.BrowserTab }),
});

const Attend = Command.make("browser.attend", {
  title: "Use a window's browser",
  description: "Says a person uses this desktop window, so tabs agents open next load there.",
  access: "write",
  expose: clients,
  input: Schema.Struct({ window: Windows.WindowId }),
  output: Schema.Struct({}),
});

const Answer = Command.make("browser.answer", {
  title: "Answer for a page",
  description: "What a page in a desktop window answered to an ask from browser.window.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    window: Windows.WindowId,
    id: Schema.Int,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.String.check(Schema.isMaxLength(2_048))),
  }),
  output: Schema.Struct({}),
});

const TunnelWrite = Command.make("browser.tunnelWrite", {
  title: "Write to a browser tunnel",
  description: "Sends base64 bytes into a connection browser.tunnel opened, or ends it.",
  access: "write",
  expose: clients,
  input: Schema.Struct({
    id: Tunnel.TunnelId,
    data: Schema.optional(Tunnel.Data),
    end: Schema.optional(Schema.Boolean),
  }),
  output: Schema.Struct({}),
});

const WindowWork = Stream.make("browser.window", {
  title: "Pages a desktop window shows",
  description:
    "Attaches a desktop window that can show pages and streams what its pages should do. It answers with browser.answer. Only a person with full access can attach one.",
  access: "write",
  input: Schema.Struct({
    window: Windows.WindowId,
    /** The epoch it was last attached in, and the pages it still has open. */
    epoch: Schema.optional(Schema.String),
    kept: Schema.optional(
      Schema.Array(Windows.Kept).check(Schema.isMaxLength(Sessions.MAX_TABS_PER_THREAD * 16)),
    ),
  }),
  item: Windows.Work,
});

const TunnelOpen = Stream.make("browser.tunnel", {
  title: "A connection from this machine",
  description:
    "Connects to host and port from this machine and streams its base64 bytes, so a page shown on a linked machine can load what runs here. Only a person with full access can open one.",
  access: "write",
  input: Schema.Struct({
    id: Tunnel.TunnelId,
    host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
    port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  }),
  item: Tunnel.TunnelItem,
});

const fail = (reason: string) => new Command.Failure({ reason });
const Exists = Schema.Struct({ exists: Schema.Boolean, accessMode: Schema.optional(AccessLevel) });

const threadOf = (
  caller: Caller,
  given: string | undefined,
  scope: "list" | "inspect" | "write",
): Effect.Effect<string, Command.Failure> => {
  const threadId = given ?? caller.thread;
  if (threadId === undefined) {
    return Effect.fail(fail("Pass threadId: only a thread's own agent can leave it out."));
  }
  if (
    scope !== "list" &&
    caller.who === "agent" &&
    caller.thread !== undefined &&
    caller.thread !== threadId
  ) {
    return Effect.fail(
      fail(
        scope === "write"
          ? `An agent can change only its own thread's browser, not thread ${threadId}.`
          : `An agent can inspect only its own thread's browser, not thread ${threadId}.`,
      ),
    );
  }
  return Effect.succeed(threadId);
};

/** A person here or at a linked machine: never an agent, whoever it works for. */
const isPerson = (caller: Caller) =>
  linkConnection(caller) || (caller.origin === undefined && (caller.who ?? "person") === "person");

const onlyPeople = (caller: Caller, does: string) =>
  isPerson(caller) && caller.level === "full-access"
    ? Effect.void
    : Effect.fail(fail(`Only a person with full access can ${does}.`));

const ownerOf = (caller: Caller): Sessions.TabOwner =>
  caller.who === "agent" && !isPerson(caller) ? "agent" : "person";

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const { path: dataDir } = yield* DataDirectory;
    const sessions = yield* Sessions.make;
    const windows = Windows.make(NodeCrypto.randomUUID());
    const tunnels = Tunnel.make();
    const hidden = yield* Chromium.makeHidden();

    /** The page the tab has open now, if any. */
    const livePage = (tab: Sessions.BrowserTab) =>
      tab.window !== null && windows.has(tab.window)
        ? windows.page(tab.window)
        : hidden.get(tab.threadId, tab.tabId);

    const driver = Driver.make({
      capturesDir: NodePath.join(dataDir, "captures"),
      current: sessions.find,
      pageOf: async (tab) => {
        const { threadId, tabId } = tab;
        const live = livePage(tab);
        if (live !== undefined) return live;
        const window = windows.latest();
        if (window === undefined) {
          return hidden.open(threadId, tabId, () => sessions.find(threadId, tabId) === undefined);
        }
        await Effect.runPromise(sessions.setWindow(threadId, tabId, window));
        return windows.page(window);
      },
      loaded: (tab, state) =>
        Effect.runPromise(
          sessions
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              revision: tab.revision,
              status: "ready",
              ...state,
            })
            .pipe(Effect.map((updated) => updated ?? tab)),
        ),
      failed: (tab, reason) =>
        Effect.runPromise(
          sessions
            .reportStatus({
              threadId: tab.threadId,
              tabId: tab.tabId,
              revision: tab.revision,
              status: "error",
              error: reason.slice(0, 2_048),
            })
            .pipe(Effect.asVoid),
        ),
    });

    /** Has the page the tab already has open follow it, without waiting for it to load. */
    const follow = (tab: Sessions.BrowserTab) =>
      Effect.sync(() => {
        livePage(tab)
          ?.sync(tab)
          .catch(() => undefined);
      });

    const lookUp = (threadId: string, caller: Caller) =>
      calls
        .run(
          "threads.exists",
          { threadId },
          { who: "automation", level: caller.level, for: caller },
        )
        .pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Exists)),
          Effect.mapError((error) => fail(error.message)),
        );
    /** Changing what a thread's agent sees takes at least the access its work has. */
    const mayChange = (threadId: string, caller: Caller) =>
      Effect.tap(lookUp(threadId, caller), ({ accessMode }) =>
        accessMode === undefined || mayGrant(caller, accessMode)
          ? Effect.void
          : Effect.fail(
              fail(
                `Thread ${threadId} works at ${accessMode}, so changing its browser needs that level; this caller has ${caller.level}.`,
              ),
            ),
      );
    const ensureThread = (threadId: string, caller: Caller, scope: "inspect" | "write") =>
      Effect.flatMap(
        scope === "write" ? mayChange(threadId, caller) : lookUp(threadId, caller),
        ({ exists }) =>
          exists ? Effect.void : Effect.fail(fail(`Thread ${threadId} was not found.`)),
      );

    yield* Command.handle(List, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "list");
        yield* ensureThread(threadId, caller, "inspect");
        return { tabs: sessions.list(threadId) };
      }),
    );

    yield* Command.handle(Open, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.open({
          threadId,
          url: input.url,
          tabId: input.tabId,
          reuseExistingTab: input.reuseExistingTab,
          reveal: input.reveal,
          openedBy: ownerOf(caller),
        });
        yield* follow(tab);
        return { tab };
      }),
    );

    yield* Command.handle(Navigate, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.navigate({
          threadId,
          tabId: input.tabId,
          url: input.url,
        });
        yield* follow(tab);
        return { tab };
      }),
    );

    const step = (delta: -1 | 1) =>
      Effect.fnUntraced(function* (
        input: { readonly threadId?: string | undefined; readonly tabId?: string | undefined },
        caller: Caller,
      ) {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        if (livePage(tab) === undefined) return { tab, navigated: false };
        const { tab: now, navigated } = yield* driver.step(tab, delta);
        return { tab: now, navigated };
      });
    yield* Command.handle(Back, step(-1));
    yield* Command.handle(Forward, step(1));

    yield* Command.handle(Reload, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const result = yield* sessions.reload(threadId, input.tabId);
        yield* follow(result.tab);
        return result;
      }),
    );

    yield* Command.handle(Close, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* mayChange(threadId, caller);
        const tab = sessions.find(threadId, input.tabId);
        const closed = yield* sessions.close(threadId, input.tabId);
        if (tab?.window) windows.release(tab.window, threadId, input.tabId);
        yield* Effect.promise(() => hidden.close(threadId, input.tabId));
        return { closed };
      }),
    );

    yield* Command.handle(Snapshot, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "inspect");
        yield* ensureThread(threadId, caller, "inspect");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.snapshot(tab, {
          maxElements: input.maxElements,
          maxTextChars: input.maxTextChars,
          includeConsole: input.includeConsole,
        });
      }),
    );

    yield* Command.handle(Act, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        if (input.action === "reload") yield* sessions.reload(threadId, tab.tabId);
        return yield* driver.act(tab, input);
      }),
    );

    yield* Command.handle(Screenshot, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "inspect");
        yield* ensureThread(threadId, caller, "inspect");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.screenshot(tab, { fullPage: input.fullPage });
      }),
    );

    yield* Command.handle(Eval, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const tab = yield* sessions.get(threadId, input.tabId);
        return yield* driver.evaluate(tab, input.expression);
      }),
    );

    yield* Command.handle(ReportStatus, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* mayChange(threadId, caller);
        return { tab: yield* sessions.reportStatus({ ...input, threadId }) };
      }),
    );

    yield* Command.handle(Hold, ({ threadId, tabId, window, take }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "show a page in a window");
        yield* ensureThread(threadId, caller, "write");
        if (!windows.used(window)) return yield* fail("This window is not attached. Try again.");
        const tab = yield* sessions.get(threadId, tabId);
        const holder = tab.window !== null && windows.has(tab.window) ? tab.window : null;
        if (holder === window || (holder !== null && take !== true)) return { tab };
        const held = yield* sessions.setWindow(threadId, tabId, window);
        if (holder !== null) windows.release(holder, threadId, tabId);
        yield* Effect.promise(() => hidden.close(threadId, tabId));
        return { tab: held };
      }),
    );

    yield* Command.handle(Attend, ({ window }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "use a window's browser");
        windows.used(window);
        return {};
      }),
    );

    yield* Command.handle(Answer, ({ window, id, result, error }, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "answer for a page");
        windows.answer(window, id, { result, error });
        return {};
      }),
    );

    yield* Command.handle(TunnelWrite, (input, caller) =>
      Effect.gen(function* () {
        yield* onlyPeople(caller, "use a browser tunnel");
        yield* tunnels.write(input);
        return {};
      }),
    );

    yield* Stream.handle(TunnelOpen, (input, { caller }) =>
      EffectStream.unwrap(
        Effect.as(onlyPeople(caller, "open a browser tunnel"), tunnels.open(input)),
      ),
    );

    yield* Stream.handle(WindowWork, ({ window, epoch, kept = [] }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          yield* onlyPeople(caller, "attach a window");
          for (const page of kept) {
            const tab = sessions.find(page.threadId, page.tabId);
            if (tab === undefined) {
              // A tab this kernel had is closed. One an earlier kernel had comes back.
              if (epoch === windows.epoch) continue;
              const { exists } = yield* lookUp(page.threadId, caller);
              if (exists) yield* sessions.restore(window, page);
            } else if (tab.window === null) {
              yield* sessions.setWindow(page.threadId, page.tabId, window);
              yield* Effect.promise(() => hidden.close(page.threadId, page.tabId));
            }
          }
          const held = () => sessions.list().filter((tab) => tab.window === window);
          const detached = Effect.suspend(() =>
            Effect.forEach(
              held(),
              (tab) => sessions.setWindow(tab.threadId, tab.tabId, null).pipe(Effect.ignore),
              { discard: true },
            ),
          );
          return windows.attach(window, held, detached);
        }),
      ),
    );

    yield* Stream.handle(Tabs, (input, { after }) => sessions.subscribe(input.threadId, after));
  }),
});
