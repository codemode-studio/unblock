import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { Duplex } from "node:stream";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import { PROTOCOL_VERSION } from "@unblock/contracts/kernel";
import { KernelRpcs } from "@unblock/contracts/rpc";
import { invokeFailureMessage } from "@unblock/contracts/wire";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { RpcClientError } from "effect/rpc/RpcClientError";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { SPEAKS_PROTOCOL } from "../src/fast-run.ts";
import { socketPaths } from "../src/paths.ts";
import "./fake-claude.ts";
import "./fake-codex.ts";
import "./fake-tailscale.ts";
import { steadyPort } from "./steady-port.ts";

const silentKernel = () =>
  NodeSocket.fromDuplex(
    Effect.succeed(
      new Duplex({
        read() {},
        write(_chunk, _encoding, done) {
          done();
        },
      }),
    ),
    { disableReconnects: true },
  );

const helloAfterAMinuteOfSilence = (
  client: Layer.Layer<KernelClient.KernelClient, never, Socket.Socket>,
) =>
  Effect.gen(function* () {
    const socket = yield* silentKernel();
    const built = yield* Layer.build(
      Layer.fresh(client).pipe(Layer.provide(Layer.succeed(Socket.Socket, socket))),
    );
    const kernel = Context.get(built, KernelClient.KernelClient);
    const hello = yield* Effect.forkScoped(kernel["kernel.hello"]({ protocol: PROTOCOL_VERSION }));
    yield* TestClock.adjust("1 minute");
    const exit = hello.pollUnsafe();
    if (exit === undefined) return "waiting";
    if (Exit.isSuccess(exit)) return "answered";
    const failure = Cause.squash(exit.cause);
    return failure instanceof RpcClientError && failure.reason.cause instanceof Error
      ? failure.reason.cause.message
      : String(failure);
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

describe("the kernel client", () => {
  it("gives un run's fast path the message of every failure command.invoke answers with, for the protocol it speaks", () => {
    const samples: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
      CommandNotFound: { id: "notes.add" },
      CommandInputInvalid: { id: "notes.add", issue: "text is missing" },
      CommandNotAllowed: { id: "notes.add", level: "approval-required", needs: "auto" },
      CommandNotExposed: { id: "notes.add", only: "link" },
      CommandFailed: { id: "notes.add", reason: "the disk is full" },
      CommandFenced: { id: "notes.add", link: "fsearch" },
      LinkGone: { link: "fsearch" },
      ConnectionBusy: { limit: "starting", count: 256 },
      CredentialInvalid: {},
      KernelStopping: {},
    };
    const tagsOf = (schema: unknown): ReadonlyArray<string> => {
      if (Predicate.hasProperty(schema, "members") && Array.isArray(schema.members)) {
        return schema.members.flatMap(tagsOf);
      }
      if (
        Predicate.hasProperty(schema, "fields") &&
        Predicate.hasProperty(schema.fields, "_tag") &&
        Predicate.hasProperty(schema.fields._tag, "schema") &&
        Predicate.hasProperty(schema.fields._tag.schema, "literal")
      ) {
        return [String(schema.fields._tag.schema.literal)];
      }
      throw new Error("A failure of command.invoke has no tag.");
    };
    const failures = KernelRpcs.requests.get("command.invoke")?.errorSchema;
    if (failures === undefined) throw new Error("The kernel has no command.invoke.");
    const decode = Schema.decodeUnknownSync(failures);
    const wire = tagsOf(failures).map((tag) => Object.assign({ _tag: tag }, samples[tag]));

    expect(wire.map((failure) => [failure._tag, invokeFailureMessage(failure)])).toEqual(
      wire.map((failure) => {
        const decoded: unknown = decode(failure);
        return [failure._tag, decoded instanceof Error ? decoded.message : undefined];
      }),
    );
    expect(SPEAKS_PROTOCOL).toBe(PROTOCOL_VERSION);
  });

  it("waits for a local kernel that stays silent, and gives up on a remote one", async () => {
    expect({
      local: await Effect.runPromise(helloAfterAMinuteOfSilence(KernelClient.layerLocalSocket)),
      remote: await Effect.runPromise(helloAfterAMinuteOfSilence(KernelClient.layerSocket)),
    }).toEqual({ local: "waiting", remote: "ping timeout" });
  });
});

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const HELD_START = NodePath.join(REPO, "apps/cli/test/fixtures/held-start");

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const homes: Array<string> = [];

const newHome = (name: string) => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, `starting-${name}-`));
  homes.push(home);
  return home;
};

const finished = (child: NodeChildProcess.ChildProcess) =>
  new Promise<Ran>((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });

