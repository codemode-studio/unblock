import { Command, Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

export const MAX_TABS_PER_THREAD = 16;
export const MAX_URL_LENGTH = 2_048;
export const MAX_TITLE_LENGTH = 512;
const HISTORY_LIMIT = 100;
const REPLAY_LIMIT = 256;

export const TabStatus = Schema.Literals(["idle", "loading", "ready", "error"]);
export type TabStatus = typeof TabStatus.Type;

export const TabOwner = Schema.Literals(["person", "agent"]);
export type TabOwner = typeof TabOwner.Type;

export const BrowserTab = Schema.Struct({
  tabId: Schema.String,
  threadId: Schema.String,
  url: Schema.NullOr(Schema.String),
  title: Schema.String,
  status: TabStatus,
  error: Schema.NullOr(Schema.String),
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  revision: Schema.Int,
  openedBy: TabOwner,
  reveal: Schema.Boolean,
  revealSeq: Schema.Int,
  updatedAt: Schema.String,
});
export type BrowserTab = typeof BrowserTab.Type;

export const TabEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    tabs: Schema.Array(BrowserTab),
  }),
  Schema.Struct({
    type: Schema.Literal("updated"),
    tab: BrowserTab,
  }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    threadId: Schema.String,
    tabId: Schema.String,
  }),
]);
export type TabEvent = typeof TabEvent.Type;

interface TabState {
  readonly tabId: string;
  readonly threadId: string;
  history: Array<string>;
  historyIndex: number;
  title: string;
  status: TabStatus;
  error: string | null;
  revision: number;
  openedBy: TabOwner;
  reveal: boolean;
  revealSeq: number;
  updatedAt: string;
}

interface RecordedEvent {
  readonly sequence: number;
  readonly threadId: string;
  readonly item: Extract<TabEvent, { readonly type: "updated" | "closed" }>;
}

const fail = (reason: string) => new Command.Failure({ reason });
const now = () => new Date().toISOString();

export const normalizeUrl = (raw: string): Effect.Effect<string, Command.Failure> =>
  Effect.suspend(() => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return Effect.fail(fail("Enter a URL to open in the browser."));
    if (trimmed.length > MAX_URL_LENGTH) {
      return Effect.fail(fail(`URL exceeds the ${MAX_URL_LENGTH} character limit.`));
    }
    if (/\s/.test(trimmed) || [...trimmed].some((char) => char < " " || char === "\u007f")) {
      return Effect.fail(fail("URL cannot contain spaces or control characters."));
    }
    const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed)?.[1]?.toLowerCase();
    if (scheme !== undefined && scheme !== "http" && scheme !== "https") {
      return Effect.fail(
        fail(`Unsupported URL scheme "${scheme}:". Only http and https URLs are allowed.`),
      );
    }
    const candidate = scheme === undefined ? `http://${trimmed}` : trimmed;
    const parsed = URL.parse(candidate);
    if (
      parsed === null ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.hostname.length === 0
    ) {
      return Effect.fail(fail(`"${trimmed}" is not a valid http or https URL.`));
    }
    return Effect.succeed(parsed.href);
  });

const hostOf = (url: string | null): string => {
  if (url === null) return "Browser";
  const parsed = URL.parse(url);
  return parsed?.host || "Browser";
};

const snapshotOf = (tab: TabState): BrowserTab => ({
  tabId: tab.tabId,
  threadId: tab.threadId,
  url: tab.historyIndex >= 0 ? (tab.history[tab.historyIndex] ?? null) : null,
  title: tab.title,
  status: tab.status,
  error: tab.error,
  canGoBack: tab.historyIndex > 0,
  canGoForward: tab.historyIndex >= 0 && tab.historyIndex + 1 < tab.history.length,
  revision: tab.revision,
  openedBy: tab.openedBy,
  reveal: tab.reveal,
  revealSeq: tab.revealSeq,
  updatedAt: tab.updatedAt,
});

const pushHistory = (tab: TabState, url: string) => {
  const current = tab.historyIndex >= 0 ? tab.history[tab.historyIndex] : undefined;
  if (current === url) return;
  tab.history.splice(tab.historyIndex + 1);
  tab.history.push(url);
  if (tab.history.length > HISTORY_LIMIT) {
    tab.history.splice(0, tab.history.length - HISTORY_LIMIT);
  }
  tab.historyIndex = tab.history.length - 1;
};

