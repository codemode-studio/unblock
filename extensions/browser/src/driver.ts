import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ConsoleEntry, Page, PageState } from "./page.ts";
import { NavigationError, rest } from "./page.ts";
import type * as Sessions from "./sessions.ts";

const MAX_EVAL_CHARS = 16_384;
const DEFAULT_MAX_ELEMENTS = 80;
const DEFAULT_MAX_TEXT_CHARS = 4_000;

/** How long a click or key may take to start loading another page. */
const REACTS_MS = 120;

export const SnapshotElement = Schema.Struct({
  ref: Schema.String,
  role: Schema.String,
  tag: Schema.String,
  name: Schema.String,
  value: Schema.optional(Schema.String),
  placeholder: Schema.optional(Schema.String),
  href: Schema.optional(Schema.String),
  checked: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
});
export type SnapshotElement = typeof SnapshotElement.Type;

export const ActionKind = Schema.Literals([
  "click",
  "fill",
  "type",
  "press",
  "select",
  "hover",
  "scroll",
  "wait",
  "back",
  "forward",
  "reload",
  "accept",
  "dismiss",
]);
export type ActionKind = typeof ActionKind.Type;

interface Read {
  readonly tab: Sessions.BrowserTab;
  readonly url: string;
  readonly title: string;
}

export interface SnapshotResult extends Read {
  readonly elements: ReadonlyArray<SnapshotElement>;
  readonly text: string;
  readonly truncated: boolean;
  readonly consoleErrors: ReadonlyArray<ConsoleEntry>;
}

export interface ActInput {
  readonly action: ActionKind;
  readonly ref?: string | undefined;
  readonly selector?: string | undefined;
  readonly value?: string | undefined;
  readonly key?: string | undefined;
  readonly deltaY?: number | undefined;
  readonly waitMs?: number | undefined;
}

export interface EvalResult extends Read {
  readonly value: unknown;
  readonly truncated: boolean;
  readonly error: string | null;
}

export interface ScreenshotResult extends Read {
  readonly path: string;
  readonly bytes: number;
}

type Tab = Sessions.BrowserTab;
type Result<A> = Effect.Effect<A, Command.Failure>;

export interface BrowserDriver {
  readonly snapshot: (
    tab: Tab,
    options: {
      readonly maxElements?: number | undefined;
      readonly maxTextChars?: number | undefined;
      readonly includeConsole?: boolean | undefined;
    },
  ) => Result<SnapshotResult>;
  readonly act: (tab: Tab, input: ActInput) => Result<Read & { readonly ok: boolean }>;
  readonly screenshot: (
    tab: Tab,
    options: { readonly fullPage?: boolean | undefined },
  ) => Result<ScreenshotResult>;
  readonly evaluate: (tab: Tab, expression: string) => Result<EvalResult>;
  /** Goes one step through the page's history and waits for the page it lands on. */
  readonly step: (
    tab: Tab,
    delta: -1 | 1,
  ) => Result<{ readonly tab: Tab; readonly navigated: boolean }>;
}

export interface DriverOptions {
  readonly capturesDir: string;
  /** The tab as it is now, or nothing once it closed. */
  readonly current: (threadId: string, tabId: string) => Tab | undefined;
  /** The tab's live page, opened when it has none. */
  readonly pageOf: (tab: Tab) => Promise<Page>;
  readonly loaded: (tab: Tab, state: PageState) => Promise<Tab>;
  readonly failed: (tab: Tab, reason: string) => Promise<void>;
}

const fail = (reason: string) => new Command.Failure({ reason });

const KEY_DEFS: Record<
  string,
  { readonly key: string; readonly code: string; readonly keyCode: number; readonly text?: string }
> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const snapshotExpression = (maxElements: number, maxTextChars: number): string => `(() => {
  const INTERACTIVE = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "textarea",
    "select",
    "summary",
    "[role=button]",
    "[role=link]",
    "[role=textbox]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=combobox]",
    "[role=option]",
    "[contenteditable=true]",
    "[contenteditable='']"
  ].join(",");
  const refs = new Map();
  window.__unblockRefs = refs;
  const clean = (s) => String(s ?? "").replace(/\\s+/g, " ").trim();
  const labelFor = (el) => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;
    const labelledBy = clean(el.getAttribute("aria-labelledby"));
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => clean(document.getElementById(id)?.textContent)).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) {
        const t = clean(lbl.textContent);
        if (t) return t;
      }
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const t = clean(parentLabel.textContent);
      if (t) return t;
    }
    const text = clean(el.innerText || el.textContent);
    if (text) return text.slice(0, 120);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "");
  };
  const roleOf = (el) => {
    const explicit = clean(el.getAttribute("role"));
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    return tag;
  };
  const visible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const elements = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(INTERACTIVE)) {
    if (elements.length >= ${maxElements}) break;
    if (seen.has(el) || !visible(el)) continue;
    seen.add(el);
    const ref = "e" + (elements.length + 1);
    refs.set(ref, el);
    const tag = el.tagName.toLowerCase();
    const item = {
      ref,
      role: roleOf(el),
      tag,
      name: labelFor(el).slice(0, 120),
    };
    if (tag === "input" || tag === "textarea" || tag === "select") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        item.checked = Boolean(el.checked);
      } else if (type === "password") {
        item.value = el.value ? "•••" : "";
      } else {
        item.value = String(el.value ?? "").slice(0, 200);
      }
      const placeholder = clean(el.getAttribute("placeholder"));
      if (placeholder) item.placeholder = placeholder.slice(0, 120);
    }
    if (tag === "a") {
      const href = el.href;
      if (href && (href.startsWith("http://") || href.startsWith("https://"))) {
        item.href = href.slice(0, 300);
      }
    }
    if (el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true") {
      item.disabled = true;
    }
    elements.push(item);
  }
  const rawText = (document.body?.innerText ?? "").replace(/\\n{3,}/g, "\\n\\n").trim();
  const limit = ${maxTextChars};
  const truncated = rawText.length > limit;
  const text = truncated ? rawText.slice(0, limit) : rawText;
  return {
    url: location.href,
    title: document.title || "",
    elements,
    text,
    truncated,
  };
})()`;

const resolveTargetExpression = (
  ref: string | undefined,
  selector: string | undefined,
  extraBody: string,
): string => `(() => {
  const refKey = ${JSON.stringify(ref ? ref.replace(/^@/, "") : null)};
  const selector = ${JSON.stringify(selector ?? null)};
  let el = null;
  if (refKey) {
    el = window.__unblockRefs?.get(refKey) ?? null;
    if (!el || !el.isConnected) {
      return { error: "Element ref @" + refKey + " is no longer on the page. Run browser.snapshot again." };
    }
  } else if (selector) {
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return { error: "Invalid CSS selector: " + String(e && e.message || e) };
    }
    if (!el) {
      return { error: "No element matched selector: " + selector };
    }
  } else {
    return { error: "Pass ref (from browser.snapshot) or selector." };
  }
  ${extraBody}
})()`;

const sanitizeFilePart = (raw: string): string =>
  raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "tab";

const evaluate = async (page: Page, expression: string): Promise<unknown> => {
  const answer = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  const thrown = thrownBy(answer);
  if (thrown !== undefined) throw new Error(thrown ?? "Page script failed.");
  return valueOf(answer);
};

const valueOf = (answer: Record<string, unknown>): unknown =>
  (answer.result as { value?: unknown } | undefined)?.value;

/** What the page's script threw, `null` when it said nothing. */
const thrownBy = (answer: Record<string, unknown>): string | null | undefined => {
  const details = answer.exceptionDetails as
    | { text?: string; exception?: { description?: string } }
    | undefined;
  return details === undefined
    ? undefined
    : (details.exception?.description ?? details.text ?? null);
};

/** Runs a script on the action's target and returns what it says, or fails with its error. */
const onTarget = async <A>(page: Page, input: ActInput, script: string): Promise<A> => {
  const said = (await evaluate(
    page,
    resolveTargetExpression(input.ref, input.selector, script),
  )) as (A & { error?: string }) | undefined;
  if (said?.error) throw new Error(said.error);
  return said as A;
};

const IS_DISABLED = `el.disabled || el.matches?.(":disabled") || el.getAttribute("aria-disabled") === "true"`;
const IS_READ_ONLY = `${IS_DISABLED} || el.readOnly || el.getAttribute("aria-readonly") === "true"`;
const REVEAL = `el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });`;
const FOCUS = `el.focus();
  if (document.activeElement !== el && !el.contains(document.activeElement)) {
    return { error: "Target element could not be focused." };
  }
  return { ok: true };`;

const hasTarget = (input: ActInput) => Boolean(input.ref || input.selector);

