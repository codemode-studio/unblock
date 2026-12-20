import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import { socketPaths } from "../src/paths.ts";
import { acquireSpaceLock } from "../src/space-lock.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { invoke, invokeAs, why } from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { runOptions } from "./test-signal.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SLOW = { timeout: 90_000 };

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const un = (
  home: string,
  args: ReadonlyArray<string>,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<CliResult> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
      env: { ...process.env, UNBLOCK_HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, stdout, stderr }));
  });

const onSocket = <A, E>(
  socket: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(Layer.provide(NodeSocket.layerNet({ path: socket }))),
      ),
      Effect.scoped,
    ),
    runOptions(),
  );

interface SpaceEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly current: boolean;
  readonly running: boolean;
}

describe("spaces", () => {
  it(
    "runs isolated concurrent spaces with separate stores, settings, extensions and bots, and enforces admin and running-kernel guards",
    SLOW,
    async () => {
      await withShortFolder(async (runtime) => {
        const home = NodePath.join(runtime, "home");
        const env = { XDG_RUNTIME_DIR: runtime };

        try {
          // Non-existent space cannot be served before creation.
          const missing = await un(home, ["serve", "--detach", "--space", "nonexistent"], env);
          expect(missing.code).toBe(1);
          expect(missing.stderr).toContain('Space "nonexistent" does not exist');

          // F3 P2: remote pairing against a non-existent space fails and does not create its folder.
          const missingConnect = await un(home, ["connect", "127.0.0.1:9"], {
            ...env,
            UNBLOCK_SPACE: "nonexistent",
          });
          expect(missingConnect.code).toBe(1);
          expect(missingConnect.stderr).toContain('Space "nonexistent" does not exist');
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "nonexistent"))).toBe(false);

          // Start default space kernel.
          const startedDefault = await un(home, ["serve", "--detach"], env);
          expect(startedDefault.code, startedDefault.stderr).toBe(0);
          const defaultInfo = JSON.parse(startedDefault.stdout) as {
            readonly pid: number;
            readonly space: string;
            readonly socket: string;
            readonly log: string;
          };
          expect(defaultInfo.space).toBe("default");
          expect(NodePath.basename(defaultInfo.socket)).toBe(
            NodePath.basename(socketPaths(home, "default").socket),
          );

          // Non-admin callers are refused from mutating spaces.
          const refusals = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const createAsAgent = yield* why(
                invokeAs({ who: "agent", level: "auto" }, "spaces.create", { id: "blocked" }),
              );
              const updateAsReadOnly = yield* why(
                invokeAs({ who: "person", level: "read-only" }, "spaces.update", {
                  id: "default",
                  name: "Nope",
                }),
              );
              const removeAsWrite = yield* why(
                invokeAs({ who: "agent", level: "auto-accept-edits" }, "spaces.remove", {
                  id: "default",
                }),
              );
              const threadAgent = {
                who: "agent",
                level: "full-access",
                thread: "thread-1",
              } as const;
              const byThreadAgent = yield* Effect.forEach(
                [
                  ["spaces.create", { id: "blocked" }],
                  ["spaces.update", { id: "default", name: "Nope" }],
                  ["spaces.remove", { id: "blocked" }],
                ] as const,
                ([command, input]) => why(invokeAs(threadAgent, command, input)),
              );
              return { createAsAgent, updateAsReadOnly, removeAsWrite, byThreadAgent };
            }),
          );
          expect(refusals.createAsAgent).toContain("full-access");
          expect(refusals.updateAsReadOnly).toContain("full-access");
          expect(refusals.removeAsWrite).toContain("full-access");
          expect(refusals.byThreadAgent).toEqual(
            ["spaces.create", "spaces.update", "spaces.remove"].map(
              (command) =>
                `${command} failed: A thread's agent can list spaces but not change them. Ask the person to change them in Settings or with \`un run\`.`,
            ),
          );

          // Create "work" space via CLI subcommand.
          const createdCli = await un(
            home,
            ["space", "create", "work", "--name", "Work Space", "--description", "Company repos"],
            env,
          );
          expect(createdCli.code, createdCli.stderr).toBe(0);
          expect(createdCli.stdout).toContain("Created space work (Work Space)");
          const workPackage = NodePath.join(home, "spaces", "work", "package.json");
          expect(NodeFS.readFileSync(workPackage, "utf8")).toBe(
            '{"type":"module","private":true}\n',
          );
          const ownPackage = '{"type":"module","private":true,"name":"work"}\n';
          NodeFS.writeFileSync(workPackage, ownPackage);

          // Start a second concurrent kernel for "work" while "default" stays running.
          const startedWork = await un(home, ["serve", "--detach", "--space", "work"], env);
          expect(startedWork.code, startedWork.stderr).toBe(0);
          const workInfo = JSON.parse(startedWork.stdout) as {
            readonly pid: number;
            readonly space: string;
            readonly socket: string;
            readonly log: string;
          };
          expect(workInfo.space).toBe("work");
          expect(workInfo.pid).not.toBe(defaultInfo.pid);
          expect(workInfo.socket).not.toBe(defaultInfo.socket);
          expect(workInfo.log).toContain("space-work.log");
          expect(NodeFS.readFileSync(workPackage, "utf8")).toBe(ownPackage);

          // Status reports each space independently.
          const workStatus = await un(home, ["status", "--json", "--space", "work"], env);
          expect(workStatus.code, workStatus.stderr).toBe(0);
          expect(JSON.parse(workStatus.stdout)).toMatchObject({
            running: true,
            space: "work",
            pid: workInfo.pid,
          });

          // Both kernels report both spaces as running, with distinct current flags.
          const defaultList = await onSocket(
            defaultInfo.socket,
            invoke<{ current: string; spaces: ReadonlyArray<SpaceEntry> }>("spaces.list", {}),
          );
          const workList = await onSocket(
            workInfo.socket,
            invoke<{ current: string; spaces: ReadonlyArray<SpaceEntry> }>("spaces.list", {}),
          );
          expect(defaultList.current).toBe("default");
          expect(workList.current).toBe("work");
          expect(defaultList.spaces.map((s) => [s.id, s.current, s.running])).toEqual([
            ["default", true, true],
            ["work", false, true],
          ]);
          expect(workList.spaces.map((s) => [s.id, s.current, s.running])).toEqual([
            ["default", false, true],
            ["work", true, true],
          ]);

          // Space-layer settings, extensions, and bots are completely isolated between spaces.
          await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              yield* invoke("settings.set", {
                id: "automations.maxRunning",
                value: 9,
                layer: "space",
              });
              yield* invoke("bots.create", {
                name: "Work Bot",
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                accessMode: "auto-accept-edits",
              });
              yield* invoke("extensions.create", { id: "work-only" });
            }),
          );

          const workIsolated = await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const setting = yield* invoke<{ value: number }>("settings.get", {
                id: "automations.maxRunning",
              });
              const bots = yield* invoke<{ bots: ReadonlyArray<{ name: string }> }>(
                "bots.list",
                {},
              );
              return { maxRunning: setting.value, bots: bots.bots.map((b) => b.name) };
            }),
          );
          const defaultIsolated = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const setting = yield* invoke<{ value: number }>("settings.get", {
                id: "automations.maxRunning",
              });
              const bots = yield* invoke<{ bots: ReadonlyArray<{ name: string }> }>(
                "bots.list",
                {},
              );
              const exts = yield* invoke<ReadonlyArray<{ id: string }>>("extensions.list", {});
              return {
                maxRunning: setting.value,
                bots: bots.bots.map((b) => b.name),
                hasWorkOnly: exts.some((e) => e.id === "work-only"),
              };
            }),
          );

          expect(workIsolated).toEqual({ maxRunning: 9, bots: ["Work Bot"] });
          expect(defaultIsolated).toEqual({ maxRunning: 4, bots: [], hasWorkOnly: false });

          // F1: a thread shell carrying default's credential is refused from targeting work or --machine.
          const crossSpaceShell = await un(home, ["run", "spaces.current", "--space", "work"], {
            ...env,
            UNBLOCK_THREAD_CREDENTIAL: "fake-thread-token",
            UNBLOCK_THREAD_SOCKET: defaultInfo.socket,
          });
          expect(crossSpaceShell.code).toBe(1);
          expect(crossSpaceShell.stderr).toContain("another space or home");

          const crossSpaceMachine = await un(
            home,
            ["run", "spaces.current", "--space", "work", "--machine", "remote-box"],
            {
              ...env,
              UNBLOCK_THREAD_CREDENTIAL: "fake-thread-token",
              UNBLOCK_THREAD_SOCKET: defaultInfo.socket,
            },
          );
          expect(crossSpaceMachine.code).toBe(1);
          expect(crossSpaceMachine.stderr).toContain("reaches other machines only through links");

          // F3: non-default spaces isolate devices.json and links.json inside spaces/<id>/access/.
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work", "data.db"))).toBe(true);
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "default", "data.db"))).toBe(true);

          // Refuses removing "work" while its kernel is running (from either space), and refuses "default".
          const removeWhileRunning = await onSocket(
            defaultInfo.socket,
            why(invoke("spaces.remove", { id: "work" })),
          );
          expect(removeWhileRunning).toContain("running kernel");

          const removeCurrent = await onSocket(
            workInfo.socket,
            why(invoke("spaces.remove", { id: "work" })),
          );
          expect(removeCurrent).toContain("is serving it");

          const removeDefault = await onSocket(
            defaultInfo.socket,
            why(invoke("spaces.remove", { id: "default" })),
          );
          expect(removeDefault).toContain("cannot be removed");

          const named = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const unnamed = yield* why(invoke("spaces.create", {}));
              const { space } = yield* invoke<{ space: SpaceEntry }>("spaces.create", {
                name: "Work",
              });
              const removed = yield* invoke("spaces.remove", { id: space.id });
              return { unnamed, space, removed };
            }),
          );
          expect(named.unnamed).toContain("name");
          expect(named.space).toMatchObject({ id: "work-2", name: "Work", description: "" });
          expect(named.removed).toEqual({ removed: true });

          const choices = Array.from({ length: 16 }, (_, i) => ({
            host: `host${i}.test`,
            login: `account${i}`,
            layer: "user",
          }));
          await Promise.all(
            [defaultInfo.socket, workInfo.socket].map((socket, index) =>
              onSocket(
                socket,
                Effect.forEach(
                  choices.filter((_, i) => i % 2 === index),
                  (choice) => invoke("source-control.chooseAccount", choice),
                  { concurrency: "unbounded" },
                ),
              ),
            ),
          );
          const saved = await onSocket(
            defaultInfo.socket,
            invoke<{ value: unknown }>("settings.get", { id: "source-control.accounts" }),
          );
          expect(saved.value).toMatchObject(
            Object.fromEntries(choices.map(({ host, login }) => [host, login])),
          );

          // Concurrent user-layer settings writes across both running kernels do not clobber each other.
          await Promise.all([
            onSocket(
              defaultInfo.socket,
              invoke("settings.set", {
                id: "automations.maxRunning",
                value: 7,
                layer: "user",
              }),
            ),
            onSocket(
              workInfo.socket,
              invoke("settings.set", {
                id: "threads.autoSettleAfterDays",
                value: 14,
                layer: "user",
              }),
            ),
          ]);
          const [defaultMaxRunning, defaultAutoSettle, workMaxRunning, workAutoSettle] =
            await Promise.all([
              onSocket(
                defaultInfo.socket,
                invoke<{ value: unknown }>("settings.get", {
                  id: "automations.maxRunning",
                }),
              ),
              onSocket(
                defaultInfo.socket,
                invoke<{ value: unknown }>("settings.get", {
                  id: "threads.autoSettleAfterDays",
                }),
              ),
              onSocket(
                workInfo.socket,
                invoke<{ value: unknown }>("settings.get", {
                  id: "automations.maxRunning",
                }),
              ),
              onSocket(
                workInfo.socket,
                invoke<{ value: unknown }>("settings.get", {
                  id: "threads.autoSettleAfterDays",
                }),
              ),
            ]);
          expect(defaultMaxRunning.value).toBe(7);
          expect(defaultAutoSettle.value).toBe(14);
          // Work still overrides automations.maxRunning at the space layer (9), while inheriting user autoSettleAfterDays (14).
          expect(workMaxRunning.value).toBe(9);
          expect(workAutoSettle.value).toBe(14);
          expect(
            JSON.parse(NodeFS.readFileSync(NodePath.join(home, "settings.json"), "utf8")),
          ).toMatchObject({
            "automations.maxRunning": 7,
            "threads.autoSettleAfterDays": 14,
          });

          await onSocket(
            workInfo.socket,
            invoke("source-control.chooseAccount", {
              host: "other.test",
              login: "override",
              layer: "space",
            }),
          );

          const propagatedSettings = await onSocket(
            workInfo.socket,
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const items = yield* Queue.unbounded<unknown>();
              yield* client["stream.subscribe"]({ id: "settings.changes", input: {} }).pipe(
                Stream.runForEach((item) => Queue.offer(items, item)),
                Effect.forkScoped,
              );
              const initial = (yield* Queue.take(items)) as { item?: { _tag?: string } };
              expect(initial.item?._tag).toBe("Snapshot");
              yield* Effect.promise(() =>
                onSocket(
                  defaultInfo.socket,
                  invoke("source-control.chooseAccount", {
                    host: "github.com",
                    login: "shared",
                    layer: "user",
                  }),
                ),
              );
              yield* Effect.promise(() =>
                onSocket(
                  defaultInfo.socket,
                  invoke("settings.set", {
                    id: "threads.autoSettleAfterDays",
                    value: 21,
                    layer: "user",
                  }),
                ),
              );
              const changes = new Map<string, unknown>();
              while (
                !changes.has("source-control.accounts") ||
                !changes.has("threads.autoSettleAfterDays")
              ) {
                const next = (yield* Queue.take(items)) as {
                  item?: { _tag?: string; setting?: { id?: string; value?: unknown } };
                };
                if (next.item?._tag === "Changed" && next.item.setting?.id) {
                  changes.set(next.item.setting.id, next.item.setting.value);
                }
              }
              return changes;
            }).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Effect.die(
                    new Error(
                      "Work did not receive both the inherited setting and the masked account change.",
                    ),
                  ),
              }),
            ),
          );
          expect(propagatedSettings.get("threads.autoSettleAfterDays")).toBe(21);
          expect(propagatedSettings.get("source-control.accounts")).toEqual({
            "other.test": "override",
          });

          // P2-5: stopping "work" updates running status on default's spaces.all stream without editing spaces.json.
          const spaceStopObserved = await onSocket(
            defaultInfo.socket,
            Effect.gen(function* () {
              const client = yield* KernelClient.KernelClient;
              const items = yield* Queue.unbounded<unknown>();
              yield* client["stream.subscribe"]({ id: "spaces.all", input: {} }).pipe(
                Stream.runForEach((item) => Queue.offer(items, item)),
                Effect.forkScoped,
              );
              const initial = (yield* Queue.take(items)) as {
                item?: { _tag?: string; documents?: ReadonlyArray<SpaceEntry> };
              };
              expect(initial.item?.documents?.find((s) => s.id === "work")?.running).toBe(true);
              const stoppedWork = yield* Effect.promise(() =>
                un(home, ["stop", "--space", "work"], env),
              );
              expect(stoppedWork.code, stoppedWork.stderr).toBe(0);
              expect(stoppedWork.stdout).toContain("space work");
              for (;;) {
                const next = (yield* Queue.take(items)) as {
                  item?: { _tag?: string; documents?: ReadonlyArray<SpaceEntry> };
                };
                const workEntry = next.item?.documents?.find((s) => s.id === "work");
                if (workEntry?.running === false) return workEntry;
              }
            }).pipe(
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () =>
                  Effect.die(new Error("The default space did not observe work stopping.")),
              }),
            ),
          );
          expect(spaceStopObserved.running).toBe(false);

          // F3: non-default space has isolated identity key distinct from default space.
          const defaultKeyPath = NodePath.join(home, "identity", "kernel.key");
          const workKeyPath = NodePath.join(home, "spaces", "work", "identity", "kernel.key");
          expect(NodeFS.existsSync(defaultKeyPath)).toBe(true);
          expect(NodeFS.existsSync(workKeyPath)).toBe(true);
          expect(NodeFS.readFileSync(workKeyPath, "utf8")).not.toBe(
            NodeFS.readFileSync(defaultKeyPath, "utf8"),
          );

          // F1: thread shell from "work" refuses to fall back to person on "default" even under a different XDG_RUNTIME_DIR.
          const otherRuntime = NodePath.join(runtime, "other-rt");
          NodeFS.mkdirSync(otherRuntime, { recursive: true });
          const crossSpaceAttempt = await un(home, ["run", "spaces.list"], {
            ...env,
            [THREAD_CREDENTIAL_ENV]: "fake-work-thread-token",
            [THREAD_SOCKET_ENV]: NodePath.join(
              otherRuntime,
              NodePath.basename(socketPaths(home, "work").socket),
            ),
            [THREAD_HOME_ENV]: home,
          });
          expect(crossSpaceAttempt.code).toBe(1);
          expect(crossSpaceAttempt.stderr).toContain("another space");

          // F2/F7: OS-backed SQLite lock prevents concurrent remove and serve while held.
          const heldLock = await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                yield* acquireSpaceLock(home, "work");
                const [blockedRemove, blockedServe] = yield* Effect.all(
                  [
                    Effect.promise(() =>
                      onSocket(defaultInfo.socket, why(invoke("spaces.remove", { id: "work" }))),
                    ),
                    Effect.promise(() => un(home, ["serve", "--detach", "--space", "work"], env)),
                  ],
                  { concurrency: "unbounded" },
                );
                return { blockedRemove, blockedServe };
              }),
            ),
          );
          expect(heldLock.blockedRemove).toContain("holds the lock");
          expect(heldLock.blockedServe.code).toBe(1);
          expect(heldLock.blockedServe.stderr).toContain("busy");

          const removedCli = await un(home, ["space", "remove", "work"], env);
          expect(removedCli.code, removedCli.stderr).toBe(0);
          expect(NodeFS.existsSync(NodePath.join(home, "spaces", "work"))).toBe(false);

          const afterRemove = await onSocket(
            defaultInfo.socket,
            invoke<{ spaces: ReadonlyArray<SpaceEntry> }>("spaces.list", {}),
          );
          expect(afterRemove.spaces.map((s) => s.id)).toEqual(["default"]);
        } finally {
          await un(home, ["stop", "--space", "work"], env).catch(() => undefined);
          await un(home, ["stop"], env).catch(() => undefined);
        }
      });
    },
  );
});
