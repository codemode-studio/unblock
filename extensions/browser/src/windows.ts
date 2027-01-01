import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import { PageSize } from "./devices.ts";
import {
  CALL_TIMEOUT_MS,
  type CdpEvent,
  consoleEntry,
  NAV_TIMEOUT_MS,
  NavigationError,
  type Page,
  withTimeout,
} from "./page.ts";
import type * as Sessions from "./sessions.ts";

export const WindowId = Schema.String.check(Schema.isMinLength(8), Schema.isMaxLength(64));

const TabName = Schema.Struct({ threadId: Schema.String, tabId: Schema.String });

/** A page a window still has open, for a kernel that no longer knows its tab. */
export const Kept = Schema.Struct({
  ...TabName.fields,
  url: Schema.String,
  title: Schema.String,
  revision: Schema.Int,
  openedBy: Schema.Literals(["person", "agent"]),
  size: Schema.optional(Schema.NullOr(PageSize)),
});
export type Kept = typeof Kept.Type;

const Ask = Schema.Union([
  Schema.Struct({ do: Schema.Literal("sync") }),
  Schema.Struct({ do: Schema.Literal("settle") }),
  Schema.Struct({ do: Schema.Literal("step"), delta: Schema.Literals([-1, 1]) }),
  Schema.Struct({ do: Schema.Literal("console") }),
  Schema.Struct({
    do: Schema.Literal("answer"),
    accept: Schema.Boolean,
    text: Schema.String,
  }),
  Schema.Struct({
    do: Schema.Literal("send"),
    method: Schema.String,
    params: Schema.Record(Schema.String, Schema.Unknown),
  }),
]);
type Ask = typeof Ask.Type;

const SourceId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));

/** One profile of another browser on the window's computer. */
export const Source = Schema.Struct({ source: SourceId, profile: SourceId });

const Sites = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)));

const SignInAsk = Schema.Union([
  Schema.Struct({ do: Schema.Literal("sources") }),
  Schema.Struct({ do: Schema.Literal("sites"), ...Source.fields }),
  Schema.Struct({ do: Schema.Literal("import"), ...Source.fields, sites: Schema.optional(Sites) }),
  Schema.Struct({ do: Schema.Literal("clear") }),
  Schema.Struct({ do: Schema.Literal("icons"), sites: Sites }),
  Schema.Struct({ do: Schema.Literal("offer"), host: Schema.String }),
]);
type SignInAsk = typeof SignInAsk.Type;

export const Work = Schema.Union([
  /** The window is attached and shows these tabs. It closes any other page it has. */
  Schema.Struct({
    type: Schema.Literal("attached"),
    epoch: Schema.String,
    tabs: Schema.Array(TabName),
  }),
  Schema.Struct({
    type: Schema.Literal("ask"),
    id: Schema.Int,
    tab: Schema.Struct({
      ...TabName.fields,
      url: Schema.String,
      revision: Schema.Int,
      openedBy: Schema.Literals(["person", "agent"]),
      size: Schema.NullOr(PageSize),
    }),
    ask: Ask,
  }),
  /** About the sign-ins of another browser on the window's computer, and what the pages stored. */
  Schema.Struct({ type: Schema.Literal("signIns"), id: Schema.Int, ask: SignInAsk }),
  /** The tab closed, or another window shows it now. */
  Schema.Struct({ type: Schema.Literal("release"), ...TabName.fields }),
]);
export type Work = typeof Work.Type;

const Settled = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
const readSettled = Schema.decodeUnknownSync(Settled);
const Events = Schema.Array(
  Schema.Struct({
    method: Schema.String,
    params: Schema.Record(Schema.String, Schema.Unknown),
    at: Schema.Number,
  }),
);
const readEvents = Schema.decodeUnknownSync(Events);

