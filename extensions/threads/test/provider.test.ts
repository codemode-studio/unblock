import { ProviderInstanceId } from "@unblock/orchestration-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "vite-plus/test";

import { makeRefresh, refreshOnAuthChange, resolveInstances } from "../src/provider.ts";

it("inherits program and launchArguments across default and custom instances while keeping secondary homes isolated", () => {
  const resolved = resolveInstances(
    { id: ProviderInstanceId.make("grok"), name: "Grok Build" },
    "grok",
    {
      program: " /space/grok ",
      launchArguments: "--space-arg",
      home: " ~/.grok-work ",
      instances: [
        { id: "grok", name: "Grok Work", program: "  ", accentColor: "purple" },
        { id: "grok-alt", name: "Grok Alt", program: " ", home: "~/.grok-alt" },
        { id: "grok-clean", name: "Grok Clean", launchArguments: "" },
        { id: "grok-alt", name: "Duplicate Alt", program: "/ignored/grok" },
      ],
    },
  );
  expect(resolved).toEqual([
    {
      identity: {
        id: "grok",
        name: "Grok Work",
        accentColor: "purple",
        signIn: { folder: "~/.grok-work", own: false },
      },
      chosen: {
        program: "/space/grok",
        launchArguments: "--space-arg",
        home: "~/.grok-work",
      },
    },
    {
      identity: {
        id: "grok-alt",
        name: "Grok Alt",
        signIn: { folder: "~/.grok-alt", own: false },
      },
      chosen: {
        program: "/space/grok",
        launchArguments: "--space-arg",
        home: "~/.grok-alt",
      },
    },
    {
      identity: {
        id: "grok-clean",
        name: "Grok Clean",
        signIn: { folder: "", own: false },
      },
      chosen: {
        program: "/space/grok",
        launchArguments: "",
        home: "",
      },
    },
  ]);
});

it("applies space fields only to the inherited primary identity, including an empty home", () => {
  const base = { id: ProviderInstanceId.make("claudeAgent"), name: "Claude Code" };
  const shared = { program: "/shared/claude", home: "~/user", launchArguments: "--shared" };
  const space = { program: "/space/claude", home: "", launchArguments: "--space" };
  const instances = [
    { ...base, ...shared },
    { id: "alternate", name: "Alt", ...shared },
  ];
  const instancesOf = (layer: "space" | "user", list: "space" | "user") =>
    resolveInstances(base, "claude", {
      ...space,
      instances,
      layers: { program: layer, home: layer, launchArguments: layer, instances: list },
    });
  const resolve = (layer: "space" | "user", list: "space" | "user") =>
    instancesOf(layer, list).map(({ chosen }) => chosen);
  const own = (layer: "space" | "user", list: "space" | "user") =>
    instancesOf(layer, list).map(({ identity }) => identity.signIn.own);
  expect(resolve("space", "user")).toEqual([space, shared]);
  expect(resolve("space", "space")).toEqual([shared, shared]);
  expect(resolve("user", "space")).toEqual([shared, shared]);
  expect(own("space", "user")).toEqual([true, false]);
  expect(own("user", "space")).toEqual([true, true]);
  expect(own("user", "user")).toEqual([false, false]);
});

it("an auth refresh can replace its own account and release the provider lock", async () => {
  const completed = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const outer = yield* Effect.scope;
        const account = yield* Scope.fork(outer);
        const lock = yield* Semaphore.make(1);
        const replaced = yield* Deferred.make<void>();
        const refresh = Effect.forEach([account], (scope) => Scope.close(scope, Exit.void), {
          concurrency: "unbounded",
        }).pipe(
          Effect.andThen(Deferred.succeed(replaced, undefined)),
          Effect.asVoid,
          lock.withPermit,
        );
        yield* Effect.sleep("1 millis").pipe(
          Effect.andThen(refreshOnAuthChange(refresh, outer)),
          Effect.forkIn(account, { startImmediately: true }),
        );
        const finished = yield* Deferred.await(replaced).pipe(
          Effect.andThen(lock.withPermit(Effect.succeed(true))),
          Effect.timeoutOption("1 second"),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("1 second");
        return Option.getOrElse(yield* Fiber.join(finished), () => false);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
  expect(completed).toBe(true);
});

it("makeRefresh coalesces changed refreshes onto in-flight work while keeping full refreshes thorough", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      let current = ["codex"];
      const runs: Array<{ readonly entries: ReadonlyArray<string>; readonly mode: string }> = [];
      let started = yield* Deferred.make<void>();
      let release = yield* Deferred.make<void>();

      const refresher = yield* makeRefresh({
        read: Effect.sync(() => current),
        signatureOf: (entries) => JSON.stringify(entries),
        run: (entries, mode) =>
          Effect.gen(function* () {
            runs.push({ entries: [...entries], mode });
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return entries.length;
          }),
      });

      const first = yield* Effect.forkChild(refresher.changed);
      yield* Deferred.await(started);
      const joined = yield* Effect.forkChild(refresher.changed, { startImmediately: true });
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(first)).toBe(1);
      expect(yield* Fiber.join(joined)).toBe(1);
      expect(runs).toEqual([{ entries: ["codex"], mode: "changed" }]);

      started = yield* Deferred.make<void>();
      release = yield* Deferred.make<void>();
      const partial = yield* Effect.forkChild(refresher.changed);
      yield* Deferred.await(started);
      const explicitFull = yield* Effect.forkChild(refresher.full, { startImmediately: true });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(partial)).toBe(1);
      expect(yield* Fiber.join(explicitFull)).toBe(1);
      expect(runs.slice(-2)).toEqual([
        { entries: ["codex"], mode: "changed" },
        { entries: ["codex"], mode: "all" },
      ]);

      current = ["codex", "codex-work"];
      started = yield* Deferred.make<void>();
      release = yield* Deferred.make<void>();
      const fullRun = yield* Effect.forkChild(refresher.full);
      yield* Deferred.await(started);
      const joinedByChanged = yield* Effect.forkChild(refresher.changed, {
        startImmediately: true,
      });
      const auth = yield* Effect.forkChild(refresher.all, { startImmediately: true });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(fullRun)).toBe(2);
      expect(yield* Fiber.join(joinedByChanged)).toBe(2);
      expect(yield* Fiber.join(auth)).toBe(2);
      expect(runs.slice(-2)).toEqual([
        { entries: ["codex", "codex-work"], mode: "all" },
        { entries: ["codex", "codex-work"], mode: "all" },
      ]);
    }),
  );
});
