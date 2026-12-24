/**
 * A tear model of `Devices`: pairing and link codes, requests and their approval,
 * denial, withdrawal and expiry, narrowing, forgetting, and the connections
 * each device holds, on a virtual clock with up to two actions overlapping.
 * Every check reads what `Devices` reports: its access feed, its replies and
 * the `ended` signal of each connection it admitted. A device's kind changes
 * only when it redeems a code of the other kind that a local person made, and
 * a link is narrowed or forgotten only by a local person, which no action here is.
 *
 * Run it with `vp run tear`; it needs Bun on PATH.
 */
import { AccessLevel, type Caller } from "@unblock/contracts/caller";
import { ExtensionId } from "@unblock/contracts/extension";
import {
  type AccessEvent,
  DeviceId,
  type DeviceState,
  MachineId,
  Reply as Opening,
  type RequestId,
} from "@unblock/contracts/machine";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { assert, type Choice, expect, g, generated, host, test } from "@anomaly/tear/mbt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import {
  Commands,
  Credentials,
  Devices,
  ExtensionHost,
  KernelProcess,
  MachineIdentity,
  Registry,
  Remote,
  RemoteListener,
  Settings,
  Start,
  Streams,
} from "../src/index.ts";

const keyOf = (byte: number) =>
  Schema.decodeSync(DeviceId)(`ed25519:${Buffer.alloc(32, byte).toString("base64url")}`);
const MACHINE = Schema.decodeSync(MachineId)(keyOf(0));
const KEYS = [keyOf(1), keyOf(2), keyOf(3)];
const owner: Caller = { who: "person", level: "full-access" };
const agent: Caller = { who: "agent", level: "full-access" };
const MINTERS = [owner, agent];
const KINDS = ["client", "link"] as const;
type Kind = (typeof KINDS)[number];
const machines = Schema.decodeSync(ExtensionId)("machines");
const manifest = { name: "machines", version: "1.0.0", capabilities: ["devices" as const] };
const LEVELS = ["read-only", "auto", "full-access"] as const;
type Level = Caller["level"];
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Act =
  | {
      readonly op: "pair";
      readonly level: number;
      readonly bound: number;
      readonly kind: number;
      readonly by: number;
    }
  | { readonly op: "redeem"; readonly device: number; readonly code: number }
  | { readonly op: "request"; readonly device: number }
  | { readonly op: "approve"; readonly request: number; readonly level: number }
  | { readonly op: "deny"; readonly request: number }
  | { readonly op: "withdraw"; readonly request: number }
  | { readonly op: "connect"; readonly device: number }
  | { readonly op: "disconnect"; readonly device: number }
  | { readonly op: "narrow"; readonly device: number; readonly level: number }
  | { readonly op: "forget"; readonly device: number }
  | { readonly op: "advance"; readonly ms: number };

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("code"),
    index: Schema.Number,
    level: AccessLevel,
    bound: Schema.Number,
    expiresAt: Schema.Number,
    kind: Schema.Literals(KINDS),
    by: Schema.Number,
  }),
  Schema.Struct({ op: Schema.Literal("admitted"), level: AccessLevel, at: Schema.Number }),
  Schema.Struct({ op: Schema.Literal("waiting"), request: Schema.Number }),
  Schema.Struct({ op: Schema.Literal("approved"), level: AccessLevel }),
  Schema.Struct({ op: Schema.Literal("narrowed"), kind: Schema.Literals(KINDS) }),
  Schema.Struct({ op: Schema.Literal("refused"), reason: Schema.String }),
  Schema.Struct({ op: Schema.Literal("failed"), error: Schema.String }),
  Schema.Struct({ op: Schema.Literal("done") }),
]);
type Reply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownSync(Reply);
const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Opening));

const failed = (error: { readonly _tag: string }): Reply => ({ op: "failed", error: error._tag });

/** A connection `Devices` admitted, open until the test closes it or its grant changes. */
interface Connection {
  readonly device: number;
  readonly level: Level;
  readonly close: Effect.Effect<void>;
}

/** A socket that carries nothing and closes when `leave` completes, as a peer that goes away. */
const quietSocket = (leave: Deferred.Deferred<void>) =>
  Socket.make({
    reader: Effect.succeed({
      pull: Effect.andThen(
        Deferred.await(leave),
        Effect.fail(
          new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) }),
        ),
      ),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
  });

/** A request a device opened, and how its connection came out. */
interface Asked {
  readonly device: number;
  id: RequestId | undefined;
  fiber: Fiber.Fiber<void> | undefined;
  result: "waiting" | "admitted" | "refused" | "closed";
}

class DevicesApp {
  readonly sched = new EffectHostScheduler({ autoAdvance: false });
  readonly scope = Effect.runSync(Scope.make());
  readonly files = new Map<string, string>();
  context!: Context.Context<Devices.Devices>;
  accept: Devices.Accept = () => Effect.die("Nothing is listening.");
  codes: Array<string> = [];
  connections = new Set<Connection>();
  asked: Array<Asked> = [];
  devices = new Map<string, DeviceState>();
  ended = new Map<RequestId, Array<string>>();
  /** Links the feed showed removed before they expired: no action here forgets as a person. */
  linksForgotten: Array<number> = [];

  get service() {
    return Context.get(this.context, Devices.Devices);
  }

  get machine() {
    return this.service.forExtension({ id: machines, manifest });
  }

