import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { SpaceId } from "../src/model.ts";
import * as SpaceRegistry from "../src/registry.ts";
import type { SocketState } from "../src/socket.ts";

const files = FileSystem.layerNoop({
  makeDirectory: (path, options) => Effect.sync(() => void NodeFS.mkdirSync(path, options)),
  watch: (path, options) =>
    Stream.callback((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          NodeFS.watch(path, (_event, name) => {
            if (name !== null) Queue.offerUnsafe(queue, { _tag: "Update", path: name });
          }),
        ),
        (watcher) => Effect.sync(() => watcher.close()),
      ).pipe(Effect.tap(() => Effect.sync(() => options?.onReady?.()))),
    ),
});

const withFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.scoped(Effect.provide(effect, files));

const temps: Array<string> = [];

const makeHome = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "unblock-spaces-"));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of temps.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("spaces registry", () => {
  it("keeps a space's color through a rename and clears it on null", async () => {
    const id = SpaceId.make("work");
    await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home: makeHome(),
            currentSpace: SpaceId.make("default"),
            probeSpace: () => Effect.succeed("stopped" as const),
          });
          yield* registry.create({ id });
          yield* registry.update({ id, color: "blue" });
          expect(yield* registry.update({ id, name: "Studio" })).toMatchObject({
            name: "Studio",
            color: "blue",
          });
          expect(yield* registry.update({ id, color: null })).not.toHaveProperty("color");
        }),
      ),
    );
  });

  it("reports a stop when a subscriber first saw a running space between file notifications", async () => {
    const home = makeHome();
    const id = SpaceId.make("work");
    await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const probes = yield* Queue.unbounded<SocketState>();
          let state: SocketState = "stopped";
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("default"),
            probeSpace: () =>
              Effect.sync(() => {
                Queue.offerUnsafe(probes, state);
                return state;
              }),
          });
          const refresh = Effect.gen(function* () {
            yield* Queue.clear(probes);
            NodeFS.utimesSync(NodePath.join(home, "spaces.json"), new Date(), new Date());
            yield* Queue.take(probes);
          });
          yield* registry.create({ id });
          yield* refresh;
          state = "listening";
          const pull = yield* Stream.toPull(registry.watch);
          const [initial] = yield* pull;
          expect(initial.item).toMatchObject({
            _tag: "Snapshot",
            documents: expect.arrayContaining([expect.objectContaining({ id, running: true })]),
          });
          state = "stopped";
          yield* refresh;
          yield* registry.update({ id, name: "Renamed" });
          const [next] = yield* pull;
          expect(next.item).toMatchObject({
            _tag: "Snapshot",
            documents: expect.arrayContaining([expect.objectContaining({ id, running: false })]),
          });
        }),
      ),
    );
  });

  it("seeds default, discovers spaces on disk, creates, updates, watches and enforces removal rules", async () => {
    const home = makeHome();
    NodeFS.mkdirSync(NodePath.join(home, "spaces", "existing-on-disk"), { recursive: true });
    const states = new Map<string, SocketState>([["default", "listening"]]);

    const result = await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("default"),
            probeSpace: (id) => Effect.sync(() => states.get(id) ?? "stopped"),
          });

          const initial = yield* registry.list;
          expect(initial.map((s) => s.id)).toEqual(["default", "existing-on-disk"]);
          expect(initial[0]?.current).toBe(true);
          expect(initial[0]?.running).toBe(true);
          expect(initial[1]?.name).toBe("Existing On Disk");

          const created = yield* registry.create({
            id: SpaceId.make("work"),
            name: "Work Space",
            description: "Isolated company repos",
          });
          expect(created.id).toBe("work");
          expect(created.name).toBe("Work Space");
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work", "extensions"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work", "data"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work", "secrets"))).toBe(true);

          // Duplicate id fails.
          const duplicate = yield* Effect.flip(registry.create({ id: SpaceId.make("work") }));
          expect(duplicate.message).toContain("already exists");

          // Update name and description.
          const updated = yield* registry.update({
            id: SpaceId.make("work"),
            name: "Work",
            description: "Updated",
          });
          expect(updated.name).toBe("Work");
          expect(updated.description).toBe("Updated");

          // Cannot remove default space.
          const removeDefault = yield* Effect.flip(registry.remove(SpaceId.make("default")));
          expect(removeDefault.message).toContain("cannot be removed");

          // Cannot remove a space while its kernel is running or state is uncertain.
          states.set("work", "listening");
          const removeRunning = yield* Effect.flip(registry.remove(SpaceId.make("work")));
          expect(removeRunning.message).toContain("running kernel");

          states.set("work", "unknown");
          const removeUnknown = yield* Effect.flip(registry.remove(SpaceId.make("work")));
          expect(removeUnknown.message).toContain("Could not confirm");

          // Stopping it allows clean removal of both registry entry and folder.
          states.set("work", "stopped");
          const removed = yield* registry.remove(SpaceId.make("work"));
          expect(removed).toEqual({ removed: true });
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work"))).toBe(false);

          // Watch emits snapshot of remaining spaces.
          const first = yield* registry.watch.pipe(Stream.take(1), Stream.runCollect);
          return { initialCount: initial.length, first: [...first] };
        }),
      ),
    );

    expect(result.first[0]?.item._tag).toBe("Snapshot");
    if (result.first[0]?.item._tag === "Snapshot") {
      expect(result.first[0].item.documents.map((d) => d.id)).toEqual([
        "default",
        "existing-on-disk",
      ]);
    }
  });

  it("creates a space from a name alone without taking an existing id", async () => {
    const home = makeHome();
    NodeFS.mkdirSync(NodePath.join(home, "spaces", "design-lab"), { recursive: true });
    await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("default"),
            probeSpace: () => Effect.succeed("stopped" as const),
          });
          const lab = yield* registry.create({ name: "Design lab" });
          expect(lab).toMatchObject({ id: "design-lab-2", name: "Design lab", description: "" });
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "design-lab-2", "data"))).toBe(
            true,
          );
          expect((yield* registry.create({ name: "Design lab" })).id).toBe("design-lab-3");
          expect((yield* registry.create({ name: "Café Ünïcode" })).id).toBe("cafe-unicode");
          expect((yield* registry.create({ name: "工作" })).id).toBe("space");
          expect((yield* registry.create({ name: "42" })).id).toBe("space-2");
          const ids = (yield* registry.list).map((s) => s.id);
          expect(new Set(ids).size).toBe(ids.length);

          const taken = yield* Effect.flip(registry.create({ id: SpaceId.make("design-lab") }));
          expect(taken.message).toContain("already exists");
          const empty = yield* Effect.flip(registry.create({}));
          expect(empty.message).toContain("name");
        }),
      ),
    );
  });

  it("refuses removing the space currently served by this kernel", async () => {
    const home = makeHome();
    NodeFS.mkdirSync(NodePath.join(home, "spaces", "work"), { recursive: true });
    const refused = await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("work"),
            probeSpace: () => Effect.succeed("stopped" as const),
          });
          const cur = yield* registry.current;
          expect(cur.id).toBe("work");
          expect(cur.current).toBe(true);
          expect(cur.running).toBe(true);
          return yield* Effect.flip(registry.remove(SpaceId.make("work")));
        }),
      ),
    );
    expect(refused.message).toContain("is serving it");
  });

  it("rejects trailing-hyphen space ids and fails cleanly on corrupt spaces.json instead of wiping metadata", async () => {
    expect(() => Schema.decodeUnknownSync(SpaceId)("work-")).toThrow();
    expect(() => Schema.decodeUnknownSync(SpaceId)("-work")).toThrow();

    const home = makeHome();
    NodeFS.writeFileSync(NodePath.join(home, "spaces.json"), "{corrupt json");
    const err = await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("default"),
            probeSpace: () => Effect.succeed("stopped" as const),
          });
          return yield* Effect.flip(registry.list);
        }),
      ),
    );
    expect(err.message).toContain("not valid JSON");
    expect(NodeFS.readFileSync(NodePath.join(home, "spaces.json"), "utf8")).toBe("{corrupt json");
  });

  it("refuses removing a space while managed Git worktrees remain under data/threads/worktrees", async () => {
    const home = makeHome();
    const err = await Effect.runPromise(
      withFiles(
        Effect.gen(function* () {
          const registry = yield* SpaceRegistry.make({
            home,
            currentSpace: SpaceId.make("default"),
            probeSpace: () => Effect.succeed("stopped" as const),
          });
          yield* registry.create({ id: SpaceId.make("work") });
          const wt = NodePath.join(
            home,
            "spaces",
            "work",
            "data",
            "threads",
            "worktrees",
            "repo",
            "wt-1",
          );
          NodeFS.mkdirSync(wt, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(wt, ".git"), "gitdir: /tmp/fake\n", "utf8");
          const refusal = yield* Effect.flip(registry.remove(SpaceId.make("work")));
          // Worktree directory must remain untouched after refusal.
          expect(NodeFS.existsSync(NodePath.join(wt, ".git"))).toBe(true);
          // Once worktrees are cleaned up, removal succeeds.
          NodeFS.rmSync(wt, { recursive: true, force: true });
          yield* registry.remove(SpaceId.make("work"));
          return refusal;
        }),
      ),
    );
    expect(err.message).toContain("managed Git worktree");
  });
});