const un = (home: string, args: ReadonlyArray<string>, input?: string) => {
  const child = NodeChildProcess.spawn(process.execPath, [MAIN, ...args], {
    env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", UNBLOCK_LOG_LEVEL: "" },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  if (input !== undefined) child.stdin!.end(input);
  return finished(child);
};

const waitLogLine = async (home: string, ...parts: ReadonlyArray<string>) => {
  const follow = NodeChildProcess.spawn(
    process.execPath,
    [MAIN, "logs", "--follow", "--lines", "10000"],
    {
      env: { ...process.env, UNBLOCK_HOME: home, UNBLOCK_MACHINE: "", UNBLOCK_LOG_LEVEL: "" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise((resolve) => follow.once("close", resolve));
  const lines = NodeReadline.createInterface({ input: follow.stdout! });
  try {
    await new Promise<void>((resolve, reject) => {
      lines.on("line", (line) => {
        if (parts.every((part) => line.includes(part))) resolve();
      });
      follow.once("close", () => reject(new Error("Log follower closed before line appeared.")));
    });
  } finally {
    follow.kill("SIGINT");
    await exited;
  }
};

/** Installs the extension whose activation holds the start until `release` runs, manifest last. */
const holdStart = (home: string) => {
  const root = NodePath.join(home, "spaces", "default", "extensions", "held-start");
  NodeFS.cpSync(NodePath.join(HELD_START, "src"), NodePath.join(root, "src"), { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(HELD_START, "extension.json"),
    NodePath.join(root, "extension.json"),
  );
  const release = () => NodeFS.writeFileSync(NodePath.join(home, "held-start.release"), "");
  const holding = new Promise<void>((resolve) => {
    const marker = NodePath.join(home, "held-start.holding");
    const watcher = NodeFS.watch(home, () => {
      if (!NodeFS.existsSync(marker)) return;
      watcher.close();
      resolve();
    });
  });
  return { holding, release };
};

const onKernel = <A, E>(
  home: string,
  effect: Effect.Effect<A, E, KernelClient.KernelClient | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        KernelClient.layerLocalSocket.pipe(
          Layer.provide(NodeSocket.layerNet({ path: socketPaths(home).socket })),
        ),
      ),
      Effect.scoped,
    ),
  );

const outcomeOf = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit)
    ? { ok: exit.value }
    : {
        failed:
          exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ??
          Cause.pretty(exit.cause),
      };

describe("a starting kernel", () => {
  afterEach(async () => {
    for (const home of homes.splice(0)) {
      NodeFS.writeFileSync(NodePath.join(home, "held-start.release"), "");
      const stopped = await un(home, ["stop"]);
      expect(stopped.code, stopped.stderr).toBe(0);
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("answers hello, extension.watch, un status and un ext list while an extension holds its start, holds commands and lists until it has started, then runs or refuses them", async () => {
    const home = newHome("held");
    const { holding, release } = holdStart(home);
    let detachEnded = false;
    const detached = un(home, ["serve", "--detach"]).then((ran) => {
      detachEnded = true;
      return ran;
    });
    await holding;

    const seen = await onKernel(
      home,
      Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        let released = false;
        let sentCount = 0;
        const allSent = yield* Deferred.make<void>();
        const whenDone = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) =>
          Effect.suspend(() => {
            sentCount += 1;
            if (sentCount === 4) Deferred.doneUnsafe(allSent, Effect.void);
            return Effect.map(Effect.exit(call), (exit) => ({
              ...outcomeOf(exit),
              afterRelease: released,
            }));
          });
        const waiting = yield* Effect.forkScoped(
          Effect.all(
            {
              loaded: whenDone(kernel["command.invoke"]({ id: "themes.list", input: {} })),
              held: whenDone(
                kernel["command.invoke"]({ id: "held-start.echo", input: { text: "hi" } }),
              ),
              unknown: whenDone(kernel["command.invoke"]({ id: "nobody.knows", input: {} })),
              listed: whenDone(
                Effect.map(kernel["command.list"](), (all) =>
                  all.some((each) => each.id === "held-start.echo"),
                ),
              ),
            },
            { concurrency: "unbounded" },
          ),
        );
        yield* Deferred.await(allSent);
        yield* Effect.yieldNow;
        const hello = yield* KernelClient.hello();
        const snapshot = yield* kernel["extension.watch"]().pipe(Stream.runHead);
        const status = yield* Effect.promise(() => un(home, ["status", "--json"]));
        const listed = yield* Effect.promise(() => un(home, ["ext", "list"]));
        const detachReturnedWhileHeld = detachEnded;
        released = true;
        release();
        const after = yield* Fiber.join(waiting);
        const helloAfter = yield* KernelClient.hello();
        const extensions =
          Option.isSome(snapshot) && snapshot.value._tag === "Snapshot"
            ? snapshot.value.extensions
            : [];
        return {
          starting: hello.starting,
          status: { code: status.code, starting: JSON.parse(status.stdout).starting },
          extList: { code: listed.code, first: listed.stdout.split("\n")[0] },
          heldListed: extensions.some((each) => each.id === "held-start"),
          themesActive: extensions.find((each) => each.id === "themes")?.state,
          detachReturnedWhileHeld,
          ...after,
          loaded: { ...after.loaded, ok: after.loaded.ok !== undefined },
          startingAfter: helloAfter.starting,
        };
      }),
    );
    const detach = await detached;

    expect({ ...seen, detach: detach.code }).toEqual({
      starting: {
        extensions: (seen.starting?.loaded ?? 0) + 1,
        loaded: expect.any(Number),
      },
      status: { code: 0, starting: seen.starting },
      extList: {
        code: 0,
        first: `starting, ${seen.starting?.loaded} of ${seen.starting?.extensions} extensions loaded`,
      },
      heldListed: false,
      themesActive: "active",
      detachReturnedWhileHeld: false,
      loaded: { ok: true, afterRelease: true },
      held: { ok: { text: "hi" }, afterRelease: true },
      unknown: { failed: "CommandNotFound", afterRelease: true },
      listed: { ok: true, afterRelease: true },
      startingAfter: undefined,
      detach: 0,
    });
  });

  it("stops promptly on un stop while an extension holds its start, failing what waited with KernelStopping", async () => {
    const home = newHome("stopped");
    const { holding } = holdStart(home);
    const detached = un(home, ["serve", "--detach"]);
    await holding;

    let waitingSent!: () => void;
    const sent = new Promise<void>((resolve) => (waitingSent = resolve));
    const waited = onKernel(
      home,
      Effect.gen(function* () {
        const kernel = yield* KernelClient.KernelClient;
        const call = yield* Effect.forkScoped(
          Effect.exit(kernel["command.invoke"]({ id: "held-start.echo", input: { text: "hi" } })),
        );
        yield* KernelClient.hello();
        waitingSent();
        return outcomeOf(yield* Fiber.join(call));
      }),
    );
    await sent;
    const stopped = await un(home, ["stop"]);

    expect({
      stopped: { code: stopped.code, stderr: stopped.stderr },
      waited: await waited,
      detach: (await detached).code,
    }).toEqual({
      stopped: { code: 0, stderr: "" },
      waited: { failed: "KernelStopping" },
      detach: 1,
    });
  });

  it("serves a paired machine during the start, holding its command until the start ends", async () => {
    const a = newHome("a");
    const b = newHome("b");
    const port = await steadyPort(24_000);
    expect((await un(a, ["serve", "--detach"])).code).toBe(0);
    const listen = await un(a, [
      "run",
      "settings.set",
      "--input",
      JSON.stringify({ id: "machines.listen", value: { enabled: true, host: "127.0.0.1", port } }),
    ]);
    expect(listen.code, listen.stderr).toBe(0);
    const pairing = await un(a, ["pair", "--level", "full-access"]);
    const [code = "", , ready = ""] = pairing.stdout.trim().split("\n");
    const connected = await un(
      b,
      ["connect", ready.split(" ").at(-1) ?? "", "--as", "a"],
      `${code}\n`,
    );
    expect(connected.code, connected.stderr).toBe(0);
    expect((await un(a, ["stop"])).code).toBe(0);

    const { holding, release } = holdStart(a);
    NodeFS.rmSync(NodePath.join(a, "logs", "kernel.log"), { force: true });
    const detached = un(a, ["serve", "--detach", "--log-level", "debug"]);
    await holding;
    let callEnded = false;
    const call = un(b, [
      "run",
      "--machine",
      "a",
      "held-start.echo",
      "--input",
      '{"text":"far"}',
    ]).then((ran) => {
      callEnded = true;
      return ran;
    });
    await waitLogLine(a, 'message="Remote connection admitted"');
    const listed = await un(b, ["ext", "list", "--machine", "a"]);
    const callEndedWhileHeld = callEnded;
    release();
    const ran = await call;

    expect({
      listed: {
        code: listed.code,
        stderr: listed.stderr,
        starting: listed.stdout.startsWith("starting, "),
      },
      callEndedWhileHeld,
      code: ran.code,
      stderr: ran.stderr,
      echoed: ran.stdout.includes("far"),
      detach: (await detached).code,
    }).toEqual({
      listed: { code: 0, stderr: "", starting: true },
      callEndedWhileHeld: false,
      code: 0,
      stderr: "",
      echoed: true,
      detach: 0,
    });
  });
});
