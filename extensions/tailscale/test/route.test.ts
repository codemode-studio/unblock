import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import type * as Route from "@unblock/extension-machines/route";

import * as Tailscale from "../src/route.ts";

const encoder = new TextEncoder();

const handle = (stdout: string, code: number) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const running = (state = "Running") =>
  JSON.stringify({
    BackendState: state,
    Self: { DNSName: "unblock.example.ts.net.", TailscaleIPs: ["100.101.1.1"], UserID: 7 },
    CurrentTailnet: { MagicDNSEnabled: true },
    Peer: { p: { ID: "p", HostName: "fsearch", TailscaleIPs: ["127.0.0.1"], Online: true } },
  });

/** A fake `tailscale` answering from `answers`, its calls readable from the returned queue. */
const tailscale = Effect.gen(function* () {
  const calls = yield* Queue.unbounded<string>();
  const answers = new Map<string, { stdout: string; code: number }>();
  const spawner = ChildProcessSpawner.make((command) => {
    const args = (command as unknown as { readonly args: ReadonlyArray<string> }).args.join(" ");
    Queue.offerUnsafe(calls, args);
    const answer = answers.get(args) ?? { stdout: "", code: 1 };
    return Effect.succeed(handle(answer.stdout, answer.code));
  });
  return { calls, answers, spawner };
});

const settingsOf = (enabled: boolean): Tailscale.Settings => ({
  expose: { enabled, port: 7300 },
  program: "tailscale",
});

const interfaceOf = (...addresses: ReadonlyArray<string>) =>
  addresses.map((address) => ({ address, internal: false }));

const routeWith = (enabled: boolean, interfaces: () => Tailscale.Interfaces = () => ({})) =>
  Effect.gen(function* () {
    const fake = yield* tailscale;
    const settings = yield* SubscriptionRef.make(settingsOf(enabled));
    const route = yield* Tailscale.make({
      settings: SubscriptionRef.get(settings),
      changes: SubscriptionRef.changes(settings),
      interfaces,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner));
    return { ...fake, settings, route };
  });

const drained = (calls: Queue.Queue<string>) => Queue.clear(calls);