const perform = async (page: Page, input: ActInput): Promise<void> => {
  switch (input.action) {
    case "back":
    case "forward":
    case "reload":
    case "accept":
    case "dismiss":
      return;

    case "click":
    case "hover": {
      const { x, y } = await onTarget<{ x: number; y: number }>(
        page,
        input,
        `${REVEAL}
         const r = el.getBoundingClientRect();
         if (r.width === 0 || r.height === 0) return { error: "Target element is not visible." };
         return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`,
      );
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      if (input.action === "hover") return;
      const press = { x, y, button: "left", clickCount: 1 };
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...press });
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...press });
      return rest(REACTS_MS);
    }

    case "fill":
      await onTarget(
        page,
        input,
        `if (${IS_READ_ONLY}) return { error: "Target element is disabled or read-only." };
         ${REVEAL}
         el.focus();
         const nextValue = ${JSON.stringify(input.value ?? "")};
         const tag = el.tagName.toLowerCase();
         if (tag === "input" || tag === "textarea") {
           const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
           const desc = Object.getOwnPropertyDescriptor(proto, "value");
           if (desc && desc.set) desc.set.call(el, nextValue);
           else el.value = nextValue;
           el.dispatchEvent(new Event("input", { bubbles: true }));
           el.dispatchEvent(new Event("change", { bubbles: true }));
           return { ok: true };
         }
         if (el.isContentEditable) {
           el.textContent = nextValue;
           el.dispatchEvent(new Event("input", { bubbles: true }));
           return { ok: true };
         }
         return { error: "Target element is not fillable." };`,
      );
      return;

    case "type": {
      if (hasTarget(input)) {
        await onTarget(
          page,
          input,
          `if (${IS_READ_ONLY}) return { error: "Target element is disabled or read-only." };
           ${REVEAL}
           ${FOCUS}`,
        );
      }
      if (input.value) await page.send("Input.insertText", { text: input.value });
      return;
    }

    case "select":
      await onTarget(
        page,
        input,
        `if (el.tagName.toLowerCase() !== "select") return { error: "Target element is not a <select>." };
         if (${IS_DISABLED}) return { error: "Target element is disabled." };
         const wanted = ${JSON.stringify(input.value ?? "")};
         const all = Array.from(el.options).filter((o) => o.value === wanted || o.text.trim() === wanted);
         const opt = all.find((o) => !o.disabled && !o.matches?.(":disabled")) ?? all[0];
         if (!opt) return { error: "Option not found: " + wanted };
         if (opt.disabled || opt.matches?.(":disabled")) return { error: "Option is disabled: " + wanted };
         el.selectedIndex = opt.index;
         el.dispatchEvent(new Event("input", { bubbles: true }));
         el.dispatchEvent(new Event("change", { bubbles: true }));
         return { ok: true };`,
      );
      return;

    case "press": {
      const name = input.key?.trim();
      if (!name) throw new Error("Pass key (for example Enter, Escape, Tab, or a).");
      if (hasTarget(input)) {
        await onTarget(
          page,
          input,
          `if (${IS_DISABLED}) return { error: "Target element is disabled." };
           ${FOCUS}`,
        );
      }
      const single = name.length === 1;
      const def = KEY_DEFS[name] ?? {
        key: name,
        code: single ? `Key${name.toUpperCase()}` : name,
        keyCode: single ? name.toUpperCase().charCodeAt(0) : 0,
        ...(single ? { text: name } : {}),
      };
      const event = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode };
      await page.send("Input.dispatchKeyEvent", {
        type: def.text ? "keyDown" : "rawKeyDown",
        ...event,
        ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
      });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      return rest(REACTS_MS);
    }

    case "scroll": {
      const by = Number.isFinite(input.deltaY) ? input.deltaY : 500;
      if (hasTarget(input)) {
        await onTarget(page, input, `el.scrollBy(0, ${by}); return { ok: true };`);
      } else {
        await evaluate(page, `window.scrollBy(0, ${by});`);
      }
      return;
    }

    case "wait": {
      const { selector } = input;
      const limit = input.waitMs ?? (selector ? 5_000 : 500);
      if (!selector) return rest(limit);
      const deadline = Date.now() + limit;
      const found = `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
      while ((await evaluate(page, found)) !== true) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for selector: ${selector}`);
        await rest(100);
      }
    }
  }
};

