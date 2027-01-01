import * as NodeCrypto from "node:crypto";

import { Command, Stream as UnblockStream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import { PageSize } from "./devices.ts";
import type { Kept } from "./windows.ts";

export const MAX_TABS_PER_THREAD = 16;
export const MAX_URL_LENGTH = 2_048;
export const MAX_TITLE_LENGTH = 512;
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
  /** The size its page keeps, or null when it fits where it is shown. */
  size: Schema.NullOr(PageSize),
  /** The desktop window that has the page open. */
  window: Schema.NullOr(Schema.String),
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

/** A tab as the kernel holds it. Whoever has its page open reports the rest. */
type TabState = { -readonly [Key in keyof BrowserTab]: BrowserTab[Key] };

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

const snapshotOf = (tab: TabState): BrowserTab => ({ ...tab });

export const make = Effect.gen(function* () {
  const byThread = new Map<string, Map<string, TabState>>();
  const bus = yield* PubSub.unbounded<RecordedEvent>();
  const log: Array<RecordedEvent> = [];
  let sequence = 0;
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

  const changed = (tab: TabState) => {
    const snap = snapshotOf(tab);
    return Effect.as(record(tab.threadId, { type: "updated", tab: snap }), snap);
  };

  const load = (tab: TabState, url: string) => {
    tab.url = url;
    tab.title = hostOf(url);
    tab.status = "loading";
    tab.error = null;
    tab.revision += 1;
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

  const find = (threadId: string, tabId: string): BrowserTab | undefined => {
    const tab = byThread.get(threadId)?.get(tabId);
    return tab === undefined ? undefined : snapshotOf(tab);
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
    /** The size of a new tab. */
    readonly size?: PageSize | null;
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
      const tabId = `tab-${NodeCrypto.randomUUID()}`;
      tab = {
        tabId,
        threadId: input.threadId,
        url: normalized ?? null,
        title: hostOf(normalized ?? null),
        status: normalized === undefined ? "idle" : "loading",
        error: null,
        canGoBack: false,
        canGoForward: false,
        revision: normalized === undefined ? 0 : 1,
        openedBy: input.openedBy,
        size: input.size ?? null,
        window: null,
        reveal: shouldReveal,
        revealSeq: shouldReveal ? ++nextReveal : 0,
        updatedAt: now(),
      };
      tabs.set(tabId, tab);
    } else {
      if (normalized !== undefined) load(tab, normalized);
      if (input.openedBy === "agent") tab.openedBy = "agent";
      tab.reveal = shouldReveal;
      if (shouldReveal) tab.revealSeq = ++nextReveal;
      tab.updatedAt = now();
    }

    return yield* changed(tab);
  });

  const navigate = Effect.fnUntraced(function* (input: {
    readonly threadId: string;
    readonly tabId?: string | undefined;
    readonly url: string;
  }) {
    const normalized = yield* normalizeUrl(input.url);
    const tab = yield* pickTab(input.threadId, input.tabId);
    load(tab, normalized);
    tab.updatedAt = now();
    return yield* changed(tab);
  });

  const reload = Effect.fnUntraced(function* (threadId: string, tabId: string | undefined) {
    const tab = yield* pickTab(threadId, tabId);
    if (tab.url === null) return { tab: snapshotOf(tab), reloaded: false };
    tab.status = "loading";
    tab.error = null;
    tab.revision += 1;
    tab.updatedAt = now();
    return { tab: yield* changed(tab), reloaded: true };
  });

  const resize = Effect.fnUntraced(function* (
    threadId: string,
    tabId: string | undefined,
    size: PageSize | null,
  ) {
    const tab = yield* pickTab(threadId, tabId);
    tab.size = size;
    tab.updatedAt = now();
    return yield* changed(tab);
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
    readonly canGoBack?: boolean | undefined;
    readonly canGoForward?: boolean | undefined;
  }) {
    const tab = byThread.get(input.threadId)?.get(input.tabId);
    if (tab === undefined || input.revision < tab.revision) return null;

    const url =
      input.url === undefined
        ? tab.url
        : yield* normalizeUrl(input.url).pipe(
            Effect.catchTag("CommandFailure", () => Effect.succeed(tab.url)),
          );
    const next = {
      url,
      title: input.title?.trim().slice(0, MAX_TITLE_LENGTH) || tab.title || hostOf(url),
      status: input.status,
      error: input.status === "error" ? (input.error ?? "Failed to load page.") : null,
      canGoBack: input.canGoBack ?? tab.canGoBack,
      canGoForward: input.canGoForward ?? tab.canGoForward,
    };
    if (
      tab.url === next.url &&
      tab.title === next.title &&
      tab.status === next.status &&
      tab.error === next.error &&
      tab.canGoBack === next.canGoBack &&
      tab.canGoForward === next.canGoForward
    ) {
      return snapshotOf(tab);
    }
    Object.assign(tab, next, { updatedAt: now() });
    return yield* changed(tab);
  });

  /** Names the window that has the tab's page open, or none. */
  const setWindow = Effect.fnUntraced(function* (
    threadId: string,
    tabId: string,
    window: string | null,
  ) {
    const tab = yield* pickTab(threadId, tabId);
    if (tab.window === window) return snapshotOf(tab);
    tab.window = window;
    return yield* changed(tab);
  });

  /** Takes back a tab a window kept open while this kernel forgot it. */
  const restore = Effect.fnUntraced(function* (window: string, kept: Kept) {
    const tabs = threadTabs(kept.threadId);
    if (tabs.has(kept.tabId) || tabs.size >= MAX_TABS_PER_THREAD) return;
    const url = yield* normalizeUrl(kept.url);
    const tab: TabState = {
      threadId: kept.threadId,
      tabId: kept.tabId,
      url,
      title: kept.title.slice(0, MAX_TITLE_LENGTH) || hostOf(url),
      status: "ready",
      error: null,
      canGoBack: false,
      canGoForward: false,
      revision: kept.revision,
      openedBy: kept.openedBy,
      size: kept.size ?? null,
      window,
      reveal: false,
      revealSeq: 0,
      updatedAt: now(),
    };
    tabs.set(kept.tabId, tab);
    yield* changed(tab);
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
    find,
    get,
    open,
    navigate,
    reload,
    resize,
    close,
    reportStatus,
    setWindow,
    restore,
    subscribe,
  };
});
