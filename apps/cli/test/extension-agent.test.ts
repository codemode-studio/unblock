import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import {
  SLOW,
  active,
  onSocket,
  simpleExtension,
  startSpace,
  stopSpace,
  waitForExtension,
  writeSpaceExtension,
} from "./extension-cli.ts";
import { invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";

interface Problem {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}
interface Change {
  readonly id: string;
  readonly added: number;
}
type ChangeEvent =
  | { readonly _tag: "Snapshot"; readonly documents: ReadonlyArray<Change> }
  | { readonly _tag: "Put"; readonly document: Change }
  | { readonly _tag: "Deleted"; readonly key: string };

const manifest = (version: string) =>
  JSON.stringify({
    name: "Greet",
    version,
    views: [{ id: "greet.panel", entry: "views/panel.js" }],
  });

/** What `extensions.changes` sends about the changes threads made, one at a time. */
const threadChanges = Effect.gen(function* () {
  const client = yield* KernelClient.KernelClient;
  const events = yield* Queue.unbounded<ChangeEvent>();
  yield* client["stream.subscribe"]({ id: "extensions.changes", input: { byThreads: true } }).pipe(
    Stream.runForEach(({ item }) => Queue.offer(events, item as ChangeEvent)),
    Effect.forkScoped,
  );
  return Queue.take(events);
});

it(
  "tells a thread's agent where its extension is broken, and offers its change to that thread for the person to decide",
  SLOW,
  () =>
    withShortFolder(async (runtime) => {
      const home = NodePath.join(runtime, "home");
      const env = { XDG_RUNTIME_DIR: runtime };
      try {
        const { socket } = await startSpace(home, env);
        await onSocket(
          socket,
          Effect.gen(function* () {
            const agent: Caller = { who: "agent", level: "full-access", thread: "thread-a" };
            const as = <A>(id: string, input: object) => invokeAs<A>(agent, id, input);
            const created = yield* as<{ path: string; guide: string }>("extensions.create", {
              id: "greet",
            });
            expect(NodeFS.readFileSync(created.guide, "utf8")).toContain("# Writing an extension");

            const write = (file: string, text: string) => {
              const at = NodePath.join(created.path, file);
              NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
              NodeFS.writeFileSync(at, text);
              return at;
            };
            const working = simpleExtension("greet", "hi").replace('"cli"]', '"cli", "agent"]');
            const crashing = working.replace(
              'Effect.succeed("hi")',
              'Effect.sync((): string => {\n    throw new Error("no greeting");\n  })',
            );
            write("src/index.ts", crashing);
            const view = write(
              "views/panel.js",
              "module.exports = {\n  render( { return null; },\n};\n",
            );
            write("extension.json", manifest("0.2.0"));
            yield* waitForExtension((all) => all.get("greet")?.version === "0.2.0");

            const line = crashing.split("\n").findIndex((text) => text.includes("throw")) + 1;
            expect(yield* why(as("greet.ping", {}))).toContain(
              `it crashed: Error: no greeting (src/index.ts:${line})`,
            );
            const { problems } = yield* as<{ problems: ReadonlyArray<Problem> }>(
              "extensions.check",
              { id: "greet" },
            );
            expect(problems).toEqual([
              { file: view, line: 2, message: expect.stringContaining("SyntaxError") },
            ]);
            expect(yield* why(as("extensions.commit", { id: "greet" }))).toContain("panel.js:2");

            write("views/panel.js", "module.exports = { render: () => null };\n");
            write("src/index.ts", working);
            write("extension.json", manifest("0.3.0"));
            yield* waitForExtension((all) => all.get("greet")?.version === "0.3.0");
            const revision = Effect.map(
              invoke<{ views: ReadonlyArray<{ id: string; revision: string }> }>(
                "extensions.views",
                {},
              ),
              ({ views }) => views.find(({ id }) => id === "greet.panel")?.revision,
            );
            const report = {
              view: "greet.panel",
              revision: yield* revision,
              error: "Error: no greeting to show\n    at render (views/panel.js:1:33)",
            };
            expect(yield* why(as("extensions.reportView", report))).toContain(
              "not available to agents",
            );
            yield* invoke("extensions.reportView", report);
            const failing = yield* as<{ problems: ReadonlyArray<Problem> }>("extensions.check", {
              id: "greet",
            });
            expect(failing.problems).toEqual([
              { file: view, line: 1, message: expect.stringContaining("no greeting to show") },
            ]);
            expect(yield* why(as("extensions.commit", { id: "greet" }))).toContain("panel.js:1");
            write("extension.json", manifest("0.4.0"));
            yield* waitForExtension((all) => all.get("greet")?.version === "0.4.0");
            expect(yield* revision).not.toBe(report.revision);
            yield* invoke("extensions.reportView", report);
            const change = yield* as<Change>("extensions.commit", { id: "greet" });
            for (const id of ["extensions.keep", "extensions.undo"]) {
              expect(yield* why(as(id, { change: change.id }))).toContain("Ask the person");
            }

            yield* invoke("extensions.create", { id: "mine" });
            yield* invoke("extensions.commit", { id: "mine" });
            const theirs = yield* threadChanges;
            expect(yield* theirs).toMatchObject({
              _tag: "Snapshot",
              documents: [{ id: change.id, by: { thread: "thread-a" }, reviewed: false }],
            });
            yield* invoke("extensions.keep", { change: change.id });
            expect(yield* theirs).toMatchObject({
              _tag: "Put",
              document: { id: change.id, reviewed: true },
            });
            yield* invoke("extensions.undo", { change: change.id });
            expect(yield* theirs).toEqual({ _tag: "Deleted", key: change.id });
          }),
        );
      } finally {
        await stopSpace(home, env);
      }
    }),
);

it(
  "offers an extension's page under its own name until it is turned off, and only over its own streams",
  SLOW,
  () =>
    withShortFolder(async (runtime) => {
      const home = NodePath.join(runtime, "home");
      const env = { XDG_RUNTIME_DIR: runtime };
      const root = writeSpaceExtension(home, "default", "board", {
        code: simpleExtension("board", "one"),
      });
      const declare = (version: string, stream: string) =>
        NodeFS.writeFileSync(
          NodePath.join(root, "extension.json"),
          JSON.stringify({
            name: "Team board",
            version,
            icon: "grid",
            views: [{ id: "board.page", entry: "views/page.js", slot: "page", stream }],
          }),
        );
      NodeFS.mkdirSync(NodePath.join(root, "views"));
      NodeFS.writeFileSync(
        NodePath.join(root, "views", "page.js"),
        "exports.render = () => null;\n",
      );
      declare("0.1.0", "board.notes");
      const views = Effect.map(
        invoke<{ views: ReadonlyArray<object> }>("extensions.views", {}),
        (each) => each.views,
      );
      try {
        const { socket } = await startSpace(home, env);
        await onSocket(
          socket,
          Effect.gen(function* () {
            yield* active("board");
            const page = {
              id: "board.page",
              extensionId: "board",
              slot: "page",
              title: "Team board",
              icon: "grid",
              stream: "board.notes",
            };
            expect(yield* views).toMatchObject([page]);

            declare("0.2.0", "threads.sidebar");
            yield* waitForExtension((all) => all.get("board")?.error !== undefined);
            const { problems } = yield* invoke<{ problems: ReadonlyArray<Problem> }>(
              "extensions.check",
              { id: "board" },
            );
            expect(problems).toMatchObject([
              { message: expect.stringContaining("can only follow a stream of board") },
            ]);
            expect(yield* views).toMatchObject([page]);

            declare("0.3.0", "board.notes");
            yield* waitForExtension((all) => all.get("board")?.version === "0.3.0");
            yield* invoke("extensions.setEnabled", { id: "board", enabled: false });
            expect(yield* views).toEqual([]);
          }),
        );
      } finally {
        await stopSpace(home, env);
      }
    }),
);