/** Runs what an agent asks of a tab on its live page, one request at a time for each tab. */
export const make = (options: DriverOptions): BrowserDriver => {
  const { capturesDir, current, pageOf, loaded, failed } = options;
  const queues = new Map<string, Promise<void>>();

  const withPage = <A>(
    { threadId, tabId }: Tab,
    use: (page: Page, tab: Tab) => Promise<A>,
    settled = true,
  ): Result<A & Read> =>
    Effect.tryPromise({
      try: () => {
        const key = `${threadId}\0${tabId}`;
        const open = () => {
          const tab = current(threadId, tabId);
          if (tab === undefined) throw new Error("Browser tab was closed.");
          return tab;
        };
        const run = async (): Promise<A & Read> => {
          const tab = open();
          if (tab.url === null) {
            throw new Error("Browser tab has no URL yet. Call browser.open with a url first.");
          }
          try {
            const page = await pageOf(tab);
            open();
            if (settled) {
              await page.sync(tab);
              await page.settle(tab);
            }
            const result = await use(page, tab);
            const state = await page.settle(tab);
            open();
            const { url, title } = state;
            return { ...result, url, title, tab: await loaded(tab, state) };
          } catch (error) {
            open();
            if (error instanceof NavigationError) await failed(tab, error.message);
            throw error;
          }
        };
        const next = (queues.get(key) ?? Promise.resolve()).then(run);
        const tail = next.then(
          () => undefined,
          () => undefined,
        );
        queues.set(key, tail);
        void tail.then(() => {
          if (queues.get(key) === tail) queues.delete(key);
        });
        return next;
      },
      catch: (error) => fail(error instanceof Error ? error.message : String(error)),
    });

  return {
    snapshot: (tab, wanted) =>
      withPage(tab, async (page) => {
        const read = (await evaluate(
          page,
          snapshotExpression(
            wanted.maxElements ?? DEFAULT_MAX_ELEMENTS,
            wanted.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS,
          ),
        )) as Pick<SnapshotResult, "elements" | "text" | "truncated">;
        const lines = await page.console();
        return {
          elements: read.elements,
          text: read.text,
          truncated: read.truncated,
          consoleErrors: wanted.includeConsole
            ? lines
            : lines.filter(({ level }) => level === "error" || level === "warning"),
        };
      }),

    act: (tab, input) => {
      const { action } = input;
      if (action === "accept" || action === "dismiss") {
        const accept = action === "accept";
        const answer = async (page: Page, now: Tab) => {
          const ok = await page.answer(now, accept, input.value ?? "");
          if (ok) await rest(REACTS_MS);
          return { ok };
        };
        return withPage(tab, answer, false);
      }
      return withPage(tab, async (page, now) => {
        if (input.action !== "back" && input.action !== "forward") {
          await perform(page, input);
          return { ok: true };
        }
        return { ok: await page.step(now, input.action === "back" ? -1 : 1) };
      });
    },

    step: (tab, delta) =>
      withPage(tab, async (page, now) => ({ navigated: await page.step(now, delta) })),

    screenshot: (tab, { fullPage }) =>
      withPage(tab, async (page) => {
        const { data } = await page.send("Page.captureScreenshot", {
          format: "png",
          ...(fullPage ? { captureBeyondViewport: true } : {}),
        });
        if (typeof data !== "string" || data === "") {
          throw new Error("The browser returned an empty screenshot.");
        }
        const bytes = Buffer.from(data, "base64");
        NodeFS.mkdirSync(capturesDir, { recursive: true, mode: 0o700 });
        const name = `${sanitizeFilePart(tab.threadId)}-${sanitizeFilePart(tab.tabId)}-${Date.now()}.png`;
        const path = NodePath.join(capturesDir, name);
        NodeFS.writeFileSync(path, bytes, { mode: 0o600 });
        return { path, bytes: bytes.byteLength };
      }),

    evaluate: (tab, expression) =>
      withPage(tab, async (page) => {
        const answer = await page.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
          timeout: 10_000,
        });
        const thrown = thrownBy(answer);
        if (thrown !== undefined) {
          const error = (thrown ?? "JavaScript evaluation failed.").slice(0, 2_048);
          return { value: null, truncated: false, error };
        }
        const value = valueOf(answer) ?? null;
        const text = JSON.stringify(value) ?? "null";
        return text.length > MAX_EVAL_CHARS
          ? { value: text.slice(0, MAX_EVAL_CHARS), truncated: true, error: null }
          : { value, truncated: false, error: null };
      }),
  };
};
