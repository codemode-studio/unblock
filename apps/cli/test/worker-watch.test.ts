import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as WorkerWatch from "../src/worker-watch.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));

let folder: string;

const setup = () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "worker-watch-"));
};

/** Runs `afterReady` once the worker watching `folder` is ready, and returns how its stream ended. */
const watchUntilEnd = (afterReady: () => void) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const fiber = yield* WorkerWatch.watch(folder, {
        recursive: true,
        delivering: true,
        onReady: () => Deferred.doneUnsafe(ready, Exit.void),
      }).pipe(Stream.runDrain, Effect.exit, Effect.forkChild);
      yield* Deferred.await(ready);
      afterReady();
      return yield* Fiber.join(fiber);
    }),
  );

const failureOf = (exit: Exit.Exit<void, unknown>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "the stream did not fail";

const inotifyInstances = () =>
  NodeFS.readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return NodeFS.readlinkSync(`/proc/self/fd/${fd}`) === "anon_inode:inotify";
    } catch {
      return false;
    }
  }).length;

describe("WorkerWatch", () => {
  afterEach(() => {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  });

  it("reports a file written in the folder once its worker is ready", async () => {
    setup();
    NodeFS.mkdirSync(NodePath.join(folder, "notes"));
    const path = NodePath.join("notes", "extension.json");

    const event = await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const fiber = yield* WorkerWatch.watch(folder, {
          recursive: true,
          delivering: true,
          onReady: () => Deferred.doneUnsafe(ready, Exit.void),
        }).pipe(
          Stream.filter((change) => change.path === path),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Deferred.await(ready);
        NodeFS.writeFileSync(NodePath.join(folder, path), "{}");
        return yield* Fiber.join(fiber);
      }),
    );

    expect(event).toEqual(Option.some({ _tag: "Create", path }));
  });

  it("follows a folder given as a symbolic link and reports a write in it", async () => {
    setup();
    const target = NodePath.join(folder, "target");
    NodeFS.mkdirSync(target);
    const link = NodePath.join(folder, "link");
    NodeFS.symlinkSync(target, link);

    const event = await Effect.runPromise(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const fiber = yield* WorkerWatch.watch(link, {
          recursive: true,
          delivering: true,
          onReady: () => Deferred.doneUnsafe(ready, Exit.void),
        }).pipe(
          Stream.filter((change) => change.path === "extension.json"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Deferred.await(ready);
        NodeFS.writeFileSync(NodePath.join(target, "extension.json"), "{}");
        return yield* Fiber.join(fiber);
      }),
    );

    expect(event).toEqual(Option.some({ _tag: "Create", path: "extension.json" }));
  });

  it.runIf(process.platform === "linux")(
    "fails its stream when the folder it watches is removed",
    async () => {
      setup();

      const ended = await watchUntilEnd(() => NodeFS.rmSync(folder, { recursive: true }));

      expect(failureOf(ended)).toContain(`${folder} was removed or replaced.`);
    },
  );

  it.runIf(process.platform === "darwin")(
    "fails its stream at the next change in a folder that replaced the one it watches",
    async () => {
      setup();
      const replacement = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "worker-watch-next-"));

      const ended = await watchUntilEnd(() => {
        NodeFS.rmSync(folder, { recursive: true });
        NodeFS.renameSync(replacement, folder);
        NodeFS.writeFileSync(NodePath.join(folder, "extension.json"), "{}");
      });

      expect(failureOf(ended)).toContain(`${folder} was removed or replaced.`);
    },
  );

  it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
    "fails its stream when its worker crashes, and the process goes on",
    async () => {
      setup();
      const unreadable = NodePath.join(folder, "unreadable");

      const ended = await watchUntilEnd(() => NodeFS.mkdirSync(unreadable, { mode: 0 })).finally(
        () => NodeFS.chmodSync(unreadable, 0o700),
      );

      expect(failureOf(ended)).toContain("EACCES");
    },
  );

  it.runIf(process.platform === "linux")(
    "ends its worker, with the worker's own watches, when its stream closes",
    async () => {
      setup();
      const before = inotifyInstances();

      const whileWatching = await Effect.runPromise(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          yield* WorkerWatch.watch(folder, {
            recursive: true,
            delivering: true,
            onReady: () => Deferred.doneUnsafe(ready, Exit.void),
          }).pipe(Stream.runDrain, Effect.forkScoped);
          yield* Deferred.await(ready);
          return inotifyInstances();
        }).pipe(Effect.scoped),
      );

      expect({ whileWatching, after: inotifyInstances() }).toEqual({
        whileWatching: before + 1,
        after: before,
      });
    },
  );
});
