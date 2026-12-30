import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Moving from "@unblock/extension-threads/moving";
import * as Workspaces from "@unblock/extension-threads/workspaces";
import {
  Calls,
  Collection,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Machine,
  Store,
} from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const modelSelection = { instanceId: "scripted", model: "scripted-model" };

const Pad = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  folder: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  /** The last position of the chat it has read, which has to survive a move. */
  cursor: Schema.NullOr(Schema.Int),
  sending: Schema.optional(Moving.Key),
  confirming: Schema.optional(Moving.Key),
  left: Schema.optional(Schema.Struct({ key: Moving.Key, reference: Schema.String })),
  incoming: Schema.optional(Moving.Key),
  arrivedBy: Schema.optional(Moving.Key),
  why: Schema.optional(Schema.String),
});
type Pad = typeof Pad.Type;
const Pads = Collection.make("pads", { schema: Pad, key: "id" });

const Manifest = Schema.Struct({ name: Schema.String, cursor: Schema.NullOr(Schema.Int) });
const Created = Schema.Struct({ threadId: Schema.String });

const command = <I, O>(
  name: string,
  input: Schema.Codec<I, unknown>,
  output: Schema.Codec<O, unknown>,
) =>
  Command.make(`movable.${name}`, { title: name, access: "read", expose: ["cli"], input, output });
const Empty = Schema.Struct({});
const At = Schema.Struct({ at: Schema.String });
const Move = Schema.Struct({ key: Moving.Key, to: Schema.String });

const same = (a: Moving.Key | undefined, b: Moving.Key) =>
  a !== undefined && a.moveId === b.moveId && a.source === b.source;