describe("the tailscale route", () => {
  it.effect(
    "runs nothing while exposure is off, reads Tailscale every 30 seconds while on, says only what changed, and stops with its scope",
    () =>
      Effect.gen(function* () {
        const { calls, answers, settings, route } = yield* routeWith(false);
        answers.set("status --json", { stdout: running(), code: 0 });
        answers.set("debug prefs", { stdout: "{}", code: 0 });
        const seen = yield* Queue.unbounded<Route.Exposure>();
        const scope = yield* Scope.make();
        yield* route.exposure.pipe(
          Stream.runForEach((exposure) => Queue.offer(seen, exposure)),
          Effect.forkIn(scope),
        );

        const off = yield* Queue.take(seen);
        yield* TestClock.adjust("1 minute");
        const whileOff = yield* drained(calls);

        yield* SubscriptionRef.set(settings, settingsOf(true));
        const on = yield* Queue.take(seen);
        const firstRead = [yield* Queue.take(calls), yield* Queue.take(calls)];
        yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
        const reread = [yield* Queue.take(calls), yield* Queue.take(calls)];

        answers.set("status --json", { stdout: running("Stopped"), code: 0 });
        yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
        const stopped = yield* Queue.take(seen);

        yield* Scope.close(scope, Exit.void);
        yield* drained(calls);
        yield* TestClock.adjust("5 minutes");

        assert.deepStrictEqual(off, { status: { _tag: "Off" }, binds: [] });
        assert.deepStrictEqual(whileOff, []);
        assert.deepStrictEqual(on.binds, [{ host: "100.101.1.1", port: 7300 }]);
        assert.deepStrictEqual(firstRead, ["status --json", "debug prefs"]);
        assert.deepStrictEqual(reread, ["status --json", "debug prefs"]);
        assert.strictEqual(
          stopped.status._tag === "Unavailable" && stopped.status.reason,
          "stopped",
        );
        assert.deepStrictEqual(yield* drained(calls), []);
        assert.strictEqual(Queue.sizeUnsafe(seen), 0);
      }),
  );

  it.effect("keeps listening while Tailscale's command can't be read but its interface is up", () =>
    Effect.gen(function* () {
      const interfaces: Record<string, ReturnType<typeof interfaceOf>> = {
        tailscale0: interfaceOf("100.101.1.1", "fe80::1", "fd7a:115c:a1e0::1"),
      };
      const { answers, route } = yield* routeWith(true, () => {
        if (listing === "fails") throw new Error("uv_interface_addresses returned an error");
        return interfaces;
      });
      let listing = "works";
      const status = JSON.parse(running());
      status.Self.TailscaleIPs = ["100.101.1.1", "fd7a:115c:a1e0::1"];
      answers.set("status --json", { stdout: JSON.stringify(status), code: 0 });
      answers.set("debug prefs", { stdout: "{}", code: 0 });
      const seen = yield* Queue.unbounded<Route.Exposure>();
      yield* route.exposure.pipe(
        Stream.runForEach((exposure) => Queue.offer(seen, exposure)),
        Effect.forkScoped,
      );
      const read = yield* Queue.take(seen);

      answers.set("status --json", { stdout: "The Tailscale CLI failed to start", code: 0 });
      yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
      answers.set("status --json", { stdout: "{}", code: 0 });
      yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
      const whileUnread = yield* Queue.clear(seen);

      assert.strictEqual(read.status._tag, "Ready");
      assert.deepStrictEqual(whileUnread, []);

      const unread: Route.Exposure = {
        status: {
          _tag: "Unavailable",
          reason: "other",
          message: "Tailscale answered in a form Unblock can't read.",
        },
        binds: [],
      };
      listing = "fails";
      yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
      assert.deepStrictEqual(yield* Queue.clear(seen), [unread]);

      listing = "works";
      yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
      assert.deepStrictEqual(yield* Queue.clear(seen), [read]);

      delete interfaces["tailscale0"];
      yield* TestClock.adjust(Tailscale.FOLLOW_INTERVAL);
      assert.deepStrictEqual(yield* Queue.clear(seen), [unread]);
    }),
  );

  it.effect(
    "starts listening when Tailscale's command never could be read, only on Tailscale's own interface",
    () =>
      Effect.gen(function* () {
        const { route } = yield* routeWith(true, () => ({
          lo: [{ address: "127.0.0.1", internal: true }],
          ppp0: interfaceOf("100.70.0.9"),
          utun4: interfaceOf("100.101.1.1", "fd7a:115c:a1e0::1"),
        }));
        const [first] = yield* route.exposure.pipe(Stream.take(1), Stream.runCollect);

        assert.deepStrictEqual(first, {
          status: {
            _tag: "Ready",
            addresses: [{ route: "tailscale", url: "ws://100.101.1.1:7300/ws", order: 20 }],
          },
          binds: [
            { host: "100.101.1.1", port: 7300 },
            { host: "fd7a:115c:a1e0::1", port: 7300 },
          ],
        });
      }),
  );

  it.effect(
    "asks whois only about a tailnet address, keeps its answer five minutes, and gives nothing when whois fails",
    () =>
      Effect.gen(function* () {
        const { calls, answers, route } = yield* routeWith(false);
        const ask = (address: string) => route.hint?.(address) ?? Effect.succeed(undefined);
        answers.set("whois --json 100.101.1.9", {
          stdout: JSON.stringify({
            Node: { ComputedName: "vorea" },
            UserProfile: { ID: 3, LoginName: "friend@example.com" },
          }),
          code: 0,
        });

        const outside = yield* ask("127.0.0.1");
        const first = yield* ask("100.101.1.9");
        const cached = yield* ask("100.101.1.9");
        const callsWithin = yield* drained(calls);
        yield* TestClock.adjust("5 minutes");
        const later = yield* ask("100.101.1.9");
        const failing = yield* ask("100.101.1.10");

        answers.set("status --json", { stdout: running(), code: 0 });
        yield* route.discover;
        const peer = yield* ask("127.0.0.1");

        assert.deepStrictEqual(
          { outside, first, cached, callsWithin, later, failing, peer },
          {
            outside: undefined,
            first: "vorea, signed in as friend@example.com",
            cached: "vorea, signed in as friend@example.com",
            callsWithin: ["whois --json 100.101.1.9"],
            later: "vorea, signed in as friend@example.com",
            failing: undefined,
            peer: undefined,
          },
        );
        assert.deepStrictEqual(yield* drained(calls), [
          "whois --json 100.101.1.9",
          "whois --json 100.101.1.10",
          "status --json",
          "whois --json 127.0.0.1",
        ]);
      }),
  );

  it.effect(
    "shares one status read among searches that ask while it runs and for five seconds after, then reads again",
    () =>
      Effect.gen(function* () {
        const { calls, answers, route } = yield* routeWith(false);
        answers.set("status --json", { stdout: running(), code: 0 });
        const together = yield* Effect.all(
          Array.from({ length: 5 }, () => route.discover),
          { concurrency: "unbounded" },
        );
        const atOnce = yield* drained(calls);
        yield* TestClock.adjust("4 seconds");
        yield* route.discover;
        const within = yield* drained(calls);
        yield* TestClock.adjust("1 second");
        yield* route.discover;
        const after = yield* drained(calls);

        assert.deepStrictEqual(
          { found: together.map((found) => found.length), atOnce, within, after },
          {
            found: [1, 1, 1, 1, 1],
            atOnce: ["status --json"],
            within: [],
            after: ["status --json"],
          },
        );
      }),
  );

  it.effect("reads at most 4 MiB of what tailscale prints and calls more unreadable", () =>
    Effect.gen(function* () {
      const { answers, route } = yield* routeWith(false);
      const status = JSON.parse(running()) as Record<string, unknown>;
      answers.set("status --json", {
        stdout: JSON.stringify({ ...status, Padding: "x".repeat(5 * 1024 * 1024) }),
        code: 0,
      });
      const found = yield* Effect.flip(route.discover);
      assert.deepStrictEqual(
        { reason: found.reason, message: found.message },
        { reason: "other", message: "Tailscale answered in a form Unblock can't read." },
      );
    }),
  );
});
