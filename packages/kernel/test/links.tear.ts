/**
 * A tear model of `Links.call` and `Links.unlink` on a fake dialer: calls
 * that answer, fail or hang, connections that drop, the other machine
 * refusing the link as expired or unpaired, unlinking while calls are out,
 * and the clock moving, with up to two actions overlapping. Every check reads
 * what the dialer was asked and what each call reported.
 *
 * Run it with `vp run tear`; it needs Bun on PATH.
 */
import type { Caller } from "@unblock/contracts/caller";
import { CommandFailed } from "@unblock/contracts/command";
import { ExtensionId } from "@unblock/contracts/extension";
import { LinksFile } from "@unblock/contracts/link";
import { DeviceId, MachineId } from "@unblock/contracts/machine";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { assert, type Choice, expect, g, generated, host, test } from "@anomaly/tear/mbt";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";

import { Links, MachineIdentity, RemoteDialer, Settings } from "../src/index.ts";

const keyOf = (byte: number) => `ed25519:${Buffer.alloc(32, byte).toString("base64url")}`;
const SELF = Schema.decodeSync(MachineId)(keyOf(0));
const BOT_BOX = Schema.decodeSync(MachineId)(keyOf(1));
const ADDRESS = "ws://127.0.0.1:7300/ws";
const FILE = "links.json";
const owner: Caller = { who: "person", level: "full-access" };
const machines = Schema.decodeSync(ExtensionId)("machines");
const manifest = { name: "machines", version: "1.0.0", capabilities: ["links" as const] };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const UNUSED_LIMIT = 30 * DAY;
const MODES = ["answer", "fail", "hang"] as const;
type Mode = (typeof MODES)[number];
/** What a call may end as once its request was written. */
const AFTER_WRITE = new Set([
  "ok",
  "CallRefused",
  "CallFailed",
  "CallOutcomeUnknown",
  "AnswerTooLarge",
]);

type Act =
  | { readonly op: "call"; readonly mode: number }
  | { readonly op: "drop" }
  | { readonly op: "there"; readonly state: number }
  | { readonly op: "unlink" }
  | { readonly op: "advance"; readonly ms: number };

const THERE = ["paired", "expired", "unpaired"] as const;
type There = (typeof THERE)[number];

const Reply = Schema.Union([
  Schema.Struct({ op: Schema.Literal("call"), id: Schema.Number, result: Schema.String }),
  Schema.Struct({ op: Schema.Literal("done") }),
]);
type Reply = typeof Reply.Type;
const decodeReply = Schema.decodeUnknownSync(Reply);
const decodeFile = Schema.decodeUnknownSync(Schema.fromJsonString(LinksFile));

interface Call {
  readonly id: number;
  /** Completes when its request is written. */
  readonly out: Deferred.Deferred<void>;
  written: number;
  outcome: string | undefined;
}

class LinksApp {
  readonly sched = new EffectHostScheduler({ autoAdvance: false });
  readonly scope = Effect.runSync(Scope.make());
  readonly files = new Map<string, string>();
  context!: Context.Context<Links.Links>;
  calls: Array<Call> = [];
  there: There = "paired";
  open = new Set<Deferred.Deferred<never, RemoteDialer.DialLost>>();
  maxOpen = 0;
  /** Dials of a link its own record said had ended or expired. */
  badDials: Array<string> = [];

  get links() {
    return this.service.forExtension({ id: machines, manifest });
  }

  get service() {
    return Context.get(this.context, Links.Links);
  }

  /** Checks a dial against the link's record as it stands when the dial starts. */
  checkDial(now: number, pin: RemoteDialer.Pin) {
    const text = this.files.get(FILE);
    const record = text === undefined ? undefined : decodeFile(text).links[0];
    if (record === undefined) return this.badDials.push(`dialed a removed link at ${now}`);
    if (pin._tag !== "Key" || pin.id !== record.machine) {
      return this.badDials.push(`dialed without pinning the link's key at ${now}`);
    }
    if (record.ended !== undefined) return this.badDials.push(`dialed an ended link at ${now}`);
    if (now - record.lastReachedAt > UNUSED_LIMIT) {
      return this.badDials.push(`dialed a link unused since ${record.lastReachedAt} at ${now}`);
    }
  }

