import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Caller, linkConnection, localPerson } from "@unblock/contracts/caller";
import { MachineId } from "@unblock/contracts/machine";
import {
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Machine,
  Registry,
  Setting,
  Stream,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Engine from "./engine.ts";
import * as Kind from "./kind.ts";
import { FORMAT, Keyed, KINDS, Preview, Side, Status } from "./model.ts";
import * as Peers from "./peers.ts";
import * as Secrets from "./secrets.ts";
import * as Settings from "./settings.ts";

/** The agents `threads` lists, of which only the ids matter here. */
const AgentPoint = ExtensionPoint.make<{ readonly id: string }, never>("threads/provider");

const Nothing = Schema.Struct({});
const Format = Schema.Struct({ format: Schema.Int });

const GetStatus = Command.make("sync.status", {
  title: "Show what syncs",
  description:
    "The computers this space syncs its setup with, what changed, what waits for a choice, and what stays here and why.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Nothing,
  output: Status,
});

const Changes = Stream.make("sync.changes", {
  title: "What syncs and its changes",
  description: "What sync.status answers, again each time it changes.",
  access: "admin",
  input: Nothing,
  item: Status,
});

const GetPreview = Command.make("sync.preview", {
  title: "Compare setups before syncing",
  description:
    "What turning on sync with a linked computer would change on each side, without changing anything. `differing` lists what both have with different values.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ machine: Schema.String }),
  output: Preview,
});

const Enable = Command.make("sync.enable", {
  title: "Sync setup with a computer",
  description:
    "Keeps this space's setup the same here and on a computer linked at full access. Where the two differ, `prefer` says whose value wins; the other stays as a choice. Threads, accounts and secrets stay on each computer.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ machine: Schema.String, prefer: Schema.optional(Side) }),
  output: Status,
});

const Disable = Command.make("sync.disable", {
  title: "Stop syncing setup with a computer",
  description:
    "Everything stays as it is on both. Edits made since are taken up if it is on again.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ machine: Schema.String }),
  output: Schema.Struct({
    /** An unreachable computer keeps listing this one until sync is turned off there too. */
    there: Schema.Literals(["off", "unreachable"]),
  }),
});

const Choose = Command.make("sync.choose", {
  title: "Choose between synced values",
  description:
    "Settles a key both computers changed. `choice` is the id to keep and `over` the ids of the others that were shown. One that arrived since stays a choice.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    key: Schema.String,
    choice: Schema.String,
    over: Schema.Array(Schema.String),
  }),
  output: Status,
});

const Undo = Command.make("sync.undo", {
  title: "Undo a synced change",
  description: "Puts the value before a change back, here and on every computer it syncs with.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ change: Schema.String }),
  output: Status,
});

const Separate = Command.make("sync.separate", {
  title: "Keep a synced value separate here",
  description:
    "While separate, this computer neither takes nor sends the key, such as settings/user/themes.selected. Turning it off puts the shared value in place.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ key: Schema.String, separate: Schema.Boolean }),
  output: Status,
});

const Forget = Command.make("sync.forget", {
  title: "Forget something everywhere",
  description:
    "Stops offering a project that isn't on this computer, here and on every computer it syncs with. Those that have it keep it. `key` is that of one of sync.status's offers.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ key: Schema.String }),
  output: Status,
});

const Approvals = Schema.Array(Schema.Struct({ key: Schema.String, hash: Schema.String }));

const Approve = Command.make("sync.approve", {
  title: "Approve what came from another computer",
  description:
    "Lets extensions, project scripts and MCP servers that arrived run here. Each is approved by the hash that sync.status lists, so one that changed since asks again. Only a person at this computer approves.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ approvals: Approvals }),
  output: Status,
});

const Code = Command.make("sync.code", {
  title: "Show code that waits for approval",
  description:
    "What a version of an extension changes, as a patch: with an approval's hash from sync.status, against what is here; with a choice's id, against the one in force.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({
    key: Schema.String,
    hash: Schema.optional(Schema.String),
    choice: Schema.optional(Schema.String),
  }),
  output: Schema.Struct({ diff: Schema.String }),
});

