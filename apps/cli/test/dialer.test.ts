import * as NodeChildProcess from "node:child_process";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { Duplex, PassThrough } from "node:stream";
import * as NodeURL from "node:url";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import { LinksFile } from "@unblock/contracts/link";
import { LinkCode, MachineId } from "@unblock/contracts/machine";
import * as Kernel from "@unblock/kernel";
import { Command, ExtensionContext, Registry as SdkRegistry } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { capLines } from "../src/channel/lines.ts";
import * as FileSecretStore from "../src/file-secret-store.ts";
import * as Identity from "../src/identity.ts";
import * as NodeRemoteDialer from "../src/node-remote-dialer.ts";
import * as NodeRemoteListener from "../src/node-remote-listener.ts";
import * as Remote from "../src/remote.ts";
import { steadyPort } from "./steady-port.ts";

const SCRATCH = NodeURL.fileURLToPath(new URL("../../../.scratch/tmp/", import.meta.url));
const { ANSWER_LIMIT } = Kernel.RemoteDialer;
const owner: Caller = { who: "person", level: "full-access" };
const echo = Schema.decodeSync(ExtensionId)("echo");

let home: string;
const keyAt = (name: string) =>
  Effect.runSync(Identity.load(NodePath.join(home, "identity", name)));

beforeEach(() => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  home = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "dialer-"));
});

afterEach(() => {
  NodeFS.rmSync(home, { recursive: true, force: true });
});

const sized = Command.make("echo.sized", {
  title: "Sized",
  input: Schema.Struct({ bytes: Schema.Number }),
  output: Schema.String,
  access: "read",
  expose: ["agent"],
});

/** A kernel with `echo.sized` that listens on 127.0.0.1, with its key in `<home>/identity/<name>`. */
const kernelAt = (name: string, { started = true } = {}) => {
  const key = keyAt(name);
  return {
    key,
    id: Schema.decodeSync(MachineId)(key.id),
    layer: Kernel.Remote.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(Kernel.Commands.layer, Kernel.Streams.layer)),
      Layer.provideMerge(
        Layer.succeed(
          Kernel.Credentials.Credentials,
          Kernel.Credentials.make("http://127.0.0.1:0/mcp", ""),
        ),
      ),
      Layer.provideMerge(Kernel.Devices.layer),
      Layer.provideMerge(Kernel.Registry.layer),
      Layer.provideMerge(
        Layer.succeed(Kernel.ExtensionHost.ExtensionHost, {
          list: Effect.succeed([]),
          watch: Stream.empty,
          unloading: Effect.succeed([]),
        }),
      ),
      Layer.provideMerge(
        Layer.effect(
          Kernel.Start.Start,
          Effect.tap(Kernel.Start.make, (start) => (started ? start.finish : Effect.void)),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(Kernel.MachineIdentity.MachineIdentity, {
          id: Schema.decodeSync(MachineId)(key.id),
        }),
      ),
      Layer.provide(
        Layer.succeed(Kernel.Devices.DevicesConfig, {
          file: NodePath.join(home, name, "devices.json"),
        }),
      ),
      Layer.provide(
        Layer.succeed(Kernel.KernelProcess.KernelProcess, {
          info: Effect.succeed({ version: "0.0.0", pid: 1, startedAt: 0 }),
          stop: Effect.void,
        }),
      ),
      Layer.provide(NodeRemoteListener.layer(key)),
      Layer.provide(FileSecretStore.layer),
    ),
  };
};

type Running = Effect.Success<ReturnType<typeof start>>;

