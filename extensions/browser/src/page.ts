import * as Schema from "effect/Schema";

import type * as Sessions from "./sessions.ts";

export const NAV_TIMEOUT_MS = 15_000;
export const CALL_TIMEOUT_MS = 15_000;

export const ConsoleEntry = Schema.Struct({
  level: Schema.String,
  text: Schema.String,
  at: Schema.String,
});
export type ConsoleEntry = typeof ConsoleEntry.Type;

export const MAX_CONSOLE_ENTRIES = 50;

/** What a page says of itself once it has loaded. */
export interface PageState {
  readonly url: string;
  readonly title: string;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

/** The page's address couldn't be loaded, which the tab shows as its error. */
export class NavigationError extends Error {}

/** The tab's one live page, wherever it runs. */
export interface Page {
  /**
   * Starts loading the tab's address when the tab moved on since the page last did: a newer
   * revision at the same address loads it again, as does one that failed to load.
   */
  readonly sync: (tab: Sessions.BrowserTab) => Promise<void>;
  /** Waits until nothing loads. Fails with a `NavigationError` when the last load did. */
  readonly settle: (tab: Sessions.BrowserTab) => Promise<PageState>;
  /** Goes one step through the page's own history. False when there is none. */
  readonly step: (tab: Sessions.BrowserTab, delta: -1 | 1) => Promise<boolean>;
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly console: () => Promise<ReadonlyArray<ConsoleEntry>>;
  /** Answers the dialog the page waits on. False when it waits on none. */
  readonly answer: (tab: Sessions.BrowserTab, accept: boolean, text: string) => Promise<boolean>;
}

/** Why nothing else can be asked of a page that waits on its own `alert`, `confirm` or `prompt`. */
export const waitsOnDialog = (message: string) =>
  `The page waits for an answer to its dialog “${message}”. Answer it with browser.act accept or dismiss.`;

export interface CdpEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  /** When it happened, in milliseconds since 1970. Left out, now. */
  readonly at?: number | undefined;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const argumentText = (value: unknown): string => {
  const argument = record(value);
  if (argument === undefined) return "";
  if (typeof argument.value === "string") return argument.value;
  if (argument.value !== undefined) return JSON.stringify(argument.value);
  return String(argument.description ?? argument.type ?? "");
};

/** The console line a DevTools event stands for, if it stands for one. */
export const consoleEntry = ({ method, params, at }: CdpEvent): ConsoleEntry | undefined => {
  const line = (level: unknown, text: string) => {
    const trimmed = text.trim().slice(0, 500);
    return trimmed === ""
      ? undefined
      : { level: String(level), text: trimmed, at: new Date(at ?? Date.now()).toISOString() };
  };
  if (method === "Runtime.consoleAPICalled") {
    const args = Array.isArray(params.args) ? params.args : [];
    return line(params.type ?? "log", args.map(argumentText).join(" "));
  }
  if (method === "Runtime.exceptionThrown") {
    const details = record(params.exceptionDetails);
    const exception = record(details?.exception);
    return line("error", String(exception?.description ?? details?.text ?? "Uncaught exception"));
  }
  if (method === "Log.entryAdded") {
    const entry = record(params.entry);
    return line(entry?.level ?? "info", String(entry?.text ?? ""));
  }
  return undefined;
};

export const withTimeout = async <A>(
  promise: Promise<A>,
  ms: number,
  late: () => Error,
): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(late()), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const rest = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });
