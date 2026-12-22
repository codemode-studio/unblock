import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import { Duplex, PassThrough } from "node:stream";
import * as NodeURL from "node:url";

import type { Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import type { LinksFile } from "@unblock/contracts/link";
import { MachineId } from "@unblock/contracts/machine";
import * as Kernel from "@unblock/kernel";
import { Command, ExtensionContext, Registry as SdkRegistry } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { capLines } from "../src/channel/lines.ts";
import * as FileSecretStore from "../src/file-secret-store.ts";
import * as Identity from "../src/identity.ts";
import * as NodeRemoteDialer from "../src/node-remote-dialer.ts";
import * as NodeRemoteListener from "../src/node-remote-listener.ts";
import * as Remote from "../src/remote.ts";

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

/** Starts `kernel` until the scope closes: it listens on a free port and answers `echo.sized`. */
const start = (kernel: ReturnType<typeof kernelAt>) =>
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
    const { url } = yield* devices.listen({ enabled: true, host: "127.0.0.1", port: 0 });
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