  async open() {
    const layer = Remote.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(Commands.layer, Streams.layer)),
      Layer.provideMerge(
        Layer.succeed(Credentials.Credentials, Credentials.make("http://127.0.0.1:0/mcp", "")),
      ),
      Layer.provideMerge(Devices.layer),
      Layer.provideMerge(Registry.layer),
      Layer.provideMerge(
        Layer.succeed(ExtensionHost.ExtensionHost, {
          list: Effect.succeed([]),
          watch: Stream.empty,
          unloading: Effect.succeed([]),
        }),
      ),
      Layer.provideMerge(
        Layer.effect(
          Start.Start,
          Effect.tap(Start.make, (start) => start.finish),
        ),
      ),
      Layer.provideMerge(Layer.succeed(MachineIdentity.MachineIdentity, { id: MACHINE })),
      Layer.provide(
        Layer.succeed(KernelProcess.KernelProcess, {
          info: Effect.succeed({ version: "0.0.0", pid: 1, startedAt: 0 }),
          stop: Effect.void,
        }),
      ),
      Layer.provide(
        Layer.succeed(RemoteListener.RemoteListener, {
          listen: (_, accept) =>
            Effect.sync(() => {
              this.accept = accept;
              return { url: "ws://127.0.0.1:7300/ws" };
            }),
        }),
      ),
      Layer.provide(Layer.succeed(Devices.DevicesConfig, { file: "devices.json" })),
      Layer.provide(
        Layer.succeed(Settings.SecretStore, {
          read: (path) => Effect.sync(() => this.files.get(path)),
          write: (path, value) =>
            Effect.andThen(
              Effect.yieldNow,
              Effect.sync(() => void this.files.set(path, value)),
            ),
          remove: (path) => Effect.sync(() => void this.files.delete(path)),
        }),
      ),
    );
    this.context = await this.sched.run(Layer.buildWithScope(layer, this.scope));
    await this.sched.run(
      this.machine.access.pipe(
        Stream.runForEach((event) => Effect.sync(() => this.fold(event))),
        Effect.forkIn(this.scope),
      ),
    );
    await this.sched.run(
      this.machine
        .listen({ enabled: true, host: "127.0.0.1", port: 7300 })
        .pipe(Scope.provide(this.scope), Effect.orDie),
    );
    return this;
  }

  fold(event: AccessEvent) {
    switch (event._tag) {
      case "Snapshot":
        this.devices = new Map(event.devices.map((device) => [device.id, device]));
        return;
      case "DeviceChanged":
        this.devices.set(event.device.id, event.device);
        return;
      case "DeviceRemoved": {
        const before = this.devices.get(event.id);
        if (before?.kind === "link" && before.status !== "expired") {
          this.linksForgotten.push(KEYS.indexOf(event.id));
        }
        this.devices.delete(event.id);
        return;
      }
      case "RequestAdded":
        return;
      case "RequestEnded":
        this.ended.set(event.id, [...(this.ended.get(event.id) ?? []), event.outcome]);
    }
  }

  peer(device: number): Devices.Peer {
    return { key: KEYS[device]!, binding: new Uint8Array(8), route: "direct", address: "a" };
  }

  /** Keeps an admitted connection open until the test closes it or `ended` says its grant changed. */
  hold(device: number, admitted: Devices.Admitted, scope: Scope.Closeable) {
    const connection: Connection = {
      device,
      level: admitted.device.level,
      close: Effect.suspend(() =>
        this.connections.delete(connection) ? Scope.close(scope, Exit.void) : Effect.void,
      ),
    };
    this.connections.add(connection);
    return Effect.forkIn(Effect.andThen(admitted.ended, connection.close), this.scope);
  }

  /** Connects `device` the way a transport does, through the kernel's `Remote.accept`. */
  connect(device: number): Effect.Effect<Reply> {
    return Effect.gen({ self: this }, function* () {
      const at = yield* Clock.currentTimeMillis;
      const leave = yield* Deferred.make<void>();
      const replied = yield* Deferred.make<Reply>();
      let connection: Connection | undefined;
      const reply = (line: string) =>
        Effect.suspend(() => {
          const sent = decodeLine(line);
          if (sent._tag === "Accepted") {
            connection = { device, level: sent.level, close: Deferred.succeed(leave, undefined) };
            this.connections.add(connection);
            return Deferred.succeed(replied, { op: "admitted", level: sent.level, at });
          }
          return Deferred.succeed(replied, {
            op: "refused",
            reason: sent._tag === "Refused" ? sent.reason : sent._tag,
          });
        });
      yield* this.accept({
        peer: KEYS[device]!,
        binding: new Uint8Array(8),
        session: new Uint8Array(32),
        ask: () => Effect.fail("closed" as const),
        route: "direct",
        address: "a",
        opening: JSON.stringify({ _tag: "Connect" }),
        reply: (line) => Effect.asVoid(reply(line)),
        closed: Deferred.await(leave),
        socket: Effect.succeed(quietSocket(leave)),
      }).pipe(
        Effect.scoped,
        Effect.ensuring(Effect.sync(() => connection && this.connections.delete(connection))),
        Effect.forkIn(this.scope),
      );
      return yield* Deferred.await(replied);
    });
  }

  admit(device: number, open: Devices.Entry): Effect.Effect<Reply> {
    return Effect.gen({ self: this }, function* () {
      const scope = yield* Scope.make();
      const at = yield* Clock.currentTimeMillis;
      const admitted = yield* this.service
        .admit(this.peer(device), open, () => Effect.void)
        .pipe(Scope.provide(scope), Effect.result);
      if (admitted._tag === "Failure") {
        yield* Scope.close(scope, Exit.void);
        return { op: "refused", reason: admitted.failure.reason };
      }
      yield* this.hold(device, admitted.success, scope);
      return { op: "admitted", level: admitted.success.device.level, at };
    });
  }

  request(device: number): Effect.Effect<Reply> {
    return Effect.gen({ self: this }, function* () {
      const asked: Asked = { device, id: undefined, fiber: undefined, result: "waiting" };
      const index = this.asked.push(asked) - 1;
      const listed = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      const fiber = yield* this.service
        .admit(this.peer(device), { _tag: "Request", name: "phone" }, (waiting) =>
          Effect.andThen(
            Effect.sync(() => (asked.id = waiting.request)),
            Deferred.succeed(listed, undefined),
          ),
        )
        .pipe(
          Scope.provide(scope),
          Effect.matchEffect({
            onFailure: () =>
              Effect.andThen(
                Effect.sync(() => (asked.result = "refused")),
                Scope.close(scope, Exit.void),
              ),
            onSuccess: (admitted) =>
              Effect.andThen(
                Effect.sync(() => (asked.result = "admitted")),
                this.hold(device, admitted, scope),
              ),
          }),
          Effect.onInterrupt(() =>
            Effect.andThen(
              Effect.sync(() => (asked.result = "closed")),
              Scope.close(scope, Exit.void),
            ),
          ),
          Effect.asVoid,
          Effect.forkIn(this.scope),
        );
      asked.fiber = fiber;
      return yield* Effect.raceFirst(
        Effect.as(Deferred.await(listed), { op: "waiting" as const, request: index }),
        Effect.as(Fiber.await(fiber), { op: "refused" as const, reason: "busy" }),
      );
    });
  }

  act(action: Act): Promise<Reply> {
    const done = { op: "done" } as const;
    switch (action.op) {
      case "pair": {
        const forDevice = action.bound < 0 ? undefined : KEYS[action.bound];
        return this.sched.run(
          this.machine
            .pair({
              level: LEVELS[action.level]!,
              by: MINTERS[action.by]!,
              forDevice,
              kind: KINDS[action.kind]!,
            })
            .pipe(
              Effect.map(({ code, level, expiresAt }): Reply => {
                const index = this.codes.push(code) - 1;
                return {
                  op: "code",
                  index,
                  level,
                  bound: action.bound,
                  expiresAt,
                  kind: KINDS[action.kind]!,
                  by: action.by,
                };
              }),
              Effect.catch((error) => Effect.succeed(failed(error))),
            ),
        );
      }
      case "redeem":
        return this.sched.run(
          this.admit(action.device, {
            _tag: "Redeem",
            code: this.codes[action.code]!,
            name: "laptop",
          }),
        );
      case "connect":
        return this.sched.run(this.connect(action.device));
      case "request":
        return this.sched.run(this.request(action.device));
      case "approve": {
        const id = this.asked[action.request]!.id!;
        return this.sched.run(
          this.machine.approve(id, { level: LEVELS[action.level]!, by: owner }).pipe(
            Effect.map((device): Reply => ({ op: "approved", level: device.level })),
            Effect.catch((error) => Effect.succeed(failed(error))),
          ),
        );
      }
      case "deny":
        return this.sched.run(
          this.machine.deny(this.asked[action.request]!.id!).pipe(
            Effect.as(done),
            Effect.catch((error) => Effect.succeed(failed(error))),
          ),
        );
      case "withdraw":
        return this.sched.run(Effect.as(Fiber.interrupt(this.asked[action.request]!.fiber!), done));
      case "disconnect": {
        const connection = [...this.connections].find((each) => each.device === action.device);
        return this.sched.run(Effect.as(connection?.close ?? Effect.void, done));
      }
      case "narrow":
        return this.sched.run(
          this.machine.narrow(KEYS[action.device]!, LEVELS[action.level]!).pipe(
            Effect.map((device): Reply => ({ op: "narrowed", kind: device.kind ?? "client" })),
            Effect.catch((error) => Effect.succeed(failed(error))),
          ),
        );
      case "forget":
        return this.sched.run(
          this.machine.forget(KEYS[action.device]!).pipe(
            Effect.as(done),
            Effect.catch((error) => Effect.succeed(failed(error))),
          ),
        );
      case "advance":
        return this.sched.run(
          Effect.as(
            Effect.sync(() => this.sched.runtime.advanceClockByMs(action.ms)),
            done,
          ),
        );
    }
  }

  observe() {
    const connections = [...this.connections];
    return {
      devices: [...this.devices.values()].map((device) => ({
        device: KEYS.indexOf(device.id),
        level: device.level,
        kind: device.kind ?? "client",
        status: device.status,
        connections: device.connections,
      })),
      linksForgotten: this.linksForgotten,
      open: KEYS.map((_, device) =>
        connections.filter((each) => each.device === device).map((each) => each.level),
      ),
      requests: this.asked.map((asked) => ({
        device: asked.device,
        result: asked.result,
        listed: asked.id !== undefined,
        ended: asked.id === undefined ? [] : (this.ended.get(asked.id) ?? []),
      })),
    };
  }
}