interface Pending {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface Attached {
  readonly draws: boolean;
  readonly offer: (work: Work) => void;
  readonly asks: Map<number, Pending>;
  usedAt: number;
}

export interface Windows {
  /** Changes each time the extension starts, which forgets every tab. */
  readonly epoch: string;
  /** The window's work, for as long as it follows it. */
  readonly attach: (
    window: string,
    draws: boolean,
    held: () => ReadonlyArray<typeof TabName.Type>,
    detached: Effect.Effect<void>,
  ) => EffectStream.Stream<{ readonly sequence: number; readonly item: Work }>;
  readonly has: (window: string) => boolean;
  /** The attached window a person used last, of those that can draw pages or of all. */
  readonly latest: (drawing?: boolean) => string | undefined;
  /** The same of all windows, waiting `ms` for one: Settings attaches as it opens a space. */
  readonly arrival: (ms: number) => Promise<string | undefined>;
  readonly used: (window: string) => boolean;
  readonly answer: (
    window: string,
    id: number,
    outcome: { readonly result?: unknown; readonly error?: string | undefined },
  ) => boolean;
  readonly release: (window: string, threadId: string, tabId: string) => void;
  readonly page: (window: string) => Page;
  /** Asks the window about another browser's sign-ins. */
  readonly signIns: (window: string, ask: SignInAsk) => Promise<unknown>;
}

/** Long enough to answer the keychain, and to fetch the engine the first time. */
const SIGN_INS_TIMEOUT_MS = 600_000;

/** The desktop windows that can show a tab's page, and what the kernel asks of them. */
export const make = (epoch: string, navTimeoutMs: number = NAV_TIMEOUT_MS): Windows => {
  const windows = new Map<string, Attached>();
  const awaited = new Set<() => void>();
  let nextAsk = 0;
  let clock = 0;

  const offer = (window: string, work: (id: number) => Work, ms: number, late: () => Error) => {
    const attached = windows.get(window);
    if (attached === undefined) {
      return Promise.reject(new Error("The window showing this page closed. Try again."));
    }
    const id = ++nextAsk;
    const answered = new Promise<unknown>((resolve, reject) => {
      attached.asks.set(id, { resolve, reject });
      attached.offer(work(id));
    });
    return withTimeout(answered, ms, late).finally(() => attached.asks.delete(id));
  };

  const ask = (window: string, tab: Sessions.BrowserTab, request: Ask, ms: number) => {
    if (tab.url === null) {
      return Promise.reject(
        new Error("Browser tab has no URL yet. Call browser.open with a url first."),
      );
    }
    const { threadId, tabId, url, revision, openedBy, size } = tab;
    return offer(
      window,
      (id) => ({
        type: "ask",
        id,
        tab: { threadId, tabId, url, revision, openedBy, size },
        ask: request,
      }),
      ms,
      () =>
        request.do === "settle"
          ? new NavigationError("Navigation timed out.")
          : new Error("The window showing this page did not answer."),
    );
  };

  const latest = (drawing = true) =>
    [...windows]
      .filter(([, { draws }]) => draws || !drawing)
      .toSorted(([, a], [, b]) => b.usedAt - a.usedAt)[0]?.[0];

  return {
    epoch,
    attach: (window, draws, held, detached) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Work>();
          const attached: Attached = {
            draws,
            offer: (work) => {
              Queue.offerUnsafe(queue, work);
            },
            asks: new Map(),
            usedAt: windows.get(window)?.usedAt ?? 0,
          };
          windows.set(window, attached);
          for (const arrived of awaited) arrived();
          attached.offer({ type: "attached", epoch, tabs: held() });
          yield* Effect.addFinalizer(() =>
            Effect.suspend(() => {
              for (const { reject } of attached.asks.values()) {
                reject(new Error("The window showing this page closed. Try again."));
              }
              attached.asks.clear();
              // The window may have attached again before its old connection ended.
              if (windows.get(window) !== attached) return Effect.void;
              windows.delete(window);
              return detached;
            }),
          );
          let sequence = 0;
          return EffectStream.fromQueue(queue).pipe(
            EffectStream.map((item) => ({ sequence: ++sequence, item })),
          );
        }),
      ),
    has: (window) => windows.has(window),
    latest,
    arrival: (ms) =>
      new Promise((resolve) => {
        const done = () => {
          clearTimeout(late);
          awaited.delete(done);
          resolve(latest(false));
        };
        const late = setTimeout(done, latest(false) === undefined ? ms : 0);
        awaited.add(done);
      }),
    used: (window) => {
      const attached = windows.get(window);
      if (attached === undefined) return false;
      attached.usedAt = ++clock;
      return true;
    },
    answer: (window, id, { result, error }) => {
      const pending = windows.get(window)?.asks.get(id);
      if (pending === undefined) return false;
      if (error === undefined) pending.resolve(result);
      else pending.reject(new Error(error));
      return true;
    },
    release: (window, threadId, tabId) => {
      windows.get(window)?.offer({ type: "release", threadId, tabId });
    },
    signIns: (window, request) =>
      offer(
        window,
        (id) => ({ type: "signIns", id, ask: request }),
        SIGN_INS_TIMEOUT_MS,
        () => new Error("The other browser’s sign-ins could not be read in time. Try again."),
      ),
    page: (window) => {
      let shown: Sessions.BrowserTab | undefined;
      const about = (tab: Sessions.BrowserTab, request: Ask, ms = CALL_TIMEOUT_MS) => {
        shown = tab;
        return ask(window, tab, request, ms);
      };
      const again = (request: Ask) =>
        shown === undefined
          ? Promise.reject(new Error("The page has not loaded yet."))
          : ask(window, shown, request, CALL_TIMEOUT_MS);
      return {
        sync: (tab) => about(tab, { do: "sync" }).then(() => undefined),
        settle: async (tab) => {
          const { error, ...state } = readSettled(await about(tab, { do: "settle" }, navTimeoutMs));
          if (error) throw new NavigationError(error);
          return state;
        },
        step: (tab, delta) => about(tab, { do: "step", delta }).then((stepped) => stepped === true),
        answer: (tab, accept, text) =>
          about(tab, { do: "answer", accept, text }).then((answered) => answered === true),
        send: async (method, params = {}) => {
          const result = await again({ do: "send", method, params });
          return typeof result === "object" && result !== null
            ? (result as Record<string, unknown>)
            : {};
        },
        console: async () => {
          const events: ReadonlyArray<CdpEvent> = readEvents(await again({ do: "console" }));
          return events.flatMap((event) => consoleEntry(event) ?? []);
        },
      };
    },
  };
};