  dialed(url: string): RemoteDialer.Dialed {
    const accepted: RemoteDialer.Accepted = {
      _tag: "Accepted",
      machine: BOT_BOX,
      device: Schema.decodeSync(DeviceId)(SELF),
      level: "auto",
      kind: "link",
    };
    return {
      machine: BOT_BOX,
      accepted,
      url,
      name: Effect.undefined,
      ended: () => false,
      subscribe: () => Stream.never,
      invoke: (_, input) =>
        Effect.gen({ self: this }, function* () {
          const { id, mode } = input as { id: number; mode: Mode };
          const call = this.calls[id]!;
          call.written += 1;
          Deferred.doneUnsafe(call.out, Effect.void);
          const dropped = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const connection = Deferred.makeUnsafe<never, RemoteDialer.DialLost>();
              this.open.add(connection);
              return connection;
            }),
            (connection) => Effect.sync(() => this.open.delete(connection)),
          );
          yield* Effect.yieldNow;
          switch (mode) {
            case "answer":
              return id;
            case "fail":
              return yield* new CommandFailed({ id: "threads.send", reason: "no" });
            case "hang":
              return yield* Deferred.await(dropped);
          }
        }).pipe(Effect.scoped),
    };
  }

  async start() {
    const now = await this.sched.run(Clock.currentTimeMillis);
    this.files.set(
      FILE,
      JSON.stringify({
        version: 1,
        links: [
          {
            name: "bot-box",
            machine: BOT_BOX,
            label: "bot-box",
            level: "auto",
            addresses: [{ url: ADDRESS, route: "direct", order: 0 }],
            linkedAt: now,
            linkedBy: { who: "person" },
            lastReachedAt: now,
          },
        ],
      } satisfies LinksFile),
    );
    let dialing = 0;
    const dialer = Layer.succeed(RemoteDialer.RemoteDialer, {
      dial: ({ urls, pin }) =>
        Effect.gen({ self: this }, function* () {
          this.checkDial(yield* Clock.currentTimeMillis, pin);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              dialing += 1;
              this.maxOpen = Math.max(this.maxOpen, dialing);
            }),
            () => Effect.sync(() => (dialing -= 1)),
          );
          yield* Effect.yieldNow;
          if (this.there !== "paired") {
            return yield* new RemoteDialer.DialFailed({
              reason: "refused",
              refusal: this.there,
              urls,
              detail: this.there,
            });
          }
          return this.dialed(urls[0]!);
        }),
      leave: () => Effect.succeed("left" as const),
    });
    const layer = Links.layer.pipe(
      Layer.provide(Layer.succeed(MachineIdentity.MachineIdentity, { id: SELF })),
      Layer.provide(Layer.succeed(Links.LinksConfig, { file: FILE })),
      Layer.provide(dialer),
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
    return this;
  }

  /** Starts a call and replies once it has ended or its request is out. */
  call(mode: Mode): Effect.Effect<Reply> {
    return Effect.gen({ self: this }, function* () {
      const call: Call = {
        id: this.calls.length,
        out: Deferred.makeUnsafe<void>(),
        written: 0,
        outcome: undefined,
      };
      this.calls.push(call);
      const settled = yield* Deferred.make<void>();
      yield* this.links
        .call("bot-box", { command: "threads.send", input: { id: call.id, mode }, caller: owner })
        .pipe(
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.sync(() => {
              call.outcome = Exit.isSuccess(exit)
                ? "ok"
                : (exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error._tag ??
                  "defect");
            }),
          ),
          Effect.ensuring(Deferred.succeed(settled, undefined)),
          Effect.forkIn(this.scope),
        );
      yield* Effect.raceFirst(Deferred.await(settled), Deferred.await(call.out));
      return { op: "call", id: call.id, result: call.outcome ?? "pending" };
    });
  }

  act(action: Act): Promise<Reply> {
    const done = { op: "done" } as const;
    switch (action.op) {
      case "call":
        return this.sched.run(this.call(MODES[action.mode]!));
      case "drop":
        return this.sched.run(
          Effect.sync(() => {
            for (const connection of this.open) {
              Deferred.doneUnsafe(
                connection,
                Effect.fail(new RemoteDialer.DialLost({ url: ADDRESS })),
              );
            }
            return done;
          }),
        );
      case "there":
        return this.sched.run(
          Effect.sync(() => {
            this.there = THERE[action.state]!;
            return done;
          }),
        );
      case "unlink":
        return this.sched.run(
          this.links.unlink("bot-box", owner).pipe(
            Effect.as(done),
            Effect.catch(() => Effect.succeed(done)),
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
    return {
      calls: this.calls.map(({ written, outcome }) => ({ written, outcome: outcome ?? null })),
      maxOpen: this.maxOpen,
      badDials: [...this.badDials],
    };
  }
}

type Snapshot = ReturnType<LinksApp["observe"]>;

const linksHost = host<LinksApp, Act, Reply, Snapshot>({
  open: () => new LinksApp().start(),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  scheduler: (app) => app.sched,
});

export default test<Act, Record<string, never>, { links: typeof linksHost }>({
  id: "links",
  maxSteps: 24,
  concurrency: 2,
  hosts: { links: linksHost },
  state: () => ({}),
  choices(): Array<Choice<Act>> {
    return [
      generated("call-hang", g.object({ op: "call" as const, mode: g.element([2]) }), 6),
      generated("call", g.object({ op: "call" as const, mode: g.int(0, 1) }), 2),
      generated("drop", g.object({ op: "drop" as const })),
      generated("there", g.object({ op: "there" as const, state: g.int(0, 2) })),
      generated("unlink", g.object({ op: "unlink" as const })),
      generated(
        "advance",
        g.object({
          op: "advance" as const,
          ms: g.element([MINUTE, 61 * MINUTE, 330_000, 31 * DAY]),
        }),
      ),
    ];
  },
  act(w, action) {
    w.hosts.links.send(action);
  },
  reply(_, __, raw) {
    decodeReply(raw);
  },
  check(w) {
    const snapshot = w.snapshots.links;
    for (const [index, call] of snapshot.calls.entries()) {
      assert(call.written <= 1, "written-once", `call ${index} was written ${call.written} times`);
      if (call.written > 0 && call.outcome !== null) {
        assert(
          AFTER_WRITE.has(call.outcome),
          "written-never-not-sent",
          `call ${index} was written and reported as ${call.outcome}`,
        );
      }
    }
    assert(
      snapshot.maxOpen <= 8,
      "eight-open-per-link",
      `${snapshot.maxOpen} connections were open to one link`,
    );
    expect(snapshot.badDials, "ended-never-dialed").toEqual([]);
  },
});
