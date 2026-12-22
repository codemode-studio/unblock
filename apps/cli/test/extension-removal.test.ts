import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { gitIn, invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import {
  SLOW,
  onSocket,
  startSpace,
  stopSpace,
  writeSpaceExtension,
  waitForExtension,
  active,
  gone,
  sourceOf,
  statusOf,
  simpleExtension,
} from "./extension-cli.ts";

const REMOVED_KEPT = 20;

const removeAs = (caller: Caller, id: string) =>
  invokeAs<{ readonly id: string; readonly title: string }>(caller, "extensions.remove", { id });

const filesOf = (root: string) =>
  NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => NodeFS.statSync(NodePath.join(root, file)).isFile())
    .toSorted()
    .map((file) => {
      const content = NodeFS.readFileSync(NodePath.join(root, file));
      return `${file} ${NodeCrypto.createHash("sha1").update(content).digest("hex")}`;
    });

const inStore = (home: string, statement: string, ...values: ReadonlyArray<string>) => {
  const database = new DatabaseSync(NodePath.join(home, "spaces", "default", "data.db"));
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database.prepare(statement).run(...values);
  } finally {
    database.close();
  }
};

const nestedRepository = (folder: string) => {
  NodeFS.mkdirSync(folder, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "lib.ts"), "export const answer = 42;\n");
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", "--all"],
    ["commit", "--quiet", "-m", "Vendored"],
  ]) {
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args],
      {
        cwd: folder,
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@localhost",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@localhost",
        },
      },
    );
  }
};

