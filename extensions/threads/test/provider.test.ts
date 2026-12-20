import { ProviderInstanceId } from "@unblock/orchestration-contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { expect, it } from "vite-plus/test";

import { refreshOnAuthChange, resolveInstances } from "../src/provider.ts";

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
      identity: { id: "grok", name: "Grok Work", accentColor: "purple" },
      chosen: {
        program: "/space/grok",
        launchArguments: "--space-arg",
        home: "~/.grok-work",
      },
    },
    {
      identity: { id: "grok-alt", name: "Grok Alt" },
      chosen: {
        program: "/space/grok",
        launchArguments: "--space-arg",
        home: "~/.grok-alt",
      },
    },
    {
      identity: { id: "grok-clean", name: "Grok Clean" },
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
  const resolve = (layer: "space" | "user", list: "space" | "user") =>
    resolveInstances(base, "claude", {
      ...space,
      instances,
      layers: { program: layer, home: layer, launchArguments: layer, instances: list },
    }).map(({ chosen }) => chosen);
  expect(resolve("space", "user")).toEqual([space, shared]);
  expect(resolve("space", "space")).toEqual([shared, shared]);
  expect(resolve("user", "space")).toEqual([shared, shared]);
});

it("an auth refresh can replace its own account and release the provider lock", async () => {
  await Effect.runPromise(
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
        yield* refreshOnAuthChange(refresh, outer).pipe(Effect.forkIn(account));
        yield* Deferred.await(replaced);
        yield* lock.withPermit(Effect.void);
      }),
    ),
  );
});
