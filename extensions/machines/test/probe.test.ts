import { once } from "node:events";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Probe from "../src/probe.ts";

const servers: Array<{ readonly close: () => void }> = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/**
 * A server on 127.0.0.1 that keeps each request's head and answers it with
 * `reply`, or never answers when it is undefined.
 */
const serving = async (reply?: string) => {
  const heads: Array<{ head: string; after: number; closed: Promise<void> }> = [];
  const waiting: Array<{ count: number; resolve: () => void }> = [];
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.on("error", () => undefined);
    let text = "";
    let entry: (typeof heads)[number] | undefined;
    socket.on("data", (chunk) => {
      if (entry !== undefined) {
        entry.after += chunk.length;
        return;
      }
      text += chunk.toString("latin1");
      const end = text.indexOf("\r\n\r\n");
      if (end === -1) return;
      entry = { head: text.slice(0, end), after: text.length - end - 4, closed };
      heads.push(entry);
      for (const wait of waiting.filter(({ count }) => heads.length >= count)) wait.resolve();
      if (reply !== undefined) socket.write(reply);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  servers.push({
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  });
  return {
    port,
    url: (path = "/ws") => `ws://127.0.0.1:${port}${path}`,
    heads,
    arrived: (count: number) =>
      heads.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiting.push({ count, resolve })),
  };
};

const switching = (protocol: string) =>
  `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`;

const refusedPort = async () => {
  const server = NodeNet.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as NodeNet.AddressInfo;
  server.close();
  await once(server, "close");
  return port;
};

const headerNames = (head: string) =>
  head
    .split("\r\n")
    .slice(1)
    .map((line) => line.slice(0, line.indexOf(":")).toLowerCase())
    .toSorted();

describe("the probe", () => {
  it("asks only for an unblock.1 upgrade, without Origin, credentials or an opening, and hangs up at the 101", async () => {
    const server = await serving(switching("unblock.1"));
    const answer = await Effect.runPromise(Probe.probe(server.url()));
    const [request] = server.heads;
    await request!.closed;

    expect({
      answer,
      line: request!.head.split("\r\n")[0],
      headers: headerNames(request!.head),
      protocol: request!.head.match(/^sec-websocket-protocol: (.*)$/im)?.[1],
      after: request!.after,
    }).toEqual({
      answer: "unblock",
      line: "GET /ws HTTP/1.1",
      headers: [
        "connection",
        "host",
        "sec-websocket-key",
        "sec-websocket-protocol",
        "sec-websocket-version",
        "upgrade",
      ],
      protocol: "unblock.1",
      after: 0,
    });
  });

  it("calls a server that switches to another subprotocol or answers with a page another app, and a closed port none", async () => {
    const otherProtocol = await serving(switching("graphql-ws"));
    const page = await serving(
      `HTTP/1.1 404 Not Found\r\nContent-Length: 100000\r\n\r\n${"x".repeat(100_000)}`,
    );
    const closed = await refusedPort();

    const answers = await Effect.runPromise(
      Effect.all([
        Probe.probe(otherProtocol.url()),
        Probe.probe(page.url()),
        Probe.probe(`ws://127.0.0.1:${closed}/ws`),
        Probe.probe(`ssh://127.0.0.1:${closed}`),
      ]),
    );

    expect(answers).toEqual(["other", "other", "none", "not-probed"]);
  });

  it("asks only for /ws on the port it is given: another path, a query, a fragment or user info gets nothing sent", async () => {
    const server = await serving(switching("unblock.1"));
    const steered = [
      server.url("/latest/meta-data/iam"),
      server.url("/ws?x="),
      server.url("/ws?"),
      server.url("/ws#x"),
      `ws://user:secret@127.0.0.1:${server.port}/ws`,
      `ws://127.0.0.1:${server.port}/ws/../latest`,
    ];
    const answers = await Effect.runPromise(Effect.forEach(steered, Probe.probe));
    const plain = await Effect.runPromise(Probe.probe(server.url()));

    expect({
      answers,
      plain,
      asked: server.heads.map(({ head }) => head.split("\r\n")[0]),
    }).toEqual({
      answers: steered.map(() => "not-probed"),
      plain: "unblock",
      asked: ["GET /ws HTTP/1.1"],
    });
  });

  it("gives a server that never answers two seconds", async () => {
    const server = await serving();
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const probing = yield* Effect.forkChild(Probe.probe(server.url()));
        yield* Effect.promise(() => server.arrived(1));
        yield* TestClock.adjust("1999 millis");
        const early = probing.pollUnsafe();
        yield* TestClock.adjust("1 millis");
        return { early: early === undefined, answer: yield* Fiber.join(probing) };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(answer).toEqual({ early: true, answer: "no-answer" });
  });
});

describe("the prober", () => {
  it("keeps an answer for a minute unless asked to refresh, and stops at the first address that answers", async () => {
    const kernel = await serving(switching("unblock.1"));
    const second = await serving(switching("unblock.1"));
    const third = await serving(switching("unblock.1"));
    const silent = await serving();
    const closed = await refusedPort();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const prober = yield* Probe.make;
        const first = yield* prober.first([kernel.url()], false);
        yield* prober.first([kernel.url()], false);
        const cached = kernel.heads.length;
        yield* TestClock.adjust("60 seconds");
        yield* prober.first([kernel.url()], false);
        const expired = kernel.heads.length;
        yield* prober.first([kernel.url()], true);
        const refreshed = kernel.heads.length;

        const refusedFirst = yield* prober.first(
          [`ws://127.0.0.1:${closed}/ws`, second.url()],
          false,
        );
        const afterSilence = yield* Effect.forkChild(
          prober.first([silent.url(), third.url()], false),
        );
        yield* Effect.promise(() => silent.arrived(1));
        yield* TestClock.adjust("2 seconds");
        return {
          first,
          cached,
          expired,
          refreshed,
          refusedFirst,
          askedSecond: second.heads.length,
          afterSilence: yield* Fiber.join(afterSilence),
        };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      first: "unblock",
      cached: 1,
      expired: 2,
      refreshed: 3,
      refusedFirst: "none",
      askedSecond: 0,
      afterSilence: "unblock",
    });
  });

  it("runs at most eight probes at once", async () => {
    const silent = await Promise.all(Array.from({ length: 10 }, () => serving()));
    const urls = silent.map((server) => server.url());
    const asked = () => silent.reduce((sum, server) => sum + server.heads.length, 0);
    const askedAll = (count: number) =>
      Promise.all(silent.slice(0, count).map((server) => server.arrived(1)));

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const prober = yield* Probe.make;
        const scan = yield* Effect.forkChild(
          Effect.forEach(urls, (url) => prober.first([url], false), { concurrency: "unbounded" }),
        );
        yield* Effect.promise(() => askedAll(8));
        const atFirst = asked();
        yield* TestClock.adjust("2 seconds");
        yield* Effect.promise(() => askedAll(10));
        const stillRunning = scan.pollUnsafe() === undefined;
        yield* TestClock.adjust("2 seconds");
        return { atFirst, stillRunning, answers: yield* Fiber.join(scan) };
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(result).toEqual({
      atFirst: 8,
      stillRunning: true,
      answers: Array.from({ length: 10 }, () => "no-answer"),
    });
  });
});