describe("removing an extension", () => {
  it(
    "removes an extension added by hand, whether or not it was ever recorded, as a change undo brings back with its ignored files and nested repositories, and refuses built-ins, files, thread agents and callers below full access",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const beforeRecording = writeSpaceExtension(home, "default", "handmade", {
          code: simpleExtension("handmade", "pong"),
          description: "Answers pong",
        });
        const ignored = NodePath.join(beforeRecording, "node_modules", "dep");
        NodeFS.mkdirSync(ignored, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(ignored, "index.js"), "module.exports = 1;\n");
        nestedRepository(NodePath.join(beforeRecording, "vendor", "lib"));
        const original = filesOf(beforeRecording);
        const strayFile = NodePath.join(home, "spaces", "default", "extensions", "stray");
        NodeFS.writeFileSync(strayFile, "not an extension");

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };

              yield* active("handmade");
              const listed = (yield* invoke<ReadonlyArray<ExtensionStatus>>(
                "extensions.list",
                {},
              )).find(({ id }) => id === "handmade");
              const threadAgent: Caller = {
                who: "agent",
                level: "full-access",
                thread: "thread-1",
              };
              const refusals = {
                threadAgent: yield* why(removeAs(threadAgent, "handmade")),
                threadAgentKeep: yield* why(
                  invokeAs(threadAgent, "extensions.keep", { change: "0".repeat(40) }),
                ),
                threadAgentUndo: yield* why(
                  invokeAs(threadAgent, "extensions.undo", { change: "0".repeat(40) }),
                ),
                recordingStarted: NodeFS.existsSync(
                  NodePath.join(home, "spaces", "default", "extensions", ".git"),
                ),
                builtIn: yield* why(removeAs(person, "themes")),
                belowFullAccess: (yield* Effect.flip(
                  removeAs({ who: "person", level: "auto" }, "handmade"),
                ))._tag,
                unknown: yield* why(removeAs(person, "no-such-extension")),
                notAFolder: yield* why(removeAs(person, "stray")),
                fileKept: NodeFS.existsSync(strayFile),
                folderKept: NodeFS.existsSync(beforeRecording),
              };

              const removal = yield* removeAs({ who: "agent", level: "full-access" }, "handmade");
              yield* gone("handmade");
              const afterRemoval = {
                folder: NodeFS.existsSync(beforeRecording),
                command: (yield* Effect.flip(invoke("handmade.ping", {})))._tag,
              };
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("handmade");
              const afterUndo = {
                files: filesOf(beforeRecording),
                command: yield* invoke<string>("handmade.ping", {}),
              };

              const neverRecorded = writeSpaceExtension(home, "default", "unrecorded", {
                code: simpleExtension("unrecorded", "still here"),
              });
              yield* active("unrecorded");
              const second = yield* removeAs(person, "unrecorded");
              yield* gone("unrecorded");
              const unrecordedFolderAfterRemoval = NodeFS.existsSync(neverRecorded);
              yield* invoke("extensions.undo", { change: second.id });
              yield* active("unrecorded");

              const removedFolders = NodePath.join(
                home,
                "spaces",
                "default",
                "data",
                "extensions",
                "removed",
              );
              const emptyAfterUndo = NodeFS.readdirSync(removedFolders);
              const bulk = Array.from({ length: 21 }, (_, index) => `bulk-${index + 10}`);
              for (const id of bulk) {
                const root = NodePath.join(home, "spaces", "default", "extensions", id);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), id);
                yield* removeAs(person, id);
              }
              const keptFolders = NodeFS.readdirSync(removedFolders)
                .map((name) => name.slice(0, "bulk-00".length))
                .toSorted();

              return {
                emptyAfterUndo,
                keptFolders: { all: keptFolders, expected: bulk.slice(1) },
                description: listed?.description,
                refusals,
                title: removal.title,
                afterRemoval,
                afterUndo,
                unrecordedFolderAfterRemoval,
                unrecordedAfterUndo: yield* invoke<string>("unrecorded.ping", {}),
              };
            }),
          );

          expect(result.keptFolders.all).toEqual(result.keptFolders.expected);
          expect(result).toMatchObject({
            emptyAfterUndo: [],
            description: "Answers pong",
            refusals: {
              builtIn:
                "extensions.remove failed: themes is built in, so it cannot be removed. Disable it instead.",
              threadAgent:
                "extensions.remove failed: A thread's agent cannot remove an extension. Ask the person to remove it.",
              threadAgentKeep:
                "extensions.keep failed: A thread's agent cannot mark a change reviewed. Ask the person to review it.",
              threadAgentUndo:
                "extensions.undo failed: A thread's agent cannot undo a change. Ask the person to undo it.",
              recordingStarted: false,
              belowFullAccess: "CommandNotAllowed",
              unknown:
                "extensions.remove failed: No extension named no-such-extension in the space's extension folder.",
              notAFolder: `extensions.remove failed: ${strayFile} is not a folder, so it is not an extension. Delete it yourself.`,
              fileKept: true,
              folderKept: true,
            },
            title: "Remove handmade",
            afterRemoval: { folder: false, command: "CommandNotFound" },
            afterUndo: { files: original, command: "pong" },
            unrecordedFolderAfterRemoval: false,
            unrecordedAfterUndo: "still here",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "refuses to remove an extension an enabled one requires unless a built-in takes its place",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const baseRoot = writeSpaceExtension(home, "default", "dep-base", {
          code: simpleExtension("dep-base", "base"),
        });
        writeSpaceExtension(home, "default", "dep-child", {
          code: simpleExtension("dep-child", "child"),
          requires: ["dep-base"],
        });
        writeSpaceExtension(home, "default", "machines", {
          code: simpleExtension("machines", "override"),
        });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("dep-child");

              const required = yield* why(removeAs(person, "dep-base"));
              const requiredFolderKept = NodeFS.existsSync(baseRoot);

              const overriding = yield* sourceOf("machines");
              yield* removeAs(person, "machines");
              yield* waitForExtension((all) => all.get("machines")?.source === "builtin");

              yield* invoke("extensions.setEnabled", { id: "dep-child", enabled: false });
              yield* removeAs(person, "dep-base");

              return {
                required,
                requiredFolderKept,
                overriding,
                afterOverrideRemoved: yield* sourceOf("machines"),
                removedOnceNothingRequiresIt: !NodeFS.existsSync(baseRoot),
              };
            }),
          );

          expect(result).toEqual({
            required:
              "extensions.remove failed: dep-base cannot be removed while an enabled extension requires it. Disable or remove that extension first.",
            requiredFolderKept: true,
            overriding: "space",
            afterOverrideRemoved: "builtin",
            removedOnceNothingRequiresIt: true,
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "reaches a removed extension's folder only inside the space's removal folder, to prune it or to bring it back",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        writeSpaceExtension(home, "default", "pruned", { code: simpleExtension("pruned", "one") });
        const undone = writeSpaceExtension(home, "default", "undone", {
          code: simpleExtension("undone", "two"),
        });
        const outside = (name: string) => {
          const folder = NodePath.join(runtime, "outside", name);
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "keep.txt"), name);
          return folder;
        };
        const prunedTarget = outside("pruned-target");
        const undoneTarget = outside("undone-target");
        const pointAt = (change: string, folder: string) =>
          inStore(
            home,
            `UPDATE store_documents SET data = json_set(data, '$.folder', ?)
              WHERE extension_id = 'extensions' AND collection = 'removals' AND key = ?`,
            folder,
            change,
          );

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("undone");

              pointAt((yield* removeAs(person, "pruned")).id, prunedTarget);
              for (let index = 0; index < REMOVED_KEPT - 1; index++) {
                const root = NodePath.join(extensions, `bulk-${index + 10}`);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "notes");
                yield* removeAs(person, `bulk-${index + 10}`);
              }
              const last = yield* removeAs(person, "undone");
              pointAt(last.id, undoneTarget);
              yield* invoke("extensions.undo", { change: last.id });

              return {
                prunedTargetKept: NodeFS.existsSync(NodePath.join(prunedTarget, "keep.txt")),
                undoneTargetKept: NodeFS.existsSync(NodePath.join(undoneTarget, "keep.txt")),
                broughtBack: NodeFS.readdirSync(undone).toSorted(),
              };
            }),
          );

          expect(result).toEqual({
            prunedTargetKept: true,
            undoneTargetKept: true,
            broughtBack: ["extension.json", "src"],
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "brings a disabled extension back disabled when its removal is undone, also over the built-in it replaced and after its folder was pruned",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        for (const id of ["quiet", "tailscale", "pruned"]) {
          writeSpaceExtension(home, "default", id, { code: simpleExtension(id, "pong") });
        }

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              const removeDisabled = Effect.fnUntraced(function* (id: string) {
                yield* active(id);
                yield* invoke("extensions.setEnabled", { id, enabled: false });
                return yield* removeAs(person, id);
              });

              const removal = yield* removeDisabled("quiet");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* waitForExtension((all) => all.has("quiet"));
              const back = yield* statusOf("quiet");
              const command = (yield* Effect.flip(invoke("quiet.ping", {})))._tag;
              const enabledAgain = (yield* invoke<ExtensionStatus>("extensions.setEnabled", {
                id: "quiet",
                enabled: true,
              })).state;

              const replacing = yield* removeDisabled("tailscale");
              yield* invoke("extensions.undo", { change: replacing.id });
              yield* waitForExtension((all) => all.get("tailscale")?.source === "space");
              const overBuiltIn = yield* statusOf("tailscale");

              const pruned = yield* removeDisabled("pruned");
              yield* gone("pruned");
              for (let index = 0; index < REMOVED_KEPT; index++) {
                const root = NodePath.join(extensions, `bulk-${index + 10}`);
                NodeFS.mkdirSync(root);
                NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "notes");
                yield* removeAs(person, `bulk-${index + 10}`);
              }
              yield* invoke("extensions.undo", { change: pruned.id });
              yield* waitForExtension((all) => all.has("pruned"));

              return {
                state: back.state,
                command,
                enabledAgain,
                overBuiltIn,
                afterPruning: yield* statusOf("pruned"),
              };
            }),
          );

          expect(result).toEqual({
            state: "disabled",
            command: "CommandNotFound",
            enabledAgain: "active",
            overBuiltIn: { source: "space", state: "disabled" },
            afterPruning: { source: "space", state: "disabled" },
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "refuses to undo a removal while an extension with that id exists again, and undoes it once that one is removed",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        writeSpaceExtension(home, "default", "twice", { code: simpleExtension("twice", "first") });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("twice");
              const removal = yield* removeAs(person, "twice");
              yield* gone("twice");

              writeSpaceExtension(home, "default", "twice", {
                code: simpleExtension("twice", "second"),
              });
              yield* active("twice");
              const recreated = yield* removeAs(person, "twice");
              yield* gone("twice");
              yield* invoke("extensions.undo", { change: recreated.id });
              yield* active("twice");
              const refused = yield* why(invoke("extensions.undo", { change: removal.id }));
              const stillThere = yield* invoke<string>("twice.ping", {});

              yield* removeAs(person, "twice");
              yield* gone("twice");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("twice");

              return { refused, stillThere, undone: yield* invoke<string>("twice.ping", {}) };
            }),
          );

          expect(result).toEqual({
            refused: "extensions.undo failed: twice exists again. Remove it before undoing.",
            stillThere: "second",
            undone: "first",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );

  it(
    "leaves an extension and its history as they were when its removal cannot be stored",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };
        const extensions = NodePath.join(home, "spaces", "default", "extensions");
        const root = writeSpaceExtension(home, "default", "stays", {
          code: simpleExtension("stays", "pong"),
        });
        const original = filesOf(root);
        writeSpaceExtension(home, "default", "stays-off", {
          code: simpleExtension("stays-off", "pong"),
        });

        try {
          const info = await startSpace(home, env);
          const result = await onSocket(
            info.socket,
            Effect.gen(function* () {
              const person: Caller = { who: "person", level: "full-access" };
              yield* active("stays");
              yield* active("stays-off");
              yield* invoke("extensions.setEnabled", { id: "stays-off", enabled: false });

              inStore(
                home,
                `CREATE TRIGGER refuse_removals BEFORE INSERT ON store_documents
                  WHEN NEW.collection = 'removals'
                  BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
              );
              const refused = yield* why(removeAs(person, "stays"));
              yield* Effect.flip(removeAs(person, "stays-off"));
              yield* waitForExtension((all) => all.get("stays-off")?.state === "disabled");
              const afterRefusal = {
                files: filesOf(root),
                keptFolders: NodeFS.readdirSync(
                  NodePath.join(home, "spaces", "default", "data", "extensions", "removed"),
                ),
                history: gitIn(extensions, "log", "--format=%s").split("\n"),
                unrecorded: (yield* invoke<{ diff: string }>("extensions.diff", {})).diff,
                disabledOne: yield* statusOf("stays-off"),
              };

              inStore(home, "DROP TRIGGER refuse_removals");
              const removal = yield* removeAs(person, "stays");
              yield* gone("stays");
              yield* invoke("extensions.undo", { change: removal.id });
              yield* active("stays");

              return { refused, afterRefusal, later: yield* invoke<string>("stays.ping", {}) };
            }),
          );

          expect(result).toEqual({
            refused: "extensions.remove failed: The store failed: Failed to execute statement",
            afterRefusal: {
              files: original,
              keptFolders: [],
              history: ["Start recording changes"],
              unrecorded: "",
              disabledOne: { source: "space", state: "disabled" },
            },
            later: "pong",
          });
        } finally {
          await stopSpace(home, env);
        }
      });
    },
  );
});