type Snapshot = ReturnType<DevicesApp["observe"]>;

interface State {
  /** Per code: the level it was made at, the device it is bound to, when it expires. */
  codes: Record<
    number,
    { level: Level; bound: number; expiresAt: number; used: boolean; kind: Kind; by: number }
  >;
  /** Devices a redeem or an approval ever paired. */
  pairedOnce: Array<number>;
  /** Requests an approve call said it paired. */
  approved: Array<number>;
  /** This step: who a redeem or an approval paired and at what level, and who connected. */
  pairedNow: Array<{ device: number; level: Level; kind: Kind; byPerson: boolean }>;
  connectedNow: Array<number>;
  /** Before this step: each device's level, and the devices that had expired. */
  levelsBefore: Array<Level | null>;
  kindsBefore: Array<Kind | null>;
  expiredBefore: Array<number>;
}

const devicesHost = host<DevicesApp, Act, Reply, Snapshot>({
  open: () => new DevicesApp().open(),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  scheduler: (app) => app.sched,
});

const device = g.int(0, 2);
const level = g.int(0, 2);

export default test<Act, State, { devices: typeof devicesHost }>({
  id: "devices",
  maxSteps: 16,
  concurrency: 2,
  hosts: { devices: devicesHost },
  state: () => ({
    codes: {},
    pairedOnce: [],
    approved: [],
    pairedNow: [],
    levelsBefore: [null, null, null],
    kindsBefore: [null, null, null],
    expiredBefore: [],
    connectedNow: [],
  }),
  choices(w): Array<Choice<Act>> {
    const codes = Object.keys(w.state.codes).map(Number);
    const requests = w.snapshots.devices.requests;
    const waiting = requests.flatMap((each, index) => (each.result === "waiting" ? [index] : []));
    const out: Array<Choice<Act>> = [
      generated(
        "pair",
        g.object({
          op: "pair" as const,
          level,
          bound: g.int(-1, 2),
          kind: g.int(0, 1),
          by: g.int(0, 1),
        }),
      ),
      generated("connect", g.object({ op: "connect" as const, device })),
      generated("request", g.object({ op: "request" as const, device })),
      generated("disconnect", g.object({ op: "disconnect" as const, device })),
      generated("narrow", g.object({ op: "narrow" as const, device, level })),
      generated("forget", g.object({ op: "forget" as const, device })),
      generated(
        "advance",
        g.object({
          op: "advance" as const,
          ms: g.element([MINUTE, 5 * MINUTE, 60 * MINUTE, 31 * DAY]),
        }),
      ),
    ];
    if (codes.length > 0) {
      out.push(
        generated("redeem", g.object({ op: "redeem" as const, device, code: g.element(codes) }), 3),
      );
    }
    const unused = codes.filter((code) => !w.state.codes[code]!.used);
    const fitting = unused.flatMap((code) => {
      const { bound } = w.state.codes[code]!;
      return (bound < 0 ? [0, 1, 2] : [bound]).map((each) => ({
        op: "redeem" as const,
        device: each,
        code,
      }));
    });
    if (fitting.length > 0) out.push(generated("redeem-fitting", g.element(fitting), 3));
    const crossing = fitting.filter((each) => {
      const paired = w.snapshots.devices.devices.find((one) => one.device === each.device);
      return paired !== undefined && paired.kind !== w.state.codes[each.code]!.kind;
    });
    if (crossing.length > 0) out.push(generated("redeem-other-kind", g.element(crossing), 3));
    const listed = requests.flatMap((each, index) => (each.listed ? [index] : []));
    if (listed.length > 0) {
      const request = g.element(listed);
      out.push(
        generated("approve", g.object({ op: "approve" as const, request, level }), 2),
        generated("deny", g.object({ op: "deny" as const, request })),
      );
    }
    if (waiting.length > 0) {
      out.push(
        generated("withdraw", g.object({ op: "withdraw" as const, request: g.element(waiting) })),
      );
    }
    return out;
  },
  act(w, action) {
    w.state.pairedNow = [];
    w.state.connectedNow = [];
    w.state.expiredBefore = w.snapshots.devices.devices
      .filter((each) => each.status === "expired")
      .map((each) => each.device);
    w.state.kindsBefore = KEYS.map(
      (_, index) => w.snapshots.devices.devices.find((each) => each.device === index)?.kind ?? null,
    );
    w.state.levelsBefore = KEYS.map(
      (_, index) =>
        w.snapshots.devices.devices.find((each) => each.device === index)?.level ?? null,
    );
    w.hosts.devices.send(action);
  },
  reply(w, sent, raw) {
    const action = sent.action;
    const reply = decodeReply(raw);
    if (reply.op === "code") {
      w.state.codes[reply.index] = { ...reply, used: false };
      return;
    }
    if (action.op === "redeem" && reply.op === "admitted") {
      const code = w.state.codes[action.code]!;
      assert(!code.used, "code-pairs-once", `code ${action.code} paired a second device`);
      expect(reply.level, "code-level").toEqual(code.level);
      assert(
        code.bound < 0 || code.bound === action.device,
        "code-key",
        "a bound code paired another key",
      );
      assert(
        reply.at < code.expiresAt,
        "code-expiry",
        `code ${action.code} paired after it expired`,
      );
      code.used = true;
      w.state.pairedOnce.push(action.device);
      w.state.pairedNow.push({
        device: action.device,
        level: reply.level,
        kind: code.kind,
        byPerson: code.by === 0,
      });
    }
    if (reply.op === "narrowed") {
      expect(reply.kind, "link-narrowed-only-by-person").toEqual("client");
    }
    if (action.op === "connect" && reply.op === "admitted") {
      w.state.connectedNow.push(action.device);
    }
    if (action.op === "approve" && reply.op === "approved") {
      const asked = w.snapshots.devices.requests[action.request]!;
      w.state.approved.push(action.request);
      w.state.pairedOnce.push(asked.device);
      w.state.pairedNow.push({
        device: asked.device,
        level: reply.level,
        kind: "client",
        byPerson: true,
      });
    }
  },
  check(w) {
    const snapshot = w.snapshots.devices;
    for (const each of snapshot.devices) {
      assert(
        w.state.pairedOnce.includes(each.device),
        "paired-by-own-key",
        `device ${each.device} paired unasked`,
      );
      const before = w.state.levelsBefore[each.device];
      const repaired = w.state.pairedNow.filter((paired) => paired.device === each.device);
      if (repaired.length > 0) {
        assert(
          repaired.some((paired) => Commands.rank(each.level) <= Commands.rank(paired.level)),
          "paired-level",
          `device ${each.device} is at ${each.level}, above the level it was just paired at`,
        );
      } else if (before !== null && before !== undefined) {
        assert(
          Commands.rank(each.level) <= Commands.rank(before),
          "level-never-rises",
          `device ${each.device} rose to ${each.level}`,
        );
      }
      const kindBefore = w.state.kindsBefore[each.device];
      if (kindBefore !== null && kindBefore !== undefined && kindBefore !== each.kind) {
        assert(
          repaired.some((paired) => paired.kind === each.kind && paired.byPerson),
          "kind-changes-only-by-person",
          `device ${each.device} became a ${each.kind} without a local person's code`,
        );
      }
      if (repaired.length > 0) {
        assert(
          repaired.some((paired) => paired.kind === each.kind),
          "paired-kind",
          `device ${each.device} is a ${each.kind}, not what it was just paired as`,
        );
      }
      const open = snapshot.open[each.device]!;
      expect(each.connections, "connections-counted").toEqual(open.length);
      for (const connected of open) {
        expect(connected, "grant-change-ends-connection").toEqual(each.level);
      }
      if (each.status === "expired") expect(open.length, "expired-has-no-connection").toEqual(0);
    }
    expect(snapshot.linksForgotten, "link-forgotten-only-by-person").toEqual([]);
    for (const connected of w.state.connectedNow) {
      assert(
        !w.state.expiredBefore.includes(connected) ||
          w.state.pairedNow.some((paired) => paired.device === connected),
        "expired-refused",
        `device ${connected} connected after it expired`,
      );
    }
    for (const [index, open] of snapshot.open.entries()) {
      if (!snapshot.devices.some((each) => each.device === index)) {
        expect(open.length, "forgotten-has-no-connection").toEqual(0);
      }
    }
    for (const [index, asked] of snapshot.requests.entries()) {
      assert(
        asked.ended.length <= 1,
        "request-ends-once",
        `request ${index} ended ${asked.ended.join(", ")}`,
      );
      if (asked.listed && asked.result !== "waiting") {
        expect(asked.ended.length, "request-ended").toEqual(1);
      }
      if (asked.result === "admitted" || w.state.approved.includes(index)) {
        expect(asked.ended, "admitted-only-when-approved").toEqual(["approved"]);
      }
    }
  },
});
