import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { ExtensionStatus } from "@ade/contracts/extension";
import { Command, Extension } from "@ade/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { Commands, ExtensionHost, ExtensionLoader, Registry } from "../src/index.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

let home: string;
const builtin = () => NodePath.join(home, "builtin");
const space = () => NodePath.join(home, "space");

const write = (directory: string, id: string, behavior: string) => {
  const root = NodePath.join(directory, id);
  NodeFS.mkdirSync(root, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "extension.json"), `{"name":"${id}","version":"1.0.0"}`);
  NodeFS.writeFileSync(NodePath.join(root, "behavior"), behavior);
};

/**
 * Stands in for importing a module. An extension's `behavior` file is what its
 * `<id>.say` command answers, except "broken" (cannot be loaded) and "refuses"
 * (loads, then fails to activate).
 */
const loader = Layer.succeed(ExtensionLoader.ExtensionLoader, {
  load: ({ root }) =>
    Effect.gen(function* () {
      const behavior = NodeFS.readFileSync(NodePath.join(root, "behavior"), "utf8");
      if (behavior === "broken") {
        return yield* new ExtensionLoader.ExtensionLoadError({ reason: "Could not load it." });
      }
      const say = Command.make(`${NodePath.basename(root)}.say`, {
        title: "Say",
        input: Schema.Struct({}),
        output: Schema.String,
      });
      return Extension.make({
        activate:
          behavior === "refuses"
            ? Effect.fail("It refused.")
            : Command.handle(say, () => Effect.succeed(behavior)),
      });
    }),
});

/**
 * A file system whose first watcher on each directory can be made to fail,
 * the way Node's recursive watcher does when a folder is deleted under it.
 */
let breakWatchers = Deferred.makeUnsafe<void>();
const fileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const broken = new Set<string>();
    return {
      ...fs,
      watch: (path, options) => {
        if (broken.has(path)) return fs.watch(path, options);
        broken.add(path);
        const failure = Stream.unwrap(
          Effect.as(Deferred.await(breakWatchers), fs.watch(`${path}/gone`)),
        );
        return Stream.merge(fs.watch(path, options), failure, { haltStrategy: "either" });
      },
    };
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const kernel = () =>
  Layer.mergeAll(Commands.layer, ExtensionHost.layer).pipe(
    Layer.provideMerge(Registry.layer),
    Layer.provide(
      Layer.succeed(ExtensionHost.ExtensionHostConfig, {
        sources: [
          { source: "builtin", directory: builtin() },
          { source: "space", directory: space() },
        ],
      }),
    ),
    Layer.provide(loader),
    Layer.provide(fileSystem),
  );

const run = <A, E>(effect: Effect.Effect<A, E, Commands.Commands | ExtensionHost.ExtensionHost>) =>
  Effect.runPromise(effect.pipe(Effect.provide(kernel()), Effect.scoped));

type Extensions = ReadonlyMap<string, ExtensionStatus>;
const Extensions = { none: (): Extensions => new Map() };

/** Waits until the extensions the host reports satisfy `predicate`. */
const until = (predicate: (extensions: Extensions) => boolean) =>
  Effect.gen(function* () {
    const host = yield* ExtensionHost.ExtensionHost;
    yield* host.watch.pipe(
      Stream.scan(Extensions.none, (extensions, event) => {
        if (event._tag === "Snapshot") {
          return new Map(event.extensions.map((status) => [status.id, status]));
        }
        const next = new Map(extensions);
        if (event._tag === "Removed") next.delete(event.id);
        else next.set(event.status.id, event.status);
        return next;
      }),
      // `scan` emits its empty seed before the snapshot arrives.
      Stream.drop(1),
      Stream.filter(predicate),
      Stream.runHead,
    );
  });

const say = (id: string) =>
  Effect.gen(function* () {
    const commands = yield* Commands.Commands;
    return yield* commands.invoke(`${id}.say`, {});
  });

const setup = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "host-"));
  NodeFS.mkdirSync(builtin());
  breakWatchers = Deferred.makeUnsafe<void>();
};

describe("ExtensionHost", () => {
  afterEach(() => {
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  it("removes everything an extension registered when its folder is deleted", async () => {
    setup();
    write(space(), "notes", "hello");

    const result = await run(
      Effect.gen(function* () {
        const before = yield* say("notes");
        NodeFS.rmSync(NodePath.join(space(), "notes"), { recursive: true });
        yield* until((extensions) => !extensions.has("notes"));
        const after = yield* Effect.flip(say("notes"));
        const commands = yield* (yield* Commands.Commands).list;
        return { before, after: after._tag, commands };
      }),
    );

    expect(result).toEqual({ before: "hello", after: "CommandNotFound", commands: [] });
  });

  it("lets a space extension replace the built-in one with the same id, and gives it back", async () => {
    setup();
    write(builtin(), "notes", "built in");
    write(space(), "notes", "mine");

    const result = await run(
      Effect.gen(function* () {
        const replaced = yield* say("notes");
        NodeFS.rmSync(NodePath.join(space(), "notes"), { recursive: true });
        yield* until((extensions) => extensions.get("notes")?.source === "builtin");
        return { replaced, restored: yield* say("notes") };
      }),
    );

    expect(result).toEqual({ replaced: "mine", restored: "built in" });
  });

  it("keeps the last good version when a newer one cannot load or activate", async () => {
    setup();
    write(space(), "notes", "v1");

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const status = Effect.map(host.list, (all) => all.find((entry) => entry.id === "notes"));

        write(space(), "notes", "broken");
        yield* until((extensions) => extensions.get("notes")?.error === "Could not load it.");
        const afterBroken = { answer: yield* say("notes"), state: (yield* status)?.state };

        write(space(), "notes", "refuses");
        yield* until(
          (extensions) => extensions.get("notes")?.error?.startsWith("Activation failed") === true,
        );
        const afterRefusal = { answer: yield* say("notes"), state: (yield* status)?.state };

        write(space(), "notes", "v2");
        yield* until((extensions) => extensions.get("notes")?.error === undefined);
        const afterFix = { answer: yield* say("notes"), error: (yield* status)?.error };

        return { afterBroken, afterRefusal, afterFix };
      }),
    );

    expect(result).toEqual({
      afterBroken: { answer: "v1", state: "active" },
      afterRefusal: { answer: "v1", state: "active" },
      afterFix: { answer: "v2", error: undefined },
    });
  });

  it("keeps noticing changes after its file watcher fails", async () => {
    setup();
    write(space(), "notes", "before");

    const result = await run(
      Effect.gen(function* () {
        yield* Deferred.succeed(breakWatchers, undefined);
        write(space(), "notes", "after");
        write(space(), "added", "new");
        yield* until(
          (extensions) =>
            extensions.get("added")?.state === "active" &&
            extensions.get("notes")?.generation === 2,
        );
        return { notes: yield* say("notes"), added: yield* say("added") };
      }),
    );

    expect(result).toEqual({ notes: "after", added: "new" });
  });

  it("reports an extension that never loaded without stopping the others", async () => {
    setup();
    write(space(), "bad", "broken");
    write(space(), "good", "fine");

    const result = await run(
      Effect.gen(function* () {
        const host = yield* ExtensionHost.ExtensionHost;
        const states = (yield* host.list).map((entry) => `${entry.id}:${entry.state}`).toSorted();
        return { states, good: yield* say("good") };
      }),
    );

    expect(result).toEqual({ states: ["bad:failed", "good:active"], good: "fine" });
  });
});
