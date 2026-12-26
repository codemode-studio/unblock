import * as NodePath from "node:path";

import { AccessLevel, mayGrant } from "@unblock/contracts/caller";
import { Calls, Command, DataDirectory, Extension, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Driver from "./driver.ts";
import * as Sessions from "./sessions.ts";

type Caller = NonNullable<Calls.As["for"]>;

const agents = ["palette", "cli", "agent"] as const;
const people = ["palette", "cli"] as const;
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
  expose: ["cli", "agent"],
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
  expose: ["cli"],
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
  expose: ["cli"],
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
  expose: ["cli"],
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
    consoleErrors: Schema.Array(Driver.ConsoleEntry),
  }),
});

const Act = Command.make("browser.act", {
  title: "Interact with a browser page",
  description:
    "Clicks, fills, types, presses keys, selects, hovers, scrolls, waits, or navigates a tab using @eN refs or CSS selectors.",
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
  expose: ["cli"],
  input: Schema.Struct({
    threadId: ThreadId,
    tabId: TabId,
    revision: Schema.Int,
    status: Schema.Literals(["loading", "ready", "error"]),
    url: Schema.optional(Url),
    title: Schema.optional(Schema.String.check(Schema.isMaxLength(Sessions.MAX_TITLE_LENGTH))),
    error: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2_048)))),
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

const ownerOf = (caller: Caller): Sessions.TabOwner =>
  caller.who === "agent" ? "agent" : "person";

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const { path: dataDir } = yield* DataDirectory;
    const sessions = yield* Sessions.make;
    const syncPage = (tab: Sessions.BrowserTab, meta: Driver.PageMetadata) =>
      sessions
        .reportStatus({
          threadId: tab.threadId,
          tabId: tab.tabId,
          revision: tab.revision,
          status: "ready",
          url: meta.url,
          title: meta.title,
        })
        .pipe(Effect.map((updated) => updated ?? tab));

    const driver = yield* Driver.makeCdpDriver({
      capturesDir: NodePath.join(dataDir, "captures"),
      resolveTab: (threadId, tabId) =>
        Effect.runPromise(
          sessions
            .get(threadId, tabId)
            .pipe(Effect.catchTag("CommandFailure", () => Effect.succeed(null))),
        ),
      onSynced: (tab, meta) => Effect.runPromise(syncPage(tab, meta)),
      onNavigationError: (tab, reason) =>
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

    const lookUp = (threadId: string, caller: Caller) =>
      calls
        .run("threads.exists", { threadId }, { who: "automation", level: "read-only", for: caller })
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
        return { tab };
      }),
    );

    yield* Command.handle(Back, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        return yield* sessions.back(threadId, input.tabId);
      }),
    );

    yield* Command.handle(Forward, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        return yield* sessions.forward(threadId, input.tabId);
      }),
    );

    yield* Command.handle(Reload, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* ensureThread(threadId, caller, "write");
        const result = yield* sessions.reload(threadId, input.tabId);
        if (result.reloaded) driver.markReload(threadId, result.tab.tabId);
        return result;
      }),
    );

    yield* Command.handle(Close, (input, caller) =>
      Effect.gen(function* () {
        const threadId = yield* threadOf(caller, input.threadId, "write");
        yield* mayChange(threadId, caller);
        const closed = yield* sessions.close(threadId, input.tabId);
        if (closed) yield* driver.closeTab(threadId, input.tabId);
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
        const prepare =
          input.action === "back"
            ? (current: Sessions.BrowserTab) =>
                Effect.runPromise(
                  sessions
                    .back(threadId, current.tabId)
                    .pipe(Effect.map((s) => ({ tab: s.tab, ok: s.navigated }))),
                )
            : input.action === "forward"
              ? (current: Sessions.BrowserTab) =>
                  Effect.runPromise(
                    sessions
                      .forward(threadId, current.tabId)
                      .pipe(Effect.map((s) => ({ tab: s.tab, ok: s.navigated }))),
                  )
              : input.action === "reload"
                ? (current: Sessions.BrowserTab) =>
                    Effect.runPromise(
                      sessions
                        .reload(threadId, current.tabId)
                        .pipe(Effect.map((r) => ({ tab: r.tab, ok: r.reloaded }))),
                    )
                : undefined;
        return yield* driver.act(tab, {
          action: input.action,
          ref: input.ref,
          selector: input.selector,
          value: input.value,
          key: input.key,
          deltaY: input.deltaY,
          waitMs: input.waitMs,
          prepare,
        });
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
        const { tabId, revision, status, url, title, error } = input;
        const tab = yield* sessions.reportStatus({
          threadId,
          tabId,
          revision,
          status,
          url,
          title,
          error,
        });
        return { tab };
      }),
    );

    yield* Stream.handle(Tabs, (input, { after }) => sessions.subscribe(input.threadId, after));
  }),
});