/** Starts `kernel` until the scope closes: it listens on `port`, or a free one, and answers `echo.sized`. */
const start = (kernel: ReturnType<typeof kernelAt>, port = 0) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(kernel.layer);
    const devices = (yield* Kernel.Devices.Devices.pipe(
      Effect.provideContext(context),
    )).forExtension({
      id: Schema.decodeSync(ExtensionId)("machines"),
      manifest: { name: "machines", version: "1", capabilities: ["devices"] },
    });
    const kernelRegistry = yield* SdkRegistry.pipe(Effect.provideContext(context));
    let ran = 0;
    yield* Command.handle(sized, ({ bytes }) =>
      Effect.sync(() => {
        ran += 1;
        return "x".repeat(bytes);
      }),
    ).pipe(
      Effect.provideService(ExtensionContext, {
        id: echo,
        manifest: { name: "echo", version: "1" },
      }),
      Effect.provideService(SdkRegistry, Kernel.Registry.forExtension(kernelRegistry, echo)),
    );
    const { url } = yield* devices.listen({ enabled: true, host: "127.0.0.1", port });
    const linkCode = devices
      .pair({ level: "full-access", by: owner, kind: "link" })
      .pipe(Effect.map(({ code }) => code));
    const { stop } = yield* Kernel.Start.Start.pipe(Effect.provideContext(context));
    return { url, id: kernel.id, devices, linkCode, ran: () => ran, stop };
  });

const dialer = (name = "client.key") =>
  Kernel.RemoteDialer.RemoteDialer.pipe(Effect.provide(NodeRemoteDialer.layer(keyAt(name))));

/** Links this home's `client.key` to `kernel` with a link code, through the dialer. */
const linked = (kernel: Running) =>
  Effect.gen(function* () {
    const code = yield* kernel.linkCode;
    const dialed = yield* (yield* dialer()).dial({
      urls: [kernel.url],
      pin: { _tag: "Code", fingerprint: code.split("-")[1]! },
      open: { _tag: "Redeem", code, name: "fsearch" },
    });
    return dialed;
  });

/** A TCP server on 127.0.0.1 that counts the connections it gets and answers none. */
const counting = Effect.acquireRelease(
  Effect.promise(async () => {
    const server = NodeNet.createServer((socket) => {
      state.connections += 1;
      socket.destroy();
    });
    const state = { connections: 0, url: "", close: () => server.close() };
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    state.url = `ws://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/ws`;
    return state;
  }),
  ({ close }) => Effect.sync(close),
);

/** An address nothing listens on: a port taken, then let go. */
const closedPort = Effect.promise(async () => {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `ws://127.0.0.1:${port}/ws`;
});

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

/** This home's links, kept in `<home>/links.json` and dialed with `client.key`. */
const links = Kernel.Links.layer.pipe(
  Layer.provide(
    Layer.sync(Kernel.MachineIdentity.MachineIdentity, () => ({
      id: Schema.decodeSync(MachineId)(keyAt("client.key").id),
    })),
  ),
  Layer.provide(
    Layer.sync(Kernel.Links.LinksConfig, () => ({ file: NodePath.join(home, "links.json") })),
  ),
  Layer.provide(Layer.unwrap(Effect.sync(() => NodeRemoteDialer.layer(keyAt("client.key"))))),
  Layer.provide(FileSecretStore.layer),
);

/** Saves the link `fsearch` to `machine`, reached at `url`. */
const saveLink = (machine: MachineId, url: string) => {
  const now = Date.now();
  const saved: LinksFile = {
    version: 1,
    links: [
      {
        name: "fsearch",
        machine,
        label: "fsearch",
        level: "full-access",
        addresses: [{ url, route: "direct", order: 0 }],
        linkedAt: now,
        linkedBy: { who: "person" },
        lastReachedAt: now,
      },
    ],
  };
  return Effect.flatMap(Kernel.Settings.SecretStore, (store) =>
    store.write(NodePath.join(home, "links.json"), JSON.stringify(saved)),
  ).pipe(Effect.provide(FileSecretStore.layer));
};