export const make = Effect.gen(function* () {
  const byThread = new Map<string, Map<string, TabState>>();
  const bus = yield* PubSub.unbounded<RecordedEvent>();
  const log: Array<RecordedEvent> = [];
  let sequence = 0;
  let nextTab = 0;
  let nextReveal = 0;

  const record = (
    threadId: string,
    item: Extract<TabEvent, { readonly type: "updated" | "closed" }>,
  ) => {
    const entry: RecordedEvent = { sequence: ++sequence, threadId, item };
    log.push(entry);
    if (log.length > REPLAY_LIMIT) log.splice(0, log.length - REPLAY_LIMIT);
    return PubSub.publish(bus, entry).pipe(Effect.asVoid);
  };

  const threadTabs = (threadId: string) => {
    let tabs = byThread.get(threadId);
    if (tabs === undefined) {
      tabs = new Map();
      byThread.set(threadId, tabs);
    }
    return tabs;
  };

  const listTabs = (threadId?: string): ReadonlyArray<BrowserTab> => {
    if (threadId !== undefined) {
      return [...(byThread.get(threadId)?.values() ?? [])].map(snapshotOf);
    }
    const all: Array<BrowserTab> = [];
    for (const tabs of byThread.values()) {
      for (const tab of tabs.values()) all.push(snapshotOf(tab));
    }
    return all;
  };

  const pickTab = (
    threadId: string,
    tabId: string | undefined,
  ): Effect.Effect<TabState, Command.Failure> => {
    const tabs = byThread.get(threadId);
    if (tabId !== undefined) {
      const found = tabs?.get(tabId);
      return found === undefined
        ? Effect.fail(fail(`Browser tab ${tabId} was not found in thread ${threadId}.`))
        : Effect.succeed(found);
    }
    if (tabs === undefined || tabs.size === 0) {
      return Effect.fail(
        fail(`Thread ${threadId} has no open browser tab. Open one with browser.open first.`),
      );
    }
    const ordered = [...tabs.values()].toSorted((a, b) =>
      a.updatedAt === b.updatedAt ? 0 : a.updatedAt > b.updatedAt ? -1 : 1,
    );
    const [chosen] = ordered;
    return chosen === undefined
      ? Effect.fail(fail(`Thread ${threadId} has no open browser tab.`))
      : Effect.succeed(chosen);
  };

  const get = Effect.fnUntraced(function* (threadId: string, tabId: string | undefined) {
    const tab = yield* pickTab(threadId, tabId);
    return snapshotOf(tab);
  });

  const open = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly url?: string | undefined;
    readonly tabId?: string | undefined;
    readonly reuseExistingTab?: boolean | undefined;
    readonly reveal?: boolean | undefined;
    readonly openedBy: TabOwner;
  }) {
    const normalized = input.url === undefined ? undefined : yield* normalizeUrl(input.url);
    const tabs = threadTabs(input.threadId);
    const shouldReveal = input.reveal ?? input.openedBy === "agent";

    let tab: TabState | undefined;
    if (input.tabId !== undefined) {
      tab = tabs.get(input.tabId);
      if (tab === undefined) {
        return yield* fail(`Browser tab ${input.tabId} was not found in thread ${input.threadId}.`);
      }
    } else if (input.openedBy === "agent" && input.reuseExistingTab !== false) {
      tab = [...tabs.values()]
        .filter((entry) => entry.openedBy === "agent")
        .toSorted((a, b) =>
          a.updatedAt === b.updatedAt ? 0 : a.updatedAt > b.updatedAt ? -1 : 1,
        )[0];
    }

    if (tab === undefined) {
      if (tabs.size >= MAX_TABS_PER_THREAD) {
        return yield* fail(
          `Thread ${input.threadId} already has ${MAX_TABS_PER_THREAD} browser tabs open. Close one first.`,
        );
      }
      const tabId = `tab-${++nextTab}`;
      tab = {
        tabId,
        threadId: input.threadId,
        history: normalized === undefined ? [] : [normalized],
        historyIndex: normalized === undefined ? -1 : 0,
        title: hostOf(normalized ?? null),
        status: normalized === undefined ? "idle" : "loading",
        error: null,
        revision: normalized === undefined ? 0 : 1,
        openedBy: input.openedBy,
        reveal: shouldReveal,
        revealSeq: shouldReveal ? ++nextReveal : 0,
        updatedAt: now(),
      };
      tabs.set(tabId, tab);
    } else {
      if (normalized !== undefined) {
        pushHistory(tab, normalized);
        tab.title = hostOf(normalized);
        tab.status = "loading";
        tab.error = null;
        tab.revision += 1;
      }
      if (input.openedBy === "agent") tab.openedBy = "agent";
      tab.reveal = shouldReveal;
      if (shouldReveal) tab.revealSeq = ++nextReveal;
      tab.updatedAt = now();
    }

    const snap = snapshotOf(tab);
    yield* record(input.threadId, { type: "updated", tab: snap });
    return snap;
  });

  const navigate = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly tabId?: string | undefined;
    readonly url: string;
  }) {
    const normalized = yield* normalizeUrl(input.url);
    const tab = yield* pickTab(input.threadId, input.tabId);
    pushHistory(tab, normalized);
    tab.title = hostOf(normalized);
    tab.status = "loading";
    tab.error = null;
    tab.revision += 1;
    tab.updatedAt = now();
    const snap = snapshotOf(tab);
    yield* record(input.threadId, { type: "updated", tab: snap });
    return snap;
  });

  const stepHistory = Effect.fnUntraced(function* (
    threadId: string,
    tabId: string | undefined,
    delta: -1 | 1,
  ) {
    const tab = yield* pickTab(threadId, tabId);
    const next = tab.historyIndex + delta;
    if (next < 0 || next >= tab.history.length) {
      return { tab: snapshotOf(tab), navigated: false };
    }
    tab.historyIndex = next;
    const current = tab.history[next] ?? null;
    tab.title = hostOf(current);
    tab.status = "loading";
    tab.error = null;
    tab.revision += 1;
    tab.updatedAt = now();
    const snap = snapshotOf(tab);
    yield* record(threadId, { type: "updated", tab: snap });
    return { tab: snap, navigated: true };
  });

  const reload = Effect.fnUntraced(function* (threadId: string, tabId: string | undefined) {
    const tab = yield* pickTab(threadId, tabId);
    if (tab.historyIndex < 0) return { tab: snapshotOf(tab), reloaded: false };
    tab.status = "loading";
    tab.error = null;
    tab.revision += 1;
    tab.updatedAt = now();
    const snap = snapshotOf(tab);
    yield* record(threadId, { type: "updated", tab: snap });
    return { tab: snap, reloaded: true };
  });

  const close = Effect.fnUntraced(function* (threadId: string, tabId: string) {
    const tabs = byThread.get(threadId);
    if (tabs === undefined || !tabs.delete(tabId)) return false;
    if (tabs.size === 0) byThread.delete(threadId);
    yield* record(threadId, { type: "closed", threadId, tabId });
    return true;
  });

  const reportStatus = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly tabId: string;
    readonly revision: number;
    readonly status: Exclude<TabStatus, "idle">;
    readonly url?: string | undefined;
    readonly title?: string | undefined;
    readonly error?: string | null | undefined;
  }) {
    const tab = byThread.get(input.threadId)?.get(input.tabId);
    if (tab === undefined || input.revision < tab.revision) return null;

    let changed = false;
    if (input.url !== undefined) {
      const normalized = yield* normalizeUrl(input.url).pipe(
        Effect.catchTag("CommandFailure", () => Effect.succeed(null)),
      );
      if (normalized !== null) {
        const current = tab.historyIndex >= 0 ? tab.history[tab.historyIndex] : undefined;
        if (normalized !== current) {
          pushHistory(tab, normalized);
          changed = true;
        }
      }
    }

    const nextTitle =
      input.title !== undefined && input.title.trim().length > 0
        ? input.title.trim().slice(0, MAX_TITLE_LENGTH)
        : tab.title ||
          hostOf(tab.historyIndex >= 0 ? (tab.history[tab.historyIndex] ?? null) : null);
    const nextError = input.status === "error" ? (input.error ?? "Failed to load page.") : null;

    if (tab.status !== input.status || tab.title !== nextTitle || tab.error !== nextError) {
      tab.status = input.status;
      tab.title = nextTitle;
      tab.error = nextError;
      changed = true;
    }

    const snap = snapshotOf(tab);
    if (changed) {
      tab.updatedAt = now();
      const fresh = snapshotOf(tab);
      yield* record(input.threadId, { type: "updated", tab: fresh });
      return fresh;
    }
    return snap;
  });

  const subscribe = (
    threadId: string | undefined,
    after: number | undefined,
  ): EffectStream.Stream<UnblockStream.Sequenced<TabEvent>> =>
    EffectStream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(bus);
        const matches = (entry: RecordedEvent) =>
          threadId === undefined || entry.threadId === threadId;
        const earliest = log[0]?.sequence;
        const canReplay =
          after !== undefined &&
          after <= sequence &&
          (after === sequence || (earliest !== undefined && after >= earliest - 1));

        const initial: ReadonlyArray<UnblockStream.Sequenced<TabEvent>> = canReplay
          ? log
              .filter((entry) => entry.sequence > after && matches(entry))
              .map(({ sequence: seq, item }) => ({ sequence: seq, item }))
          : [{ sequence, item: { type: "snapshot", tabs: listTabs(threadId) } }];

        const startAfter = sequence;
        const live = EffectStream.fromSubscription(subscription).pipe(
          EffectStream.filter((entry) => entry.sequence > startAfter && matches(entry)),
          EffectStream.map(({ sequence: seq, item }) => ({ sequence: seq, item })),
        );

        return EffectStream.concat(EffectStream.fromIterable(initial), live);
      }),
    );

  return {
    list: listTabs,
    get,
    open,
    navigate,
    back: (threadId: string, tabId: string | undefined) => stepHistory(threadId, tabId, -1),
    forward: (threadId: string, tabId: string | undefined) => stepHistory(threadId, tabId, 1),
    reload,
    close,
    reportStatus,
    subscribe,
  };
});
