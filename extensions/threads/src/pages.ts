import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Caller } from "@unblock/contracts/caller";
import { ThreadId } from "@unblock/orchestration-contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_LAYOUT_GUIDE,
  HTML_RENDER_MAX_HEIGHT,
  HTML_RENDER_MAX_TITLE_LENGTH,
  HTML_RENDER_MIN_HEIGHT,
  HTML_RENDER_THEME_GUIDE,
} from "@unblock/orchestration-shared/htmlRender";
import * as ServerConfig from "@unblock/orchestration/config";
import * as HtmlRender from "@unblock/orchestration/htmlRender/HtmlRender";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { type Drive, refuse } from "./commands.ts";

const PICTURES_KEPT = 40;

const PAGE_RULES = [
  "Inline <style> and <script>. Public https URLs load, so scripts, fonts and images may come from a CDN; localhost and private networks don't.",
  "Images by absolute path are inlined if this thread may read any file; embed other local files as data: URIs.",
].join(" ");

const Source = {
  path: Schema.optional(
    Schema.String.annotate({
      description: "Absolute path to a full HTML document. Pass this or html.",
    }),
  ),
  html: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512_000))),
};

const Preview = Command.make("threads.previewHtml", {
  title: "Check a page",
  description: `Draws HTML out of sight before threads_renderHtml shows it. Saves a PNG to look at and returns its path, contentHeight and console output. ${PAGE_RULES}`,
  access: "read",
  expose: ["agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    ...Source,
    width: Schema.optional(
      Schema.Int.annotate({
        description: `CSS pixels, 240 to 1600. Default ${HTML_RENDER_COLUMN_WIDTH}.`,
      }),
    ),
    appearance: Schema.optional(Schema.Literals(["dark", "light"])),
  }),
  output: Schema.Struct({
    path: Schema.String,
    width: Schema.Int,
    contentHeight: Schema.Int,
    capturedHeight: Schema.Int,
    consoleMessages: Schema.Array(Schema.Struct({ level: Schema.String, text: Schema.String })),
    missingImages: Schema.optional(Schema.Array(Schema.String)),
  }),
});

const Render = Command.make("threads.renderHtml", {
  title: "Show a page",
  description: `Shows a finished HTML page (chart, diagram, mockup) live in this thread. Don't announce or restate it. ${PAGE_RULES} ${HTML_RENDER_LAYOUT_GUIDE} ${HTML_RENDER_THEME_GUIDE}`,
  access: "read",
  expose: ["agent"],
  acceptsLinks: true,
  listedToAgents: true,
  input: Schema.Struct({
    ...Source,
    title: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(HTML_RENDER_MAX_TITLE_LENGTH),
    ),
    height: Schema.Int.annotate({
      description: `CSS pixels, ${HTML_RENDER_MIN_HEIGHT} to ${HTML_RENDER_MAX_HEIGHT}, until the page has said its own. Use threads_previewHtml's contentHeight.`,
    }),
  }),
  output: Schema.Struct({
    htmlRender: Schema.Struct({
      attachmentId: Schema.String,
      title: Schema.String,
      height: Schema.Number,
      heights: Schema.optional(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int]))),
    }),
    message: Schema.String,
  }),
});

const SHOWN =
  "The page is in the thread now. Don't mention or describe it; reply with only what it doesn't already say.";

/** The kernel reads a page's files itself, so only an agent that may read any file names one. */
const sourceFor = (
  caller: Caller,
  { path, html }: { readonly path?: string | undefined; readonly html?: string | undefined },
) => {
  const localImages = caller.level === "full-access";
  const inline = path !== undefined && html?.trim() === "" ? undefined : html;
  if (inline !== undefined && path === undefined) {
    return Effect.succeed({ html: inline, localImages });
  }
  if (path === undefined || inline !== undefined) {
    return refuse("Pass exactly one of html or path.");
  }
  return localImages
    ? Effect.succeed({ path, localImages })
    : refuse("Pass html instead of path: only a thread with full access may pass a path.");
};

const threadOfAgent = (caller: Caller) =>
  caller.thread === undefined
    ? refuse("Only a thread's own agent shows a page in it.")
    : Effect.succeed(ThreadId.make(caller.thread));

const savePicture = async (folder: string, png: string) => {
  await NodeFS.promises.mkdir(folder, { recursive: true, mode: 0o700 });
  const path = NodePath.join(folder, `${Date.now()}-${NodeCrypto.randomUUID()}.png`);
  await NodeFS.promises.writeFile(path, Buffer.from(png, "base64"), { mode: 0o600 });
  const older = (await NodeFS.promises.readdir(folder)).toSorted().slice(0, -PICTURES_KEPT);
  await Promise.all(
    older.map((name) => NodeFS.promises.rm(NodePath.join(folder, name), { force: true })),
  );
  return path;
};

export const register = Effect.fnUntraced(function* ({ failure }: Drive) {
  const pages = yield* HtmlRender.HtmlRender;
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const pictures = NodePath.join(providerStatusCacheDir, "page-previews");

  yield* Command.handle(Preview, ({ width, appearance, ...page }, caller) =>
    Effect.gen(function* () {
      yield* threadOfAgent(caller);
      const source = yield* sourceFor(caller, page);
      const { png, ...seen } = yield* pages
        .preview({ ...source, width, appearance })
        .pipe(Effect.mapError(failure));
      const path = yield* Effect.tryPromise({
        try: () => savePicture(pictures, png),
        catch: failure,
      });
      return { path, ...seen };
    }),
  );

  yield* Command.handle(Render, ({ title, height, ...page }, caller) =>
    Effect.gen(function* () {
      const threadId = yield* threadOfAgent(caller);
      const source = yield* sourceFor(caller, page);
      const htmlRender = yield* pages
        .publish({ ...source, threadId, title, height })
        .pipe(Effect.mapError(failure));
      return { htmlRender, message: SHOWN };
    }),
  );
});
