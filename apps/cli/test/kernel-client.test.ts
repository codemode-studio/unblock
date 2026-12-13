import { Duplex } from "node:stream";

import * as KernelClient from "@unblock/client";
import { PROTOCOL_VERSION } from "@unblock/contracts/kernel";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { RpcClientError } from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vite-plus/test";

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
  it("waits for a local kernel that stays silent, and gives up on a remote one", async () => {
    expect({
      local: await Effect.runPromise(helloAfterAMinuteOfSilence(KernelClient.layerLocalSocket)),
      remote: await Effect.runPromise(helloAfterAMinuteOfSilence(KernelClient.layerSocket)),
    }).toEqual({ local: "waiting", remote: "ping timeout" });
  });
});