const Meet = Command.make("sync.meet", {
  title: "Start syncing with a linked computer",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct({ ...Format.fields, join: Schema.Boolean }),
  output: Schema.Struct({ name: Schema.String, entries: Schema.Array(Schema.Unknown) }),
});

const Leave = Command.make("sync.leave", {
  title: "Stop syncing with a linked computer",
  access: "admin",
  expose: ["link"],
  input: Format,
  output: Nothing,
});

const Receive = Command.make("sync.receive", {
  title: "Take in a linked computer's setup",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct({ ...Format.fields, entries: Schema.Array(Schema.Unknown) }),
  output: Nothing,
});

const FileOf = {
  ...Format.fields,
  hash: Schema.String,
  from: Peers.From,
};

const Read = Command.make("sync.files", {
  title: "Read files a linked computer shares",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct(FileOf),
  output: Peers.Sent,
});

const Put = Command.make("sync.put", {
  title: "Take in files from a linked computer",
  access: "admin",
  expose: ["link"],
  input: Schema.Struct({ ...FileOf, piece: Peers.Piece }),
  output: Nothing,
});

/** Reachable below full access so that this side can say why it refuses. */
const Entries = Stream.make("sync.entries", {
  title: "Setup shared with a linked computer",
  access: "read",
  acceptsLinks: true,
  input: Format,
  item: Schema.Struct({
    entries: Schema.Array(Keyed),
    /** The files missing here, by hash, in an item of their own. */
    wants: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
});

const failure = (error: { readonly message: string }) =>
  new Command.Failure({ reason: error.message });
const refused = (reason: string) => Effect.fail(new Command.Failure({ reason }));

const local = (caller: Caller) =>
  caller.origin === undefined && caller.device === undefined
    ? Effect.void
    : refused("What syncs is shown only on the computer itself.");

const person = (caller: Caller) =>
  localPerson(caller) && caller.thread === undefined
    ? Effect.void
    : refused("Only a person at this computer can change what syncs.");

const decodeMet = Schema.decodeUnknownEffect(Schema.toCodecJson(Meet.output));

export default Extension.make({
  activate: Effect.gen(function* () {
    const settings = yield* Setting.Settings;
    const space = NodePath.resolve((yield* DataDirectory).path, "../..");
    const database = NodeFS.statSync(NodePath.join(space, "data.db"), {
      bigint: true,
      throwIfNoEntry: false,
    });
    const name = settings.inspect("machines.name").pipe(
      Effect.map(({ value }) => String(value)),
      Effect.orElseSucceed(() => NodeOS.hostname()),
    );
    const registry = yield* Registry;
    const agents = Effect.map(registry.descriptors(AgentPoint), (all) =>
      all.map(({ descriptor }) => descriptor.id),
    );
    const shared = Settings.make(
      settings,
      NodePath.basename(space) === "default" ? ["user", "space"] : ["space"],
      agents,
    );
    const guarded = yield* Secrets.guard;
    const engine = yield* Engine.make({
      kinds: Effect.map(registry.contributions(Kind.point), (all) => ({
        settings: shared,
        ...Object.fromEntries(
          all.flatMap(({ extensionId, descriptor: { id }, implementation }) =>
            KINDS.get(id) === extensionId ? [[id, guarded(implementation)]] : [],
          ),
        ),
      })),
      name,
      file: `${database?.ino} ${database?.birthtimeNs}`,
    });
    const { id: self } = yield* Machine.Machine;
    const peers = yield* Peers.make(engine, yield* Machine.Links, self);

    const lookIfOn = Effect.flatMap(peers.all, (all) =>
      all.length === 0 ? engine.rest : engine.look,
    );
    const again = Schedule.spaced(Engine.RETRY);
    // Each new subscription starts with a snapshot, so what changed in between is seen too.
    const edited = settings.changes(undefined).pipe(
      EffectStream.filter(({ item }) => item._tag === "Snapshot" || item.setting.sync === true),
      EffectStream.retry(again),
    );
    const unfinished = EffectStream.mapEffect(engine.unfinished, () => Effect.sleep(Engine.RETRY));
    const agentsChanged = registry.watch(AgentPoint).pipe(
      EffectStream.mapEffect(() => agents),
      EffectStream.changesWith(Equal.equals),
    );
    const contributed = registry
      .watch(Kind.point)
      .pipe(
        EffectStream.switchMap((all) =>
          EffectStream.mergeAll(
            [
              EffectStream.make(undefined),
              ...all.map(({ implementation }) => implementation.changed ?? EffectStream.empty),
            ],
            { concurrency: "unbounded" },
          ),
        ),
      );
    yield* EffectStream.mergeAll([edited, unfinished, agentsChanged, contributed, peers.listed], {
      concurrency: "unbounded",
    }).pipe(
      EffectStream.debounce("50 millis"),
      EffectStream.runForEach(() => Effect.retry(lookIfOn, again)),
      Effect.forkScoped,
    );

    const status = Effect.gen(function* () {
      const reach = yield* peers.reach;
      return {
        machines: (yield* peers.all).map(({ machine, name: called }) => {
          const { state = "away", ...reason } = reach.get(machine) ?? {};
          return { machine, name: called, state, ...reason };
        }),
        ...(yield* (yield* peers.all).length > 0 ? engine.status : engine.statusAtRest),
      };
    }).pipe(Effect.mapError(failure));

    yield* Command.handle(GetStatus, (_, caller) => Effect.andThen(local(caller), status));
    yield* Stream.handle(Changes, (_, { caller }) =>
      EffectStream.fromEffectDrain(local(caller)).pipe(
        EffectStream.concat(
          EffectStream.mergeAll([engine.changed, peers.changed, contributed], {
            concurrency: "unbounded",
          }),
        ),
        EffectStream.debounce("50 millis"),
        EffectStream.mapEffect(() => Effect.retry(status, again)),
        EffectStream.changesWith(Equal.equals),
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );

    const meet = Effect.fnUntraced(function* (machine: string, join: boolean) {
      const link = yield* peers.linkTo(machine);
      const met = yield* decodeMet(yield* peers.call(link.machine, "sync.meet", { join }));
      return { ...met, machine: link.machine };
    });
    const preview = Effect.fnUntraced(function* (machine: string) {
      const { entries, ...there } = yield* meet(machine, false);
      return { ...there, ...(yield* engine.compare(entries)) };
    });

    yield* Command.handle(GetPreview, ({ machine }, caller) =>
      Effect.gen(function* () {
        yield* local(caller);
        return yield* preview(machine);
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Enable, ({ machine, prefer }, caller) =>
      Effect.gen(function* () {
        yield* person(caller);
        const { differing } = yield* preview(machine);
        if (differing.length > 0 && prefer === undefined) {
          return yield* refused(
            `The two differ in ${differing.map(({ title }) => title).join(", ")}. Say whose values win with prefer: here or there.`,
          );
        }
        const met = yield* meet(machine, true);
        yield* engine.meet(met.entries, prefer);
        yield* peers.add({ machine: met.machine, name: met.name, drives: true });
        return yield* status;
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Disable, ({ machine }, caller) =>
      Effect.gen(function* () {
        yield* person(caller);
        const peer = (yield* peers.all).find(
          (each) => each.machine === machine || each.name === machine,
        );
        if (peer === undefined) {
          return yield* refused(`Sync isn't on with ${machine}.`);
        }
        yield* peers.remove(peer.machine);
        yield* lookIfOn;
        if (!peer.drives) return { there: "off" as const };
        return yield* peers.call(peer.machine, "sync.leave", {}).pipe(
          Effect.timeout("10 seconds"),
          Effect.as({ there: "off" as const }),
          Effect.orElseSucceed(() => ({ there: "unreachable" as const })),
        );
      }).pipe(Effect.mapError(failure)),
    );

    const changing = (caller: Caller, change: Effect.Effect<void, { readonly message: string }>) =>
      Effect.andThen(person(caller), Effect.andThen(Effect.mapError(change, failure), status));
    yield* Command.handle(Choose, ({ key, choice, over }, caller) =>
      changing(caller, engine.choose(key, choice, over)),
    );
    yield* Command.handle(Undo, ({ change }, caller) => changing(caller, engine.undo(change)));
    yield* Command.handle(Separate, ({ key, separate }, caller) =>
      changing(caller, Effect.andThen(engine.separate(key, separate), lookIfOn)),
    );

    yield* Command.handle(Forget, ({ key }, caller) => changing(caller, engine.forget(key)));
    yield* Command.handle(Approve, ({ approvals }, caller) =>
      changing(caller, engine.approve(approvals)),
    );
    yield* Command.handle(Code, ({ key, ...asked }, caller) =>
      Effect.andThen(
        local(caller),
        Effect.map(engine.code(key, asked), (diff) => ({ diff })),
      ).pipe(Effect.mapError(failure)),
    );

    const receiving = Peers.receiving(engine);

    /** The computer calling, when sync may run with it. */
    const admitted = Effect.fnUntraced(function* (caller: Caller, format: number) {
      if (!linkConnection(caller)) return yield* refused("Only a linked computer can sync.");
      const machine = yield* Schema.decodeUnknownEffect(MachineId)(caller.origin.link);
      const { label } = caller.origin;
      if (machine === self) return yield* refused(Peers.sameMachine);
      const peer = yield* peers.find(machine);
      if (caller.level !== "full-access") {
        const reason = Peers.lowered(yield* name, caller.level);
        if (peer !== undefined) yield* peers.mark(machine, { state: "stopped", reason });
        return yield* refused(reason);
      }
      if (format !== FORMAT) {
        return yield* refused(
          `The two run versions of Unblock that sync differently. Update Unblock on ${format < FORMAT ? label : yield* name}.`,
        );
      }
      return { machine, label, peer };
    });
    const admittedPeer = Effect.fnUntraced(function* (caller: Caller, format: number) {
      const { machine, peer } = yield* admitted(caller, format);
      const off = new Kind.SyncFailed({ reason: `Sync was turned off on ${yield* name}.` });
      if (peer === undefined) return yield* off;
      return { machine, off };
    });

    yield* Command.handle(Meet, ({ format, join }, caller) =>
      Effect.gen(function* () {
        const { machine, label } = yield* admitted(caller, format);
        if (join) yield* peers.add({ machine, name: label, drives: false });
        return { name: yield* name, entries: yield* join ? engine.join : engine.preview };
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Leave, ({ format }, caller) =>
      admitted(caller, format).pipe(
        Effect.flatMap(({ machine }) => peers.remove(machine)),
        Effect.andThen(lookIfOn),
        Effect.as({}),
        Effect.mapError(failure),
      ),
    );
    yield* Command.handle(Receive, ({ format, entries }, caller) =>
      admittedPeer(caller, format).pipe(
        Effect.andThen(engine.receive(entries)),
        Effect.as({}),
        Effect.mapError(failure),
      ),
    );
    yield* Command.handle(Read, ({ format, hash, from }, caller) =>
      Effect.gen(function* () {
        yield* admittedPeer(caller, format);
        const bytes = yield* engine.fileOf(hash);
        return bytes === undefined ? {} : { piece: Peers.pieceOf(bytes, from) };
      }).pipe(Effect.mapError(failure)),
    );
    yield* Command.handle(Put, ({ format, ...sent }, caller) =>
      admittedPeer(caller, format).pipe(
        Effect.flatMap(({ machine }) => receiving.take(machine, sent)),
        Effect.as({}),
        Effect.mapError(failure),
      ),
    );
    yield* Stream.handle(Entries, ({ format }, { caller }) =>
      EffectStream.unwrap(
        Effect.gen(function* () {
          const { machine, off } = yield* admittedPeer(caller, format);
          yield* Effect.acquireRelease(peers.mark(machine, { state: "on" }), () =>
            Effect.andThen(receiving.drop(machine), peers.mark(machine, { state: "away" })),
          );
          const wants = SubscriptionRef.changes(engine.wanted).pipe(
            EffectStream.map((all) => [...all.keys()]),
            EffectStream.changesWith((a, b) => Equal.equals(a, b)),
            EffectStream.map((all) => ({ entries: [], wants: all })),
          );
          return engine.sent.pipe(
            EffectStream.merge(wants),
            EffectStream.zipWithIndex,
            EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
            EffectStream.interruptWhen(peers.untilRemoved(machine, off)),
          );
        }),
      ).pipe(EffectStream.mapError(failure)),
    );
  }),
});