export default Extension.make({
  activate: Effect.gen(function* () {
    const pads = yield* Store.collection(Pads);
    const calls = yield* Calls.Calls;
    const machine = yield* Machine.Machine;
    const { path: data } = yield* DataDirectory;
    const context = yield* Effect.context();
    const failed = Effect.mapError((error: { readonly message: string }) => error.message);

    const holds = new Map<
      string,
      { readonly reached: Deferred.Deferred<void>; readonly go: Deferred.Deferred<void> }
    >();
    const step = (at: string) =>
      Effect.suspend(() => {
        const hold = holds.get(at);
        return hold === undefined
          ? Effect.void
          : Effect.andThen(Deferred.succeed(hold.reached, undefined), Deferred.await(hold.go));
      });
    /** Stops, when told to, just before and just after `change` is written. */
    const around = <A, E>(name: string, change: Effect.Effect<A, E>) =>
      step(`before ${name}`).pipe(
        Effect.andThen(change),
        Effect.tap(() => step(`after ${name}`)),
      );

    const find = (key: Moving.Key) =>
      Effect.map(failed(pads.query()), (all) =>
        all.find((pad) =>
          [pad.sending, pad.confirming, pad.left?.key, pad.incoming, pad.arrivedBy].some((each) =>
            same(each, key),
          ),
        ),
      );
    const need = (key: Moving.Key) =>
      Effect.flatMap(find(key), (pad) =>
        pad === undefined ? Effect.fail("There is no such move here.") : Effect.succeed(pad),
      );
    const settled = ({ sending: _s, confirming: _c, incoming: _i, why: _w, ...pad }: Pad): Pad =>
      pad;
    const bare = (threadId: string | null, folder: string) =>
      Effect.gen(function* () {
        NodeFS.rmSync(folder, { recursive: true, force: true });
        if (threadId === null) return;
        yield* Effect.ignore(
          calls.run("threads.delete", { threadId }, { who: "bot", level: "full-access" }),
        );
      });

    for (const { left, threadId, folder } of yield* pads.query()) {
      if (left !== undefined) yield* bare(threadId, folder);
    }

    const movable: Moving.Movable = {
      standing: (key) =>
        Effect.map(find(key), (pad): Moving.Standing => {
          if (pad === undefined) return { _tag: "None" };
          if (same(pad.sending, key)) return { _tag: "Sending" };
          if (same(pad.confirming, key)) return { _tag: "Confirming" };
          if (pad.left !== undefined && same(pad.left.key, key)) {
            return { _tag: "Left", reference: pad.left.reference };
          }
          return same(pad.incoming, key)
            ? { _tag: "Incoming" }
            : { _tag: "Arrived", reference: pad.id };
        }),
      leave: (key) =>
        Effect.gen(function* () {
          const pad = Option.getOrUndefined(yield* failed(pads.get(key.reference)));
          if (pad === undefined) return yield* Effect.fail("There is no such pad.");
          yield* around("leave", failed(pads.put({ ...settled(pad), sending: key })));
        }),
      contents: (key) =>
        Effect.gen(function* () {
          const { threadId, folder, name, cursor } = yield* need(key);
          yield* step("before contents");
          return { threadId, folder, manifest: { name, cursor } };
        }),
      confirm: (key) =>
        Effect.flatMap(need(key), (pad) =>
          around("confirm", failed(pads.put({ ...settled(pad), confirming: key }))),
        ),
      release: (key, _from, why) =>
        Effect.flatMap(need(key), (pad) =>
          around(
            "release",
            failed(pads.put({ ...settled(pad), ...(why === undefined ? {} : { why }) })),
          ),
        ),
      left: (key, { reference }) =>
        Effect.gen(function* () {
          const pad = yield* need(key);
          yield* around("left", failed(pads.put({ ...settled(pad), left: { key, reference } })));
          yield* bare(pad.threadId, pad.folder);
        }),
      arrive: (key, parcel) =>
        Effect.gen(function* () {
          const id = `pad-${key.moveId.slice(0, 12)}`;
          const folder = NodePath.join(data, id);
          const { name, cursor } = yield* failed(
            Schema.decodeUnknownEffect(Manifest)(parcel.manifest),
          );
          yield* step("before folder");
          yield* parcel.writeFolder(folder);
          yield* step("before chat");
          const chat = yield* (
            parcel.importChat?.({
              reference: id,
              folder,
              title: name,
              modelSelection,
              accessMode: "full-access",
            }) ?? Effect.succeed(undefined)
          );
          yield* around(
            "arrive",
            failed(
              pads.put({
                id,
                name,
                folder,
                threadId: chat?.threadId ?? null,
                cursor: cursor === null ? null : (chat?.positionOf(cursor) ?? null),
                incoming: key,
              }),
            ),
          );
        }),
      commit: (key) =>
        Effect.gen(function* () {
          const pad = yield* need(key);
          yield* around("commit", failed(pads.put({ ...settled(pad), arrivedBy: key })));
          return pad.id;
        }),
      drop: (key) =>
        Effect.gen(function* () {
          const id = `pad-${key.moveId.slice(0, 12)}`;
          yield* failed(pads.delete(id));
          NodeFS.rmSync(NodePath.join(data, id), { recursive: true, force: true });
        }),
    };
    yield* ExtensionPoint.contribute(Moving.movable, {
      descriptor: { title: "Pads" },
      implementation: movable,
    });
    yield* ExtensionPoint.contribute(Workspaces.runs, {
      descriptor: { title: "Pads" },
      implementation: {
        levelOf: () => Effect.succeed("full-access" as const),
        heldBy: (reference) =>
          pads.get(reference).pipe(
            Effect.map((found) => {
              const pad = Option.getOrUndefined(found);
              if (pad === undefined) return "This pad is not here yet.";
              if (pad.left !== undefined) return "This pad moved away.";
              return (pad.sending ?? pad.confirming ?? pad.incoming)
                ? `${pad.name} is moving.`
                : undefined;
            }),
            Effect.orElseSucceed(() => "This pad could not be read."),
          ),
      },
    });

    const carrier = ExtensionPoint.contributions(Moving.carrier).pipe(
      Effect.provideContext(context),
      Effect.flatMap(([offered]) =>
        offered === undefined
          ? Effect.fail(new Command.Failure({ reason: "Nothing carries moves here." }))
          : Effect.succeed(offered.implementation),
      ),
    );
    const refused = Effect.mapError((reason: string) => new Command.Failure({ reason }));

    yield* Command.handle(command("machine", Empty, Schema.Struct({ id: Schema.String })), () =>
      Effect.succeed({ id: machine.id }),
    );
    yield* Command.handle(
      command(
        "make",
        Schema.Struct({
          name: Schema.String,
          notes: Schema.String,
          threadId: Schema.optional(Schema.String),
          cursor: Schema.optional(Schema.Int),
        }),
        Pad,
      ),
      ({ name, notes, threadId, cursor }) =>
        Effect.gen(function* () {
          const folder = NodePath.join(data, name);
          NodeFS.mkdirSync(folder, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(folder, "NOTES.md"), notes);
          const pad: Pad = {
            id: name,
            name,
            folder,
            threadId: threadId ?? null,
            cursor: cursor ?? null,
          };
          yield* pads.put(pad);
          if (threadId !== undefined) return pad;
          const created = yield* calls
            .run(
              "threads.create",
              {
                folder,
                modelSelection,
                accessMode: "full-access",
                title: name,
                workspace: { type: "folder" },
                owner: { extension: "movable", reference: name },
              },
              { who: "bot", level: "full-access" },
            )
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Created)));
          const made = { ...pad, threadId: created.threadId };
          yield* pads.put(made);
          return made;
        }).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message }))),
    );
    yield* Command.handle(
      command("chat", Schema.Struct({ messages: Schema.Int }), Created),
      ({ messages }) =>
        Effect.gen(function* () {
          const [threads] = yield* ExtensionPoint.contributions(Workspaces.point);
          const imported = yield* (
            threads?.implementation.importThread?.({
              source: "movable",
              sourceThreadId: `long-${messages}`,
              projectId: null,
              title: "A long chat",
              modelSelection,
              accessMode: "full-access",
              pinned: false,
              settled: false,
              messages: Array.from({ length: messages }, (_, index) => ({
                role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
                text: `message ${index}`,
                createdAt: "2026-12-01T10:00:00.000Z",
              })),
            }) ?? Effect.fail("Nothing imports chats here.")
          );
          return { threadId: imported.threadId };
        }).pipe(Effect.provideContext(context), refused),
    );
    yield* Command.handle(command("list", Empty, Schema.Struct({ pads: Schema.Array(Pad) })), () =>
      Effect.orDie(Effect.map(pads.query(), (all) => ({ pads: all }))),
    );
    yield* Command.handle(command("hold", At, Empty), ({ at }) =>
      Effect.gen(function* () {
        holds.set(at, { reached: yield* Deferred.make<void>(), go: yield* Deferred.make<void>() });
        return {};
      }),
    );
    yield* Command.handle(command("reached", At, Empty), ({ at }) =>
      Effect.as(
        holds.get(at) === undefined ? Effect.void : Deferred.await(holds.get(at)!.reached),
        {},
      ),
    );
    yield* Command.handle(command("let-go", At, Empty), ({ at }) =>
      Effect.gen(function* () {
        const hold = holds.get(at);
        holds.delete(at);
        if (hold !== undefined) yield* Deferred.succeed(hold.go, undefined);
        return {};
      }),
    );
    yield* Command.handle(command("start", Move, Empty), ({ key, to }) =>
      Effect.flatMap(carrier, (each) => refused(each.start(key, to))).pipe(Effect.as({})),
    );
    yield* Command.handle(command("resume", Move, Empty), ({ key, to }) =>
      Effect.flatMap(carrier, (each) => refused(each.resume(key, to))).pipe(Effect.as({})),
    );
    yield* Command.handle(command("cancel", Move, Moving.Outcome), ({ key, to }) =>
      Effect.flatMap(carrier, (each) => refused(each.cancel(key, to))),
    );
    yield* Command.handle(
      command(
        "settled",
        Schema.Struct({ key: Moving.Key, seconds: Schema.Int }),
        Schema.Struct({ outcome: Schema.optional(Moving.Outcome) }),
      ),
      ({ key, seconds }) =>
        Effect.flatMap(carrier, (each) =>
          Effect.map(each.settled(key, seconds), (outcome) =>
            outcome === undefined ? {} : { outcome },
          ),
        ),
    );
  }),
});