/** Calls `echo.sized` on the link `fsearch`, expecting a refusal: a not-sent call's reason, else its tag. */
const callFsearch = Effect.gen(function* () {
  const service = (yield* Kernel.Links.Links).forExtension({
    id: Schema.decodeSync(ExtensionId)("machines"),
    manifest: { name: "machines", version: "1", capabilities: ["links"] },
  });
  const refused = yield* Effect.flip(
    service.call("fsearch", { command: "echo.sized", input: { bytes: 1 }, caller: owner }),
  );
  return refused._tag === "CallNotSent" ? refused.reason : refused._tag;
}).pipe(Effect.provide(links));

/** The URL of a port that says nothing to a connection: its owner is stopped with its queue full. */
const neverAccepts = Effect.acquireRelease(
  Effect.promise(async () => {
    const holder = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const server = require("node:net").createServer();
        server.listen({ port: 0, host: "127.0.0.1", backlog: 1 }, () => {
          process.stdout.write(String(server.address().port), () => process.kill(process.pid, "SIGSTOP"));
        });`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [port] = await once(holder.stdout, "data");
    const waiting = Array.from({ length: 4 }, () =>
      NodeNet.connect(Number(port), "127.0.0.1").on("error", () => undefined),
    );
    await Promise.all(waiting.slice(0, 2).map((socket) => once(socket, "connect")));
    return { holder, port: Number(port), waiting };
  }),
  ({ holder, waiting }) =>
    Effect.sync(() => {
      for (const socket of waiting) socket.destroy();
      holder.kill("SIGKILL");
    }),
).pipe(Effect.map(({ port }) => `ws://127.0.0.1:${port}/ws`));

describe("the dialer", () => {
  it("links with a code, runs a command as the caller it is given, and leaves, which ends the key's other connection", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        const dialed = yield* linked(kernel);
        const answer = yield* dialed.invoke("echo.sized", { bytes: 3 }, { level: "full-access" });
        const kindThere = (yield* kernel.devices.devices).map((each) => each.kind);
        const left = yield* (yield* dialer()).leave([kernel.url], kernel.id);
        const after = yield* Effect.flip(
          dialed.invoke("echo.sized", { bytes: 3 }, { level: "full-access" }),
        );
        const again = yield* (yield* dialer()).leave([kernel.url], kernel.id);
        return {
          machine: dialed.machine === kernel.id,
          accepted: [dialed.accepted.kind, dialed.accepted.level],
          answer,
          kindThere,
          left,
          after: after._tag,
          again,
          devicesThere: (yield* kernel.devices.devices).length,
        };
      }),
    );

    expect(result).toEqual({
      machine: true,
      accepted: ["link", "full-access"],
      answer: "xxx",
      kindThere: ["link"],
      left: "left",
      after: "DialLost",
      again: "unpaired",
      devicesThere: 0,
    });
  });

  it("drops an answer line past 4 MiB as too large, and passes one under it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        const dialed = yield* linked(kernel);
        const under = yield* dialed.invoke(
          "echo.sized",
          { bytes: ANSWER_LIMIT - 1024 },
          { level: "full-access" },
        );
        const over = yield* Effect.flip(
          dialed.invoke("echo.sized", { bytes: ANSWER_LIMIT }, { level: "full-access" }),
        );
        return { under: (under as string).length, over: over._tag };
      }),
    );

    expect(result).toEqual({ under: ANSWER_LIMIT - 1024, over: "DialAnswerTooLarge" });
  });

  it("cuts a line of 4 MiB and one byte, newline aside, and not one of 4 MiB", async () => {
    const cut = (bytes: number) =>
      new Promise<{ over: boolean; read: number }>((resolve) => {
        const source = new PassThrough();
        let over = false;
        let read = 0;
        const capped = capLines(source, ANSWER_LIMIT, () => (over = true));
        capped.on("data", (chunk: Buffer) => (read += chunk.length));
        capped.on("close", () => resolve({ over, read }));
        source.write(Buffer.alloc(bytes, 120));
        source.write("\n");
        source.end();
      });

    expect(await cut(ANSWER_LIMIT)).toEqual({ over: false, read: ANSWER_LIMIT + 1 });
    expect(await cut(ANSWER_LIMIT + 1)).toEqual({ over: true, read: 0 });
  });

  it("lets a write the channel cancels after its reader left end the connection, not the process", async () => {
    const closed = await new Promise<boolean>((resolve) => {
      const channel = new Duplex({
        read: () => undefined,
        write: (_chunk, _encoding, callback) =>
          callback(Object.assign(new Error("write ECANCELED"), { code: "ECANCELED" })),
      });
      const capped = capLines(channel, ANSWER_LIMIT, () => undefined);
      capped.on("close", () => resolve(capped.destroyed));
      capped.write("a request whose reader already left\n");
    });

    expect(closed).toBe(true);
  });

  it("sends a link's call nowhere when another machine that links this one answers at its address", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        const other = yield* start(kernelAt("other.key"));
        yield* linked(kernel);
        yield* linked(other);
        yield* saveLink(kernel.id, other.url);
        const refused = yield* callFsearch;
        return { refused, ran: [kernel.ran(), other.ran()] };
      }),
    );

    expect(result).toEqual({ refused: "wrong-machine", ran: [0, 0] });
  });

  it("reports a link's call that a kernel stopping before it started refused as not sent", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key", { started: false }));
        yield* linked(kernel);
        yield* saveLink(kernel.id, kernel.url);
        yield* kernel.stop;
        const refused = yield* callFsearch;
        return { refused, ran: kernel.ran() };
      }),
    );

    expect(result).toEqual({ refused: "stopping", ran: 0 });
  });

  it("moves past an address it can't reach or where another machine answers, and past none that refuses it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        const other = yield* start(kernelAt("other.key"));
        const probe = yield* counting;
        yield* linked(kernel);
        const dial = (urls: ReadonlyArray<string>) =>
          Effect.flatMap(dialer(), (each) =>
            each.dial({ urls, pin: { _tag: "Key", id: kernel.id }, open: { _tag: "Connect" } }),
          ).pipe(
            Effect.map((dialed) => (dialed.url === kernel.url ? "reached" : dialed.url)),
            Effect.catch((failure) =>
              Effect.succeed(`${failure.reason}${failure.refusal ? ` ${failure.refusal}` : ""}`),
            ),
          );
        const pastClosed = yield* dial([yield* closedPort, kernel.url]);
        const pastOther = yield* dial([other.url, kernel.url]);
        const nowhere = yield* dial([other.url, yield* closedPort]);
        const refused = yield* Effect.flatMap(dialer("stranger.key"), (each) =>
          each.dial({
            urls: [kernel.url, probe.url],
            pin: { _tag: "Key", id: kernel.id },
            open: { _tag: "Connect" },
          }),
        ).pipe(
          Effect.flip,
          Effect.map((failure) => `${failure.reason} ${failure.refusal}`),
        );
        return { pastClosed, pastOther, nowhere, refused, probed: probe.connections };
      }),
    );

    expect(result).toEqual({
      pastClosed: "reached",
      pastOther: "reached",
      nowhere: "cant-reach",
      refused: "refused unpaired",
      probed: 0,
    });
  });

  it("tries the next address once the first has said nothing for a quarter second, and drops the first when that one answers", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        yield* linked(kernel);
        const taken = yield* Deferred.make<void>();
        const dropped = yield* Deferred.make<void>();
        const silent = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeNet.createServer((socket) => {
              socket.on("error", () => undefined);
              socket.on("close", () => Deferred.doneUnsafe(dropped, Effect.void));
              socket.resume();
              Deferred.doneUnsafe(taken, Effect.void);
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            return server;
          }),
          (server) => Effect.sync(() => server.close()),
        );
        const { port } = silent.address() as NodeNet.AddressInfo;
        return yield* Effect.gen(function* () {
          const dialing = yield* Effect.forkScoped(
            Effect.flatMap(dialer(), (each) =>
              each.dial({
                urls: [`ws://127.0.0.1:${port}/ws`, kernel.url],
                pin: { _tag: "Key", id: kernel.id },
                open: { _tag: "Connect" },
              }),
            ),
          );
          yield* Deferred.await(taken);
          yield* TestClock.adjust(Remote.HEAD_START);
          const { url } = yield* Fiber.join(dialing);
          yield* Deferred.await(dropped);
          return url === kernel.url;
        }).pipe(Effect.provide(TestClock.layer()));
      }),
    );

    expect(result).toBe(true);
  });

  it.runIf(process.platform === "linux")(
    "gives up on a machine that is off once each of its addresses has had three seconds to take the connection, the last one too",
    async () => {
      const result = await run(
        Effect.gen(function* () {
          const silent = yield* Effect.forEach([1, 2], () => neverAccepts);
          return yield* Effect.gen(function* () {
            const dialing = yield* Effect.forkScoped(
              Effect.flatMap(dialer(), (each) =>
                each.dial({
                  urls: silent,
                  pin: { _tag: "Code", fingerprint: "none" },
                  open: { _tag: "Connect" },
                }),
              ).pipe(
                Effect.flip,
                Effect.flatMap(({ reason }) =>
                  Effect.map(Clock.currentTimeMillis, (after) => ({ reason, after })),
                ),
              ),
            );
            yield* TestClock.adjust(Remote.HEAD_START);
            yield* TestClock.adjust(Remote.REACH_EACH);
            yield* TestClock.adjust("10 seconds");
            return yield* Fiber.join(dialing);
          }).pipe(Effect.provide(TestClock.layer()));
        }),
      );

      expect(result).toEqual({ reason: "cant-reach", after: 3_250 });
    },
  );

  it("waits for an address that took the connection while the kernel behind it starts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const kernel = yield* start(kernelAt("kernel.key"));
        yield* linked(kernel);
        const taken = yield* Deferred.make<void>();
        const started = Promise.withResolvers<void>();
        const waking = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeNet.createServer(async (socket) => {
              socket.on("error", () => undefined);
              socket.pause();
              Deferred.doneUnsafe(taken, Effect.void);
              await started.promise;
              const through = NodeNet.connect(Number(new URL(kernel.url).port), "127.0.0.1");
              through.on("error", () => undefined);
              socket.pipe(through).pipe(socket);
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            return server;
          }),
          (server) => Effect.sync(() => server.close()),
        );
        const { port } = waking.address() as NodeNet.AddressInfo;
        return yield* Effect.gen(function* () {
          const dialing = yield* Effect.forkScoped(
            Effect.flatMap(dialer(), (each) =>
              each.dial({
                urls: [`ws://127.0.0.1:${port}/ws`],
                pin: { _tag: "Key", id: kernel.id },
                open: { _tag: "Connect" },
              }),
            ).pipe(Effect.match({ onSuccess: () => "reached", onFailure: ({ reason }) => reason })),
          );
          yield* Deferred.await(taken);
          yield* TestClock.adjust("6 seconds");
          started.resolve();
          return yield* Fiber.join(dialing);
        }).pipe(Effect.provide(TestClock.layer()));
      }),
    );

    expect(result).toBe("reached");
  });

  it("lets only the first address to prove its key write an opening, and waits for its answer however another ends", async () => {
    const result = await run(
      Effect.gen(function* () {
        const wrote: Array<string> = [];
        const proven = yield* Deferred.make<void>();
        const dialing = yield* Effect.forkScoped(
          Remote.firstOf(
            ["ws://first", "ws://second"],
            (url, { claim }) =>
              Effect.gen(function* () {
                if (url === "ws://first") yield* Deferred.await(proven);
                if (!claim()) {
                  yield* Effect.sleep("10 seconds");
                  return yield* new Remote.NoAnswer({ url });
                }
                wrote.push(url);
                yield* Deferred.succeed(proven, undefined);
                yield* Effect.sleep("1 minute");
                return url;
              }),
            () => false,
          ),
        );
        yield* TestClock.adjust(Remote.HEAD_START);
        yield* TestClock.adjust("1 minute");
        return { wrote, reached: (yield* Fiber.join(dialing))._tag };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({ wrote: ["ws://second"], reached: "Reached" });
  });
});

const DAY = 24 * 60 * 60_000;
const linksFile = () => NodePath.join(home, "links.json");
const decodeLinks = Schema.decodeUnknownSync(Schema.fromJsonString(LinksFile));
const savedLinks = () => decodeLinks(NodeFS.readFileSync(linksFile(), "utf8"));

/** The links service on this home until the scope closes, and each file it writes, in order. */
const linksHere = Effect.gen(function* () {
  const written = yield* Queue.unbounded<LinksFile>();
  const context = yield* Layer.build(
    Layer.fresh(Kernel.Links.layer).pipe(
      Layer.provide(
        Layer.sync(Kernel.MachineIdentity.MachineIdentity, () => ({
          id: Schema.decodeSync(MachineId)(keyAt("client.key").id),
        })),
      ),
      Layer.provide(Layer.succeed(Kernel.Links.LinksConfig, { file: linksFile() })),
      Layer.provide(NodeRemoteDialer.layer(keyAt("client.key"))),
      Layer.provide(
        Layer.effect(
          Kernel.Settings.SecretStore,
          Effect.map(Kernel.Settings.SecretStore, (store) => ({
            ...store,
            write: (path: string, value: string) =>
              Effect.tap(store.write(path, value), () => Queue.offer(written, decodeLinks(value))),
          })),
        ).pipe(Layer.provide(FileSecretStore.layer)),
      ),
    ),
  );
  const service = (yield* Kernel.Links.Links.pipe(Effect.provideContext(context))).forExtension({
    id: Schema.decodeSync(ExtensionId)("machines"),
    manifest: { name: "machines", version: "1", capabilities: ["links"] },
  });
  /** The next file written with no unlink pending. */
  const settled = Effect.gen(function* () {
    let file = yield* Queue.take(written);
    while ((file.unlinking ?? []).length > 0) file = yield* Queue.take(written);
    return file;
  });
  return { service, written, settled };
});

/** Links this home to `kernel` as `fsearch`. */
const linkTo = (service: Effect.Success<typeof linksHere>["service"], kernel: Running) =>
  Effect.flatMap(kernel.linkCode, (code) =>
    service.link({
      candidates: [{ url: kernel.url, route: "direct" }],
      code: Schema.decodeUnknownSync(LinkCode)(code),
      name: "fsearch",
      as: "bot-box",
      by: owner,
    }),
  );

const devicesOf = (kernel: Running) =>
  Effect.map(kernel.devices.devices, (all) => all.map(({ id }) => id));

/** A kernel on a port of its own that `stop` turns off and `back` turns on again with what it saved. */
const comesAndGoes = Effect.gen(function* () {
  const outer = yield* Effect.scope;
  const port = yield* Effect.promise(() => steadyPort(24_000));
  const kernel = kernelAt("kernel.key");
  const on = Effect.gen(function* () {
    const scope = yield* Scope.fork(outer);
    const running = yield* start({ ...kernel, layer: Layer.fresh(kernel.layer) }, port).pipe(
      Scope.provide(scope),
    );
    return { ...running, off: Scope.close(scope, Exit.void) };
  });
  return { first: yield* on, back: on };
});

describe("an unlink the other machine missed", () => {
  it("is sent once that machine is back, and then no more", async () => {
    const now = Date.now();
    const result = await run(
      Effect.gen(function* () {
        const { first, back } = yield* comesAndGoes;
        return yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          const { service, written, settled } = yield* linksHere;
          yield* linkTo(service, first);
          yield* first.off;
          const unlinked = yield* service.unlink("fsearch", owner);
          const pending = savedLinks().unlinking?.length;
          const again = yield* back;
          const before = (yield* devicesOf(again)).length;
          yield* Queue.clear(written);
          yield* TestClock.adjust(Kernel.Links.UNLINK_RETRY);
          const file = yield* settled;
          return { unlinked, pending, before, file, after: (yield* devicesOf(again)).length };
        }).pipe(Effect.provide(TestClock.layer()));
      }),
    );

    expect(result).toEqual({
      unlinked: { there: "unreachable", retryUntil: now + 30 * DAY },
      pending: 1,
      before: 1,
      file: { version: 1, links: [] },
      after: 0,
    });
  });

  it("outlives a restart of this kernel, which sends it when it starts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { first, back } = yield* comesAndGoes;
        yield* Effect.gen(function* () {
          const { service } = yield* linksHere;
          yield* linkTo(service, first);
          yield* first.off;
          yield* service.unlink("fsearch", owner);
        }).pipe(Effect.scoped);
        const again = yield* back;
        const before = (yield* devicesOf(again)).length;
        const { settled } = yield* linksHere;
        yield* settled;
        return { before, after: (yield* devicesOf(again)).length };
      }),
    );

    expect(result).toEqual({ before: 1, after: 0 });
  });

  it("never ends a link made again since, whether it was dropped by the new link or arrives late", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { first, back } = yield* comesAndGoes;
        const { missed, again } = yield* Effect.gen(function* () {
          const { service } = yield* linksHere;
          yield* linkTo(service, first);
          yield* first.off;
          yield* service.unlink("fsearch", owner);
          const { unlinking = [] } = savedLinks();
          const running = yield* back;
          yield* linkTo(service, running);
          return { missed: unlinking, again: running };
        }).pipe(Effect.scoped);
        const dropped = savedLinks().unlinking;
        const late = yield* (yield* dialer()).leave([again.url], again.id, missed[0]?.pairedAt);
        const relinked = savedLinks();
        NodeFS.writeFileSync(
          linksFile(),
          JSON.stringify({ ...relinked, unlinking: missed } satisfies LinksFile),
          { mode: 0o600 },
        );
        const { service, settled } = yield* linksHere;
        const file = yield* settled;
        const answer = yield* service.call("fsearch", {
          command: "echo.sized",
          input: { bytes: 2 },
          caller: owner,
        });
        return {
          missed: missed.length,
          dropped,
          late,
          kept: file.links.length,
          answer,
          devices: (yield* devicesOf(again)).length,
        };
      }),
    );

    expect(result).toEqual({
      missed: 1,
      dropped: undefined,
      late: "unpaired",
      kept: 1,
      answer: "xx",
      devices: 1,
    });
  });

  it("is given up thirty days after the unlink, without asking", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { first, back } = yield* comesAndGoes;
        yield* Effect.gen(function* () {
          const { service } = yield* linksHere;
          yield* linkTo(service, first);
          yield* first.off;
          yield* service.unlink("fsearch", owner);
        }).pipe(Effect.scoped);
        const again = yield* back;
        const probe = yield* counting;
        const { unlinking = [] } = savedLinks();
        const since = unlinking[0]?.unlinkedAt ?? 0;
        NodeFS.writeFileSync(
          linksFile(),
          JSON.stringify({
            version: 1,
            links: [],
            unlinking: unlinking.map((each) => ({
              ...each,
              addresses: [{ url: probe.url, route: "direct", order: 0 }, ...each.addresses],
            })),
          } satisfies LinksFile),
          { mode: 0o600 },
        );
        const file = yield* Effect.gen(function* () {
          yield* TestClock.setTime(since + 30 * DAY + 1);
          const { settled } = yield* linksHere;
          return yield* settled;
        }).pipe(Effect.provide(TestClock.layer()));
        return { file, asked: probe.connections, devices: (yield* devicesOf(again)).length };
      }),
    );

    expect(result).toEqual({ file: { version: 1, links: [] }, asked: 0, devices: 1 });
  });
});
