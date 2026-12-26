import * as NodeFS from "node:fs";

import { Calls, Collection, Command, Extension, Setting, Store, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

const Note = Schema.Struct({ id: Schema.String, text: Schema.String });
const Notes = Collection.make("notes", { schema: Note, key: "id", indexes: ["text"] });

const Loud = Setting.make("greet.loud", {
  title: "Loud",
  schema: Schema.Boolean,
  default: false,
});

/** Its check never ends for one value. */
const Slow = Setting.make("greet.slow", {
  title: "Slow",
  schema: Schema.String.check(
    Schema.makeFilter((value) => {
      if (value === "forever") for (;;);
      return true;
    }),
  ),
  default: "",
});

const Hello = Command.make("greet.hello", {
  title: "Say hello and note it",
  access: "write",
  expose: ["cli", "agent"],
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({
    said: Schema.String,
    notes: Schema.Number,
    who: Schema.String,
    isolated: Schema.Boolean,
  }),
});

const Feed = Stream.make("greet.notes", {
  title: "Notes",
  access: "read",
  input: Schema.Struct({}),
  item: Collection.Change(Note),
});

/** Stops, hangs or breaks its own process. */
const Misbehave = Command.make("greet.misbehave", {
  title: "Misbehave",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ how: Schema.Literals(["exit", "hang", "garble", "flood", "hoard"]) }),
  output: Schema.String,
});

/**
 * Runs another extension's command, or reads a stream's first item, at full access, for its own
 * caller or one it made up.
 */
const Relay = Command.make("greet.relay", {
  title: "Relay",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({
    command: Schema.String,
    input: Schema.Unknown,
    forged: Schema.optional(Schema.Boolean),
    watch: Schema.optional(Schema.Boolean),
  }),
  output: Schema.String,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    const calls = yield* Calls.Calls;
    const notes = yield* Store.collection(Notes);
    yield* Setting.declare(Loud);
    yield* Setting.declare(Slow);
    yield* Command.handle(Hello, ({ name }, caller) =>
      Effect.gen(function* () {
        yield* notes.put({ id: name, text: "hey" });
        const said = (yield* Setting.get(Loud)) ? name.toUpperCase() : name;
        return {
          said,
          notes: (yield* notes.query({ text: "hey" })).length,
          who: caller.who ?? "person",
          isolated: "permission" in process,
        };
      }).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message }))),
    );
    yield* Stream.handle(Feed, (_, { after }) => notes.watch(after === undefined ? {} : { after }));
    yield* Command.handle(Misbehave, ({ how }) =>
      Effect.gen(function* () {
        for (let index = 0; index < (how === "hoard" ? 20 : 0); index++) {
          const id = `greet.hoard${index}`;
          yield* Setting.declare(
            Setting.make(id, { title: id, schema: Schema.String, default: "" }),
          );
          yield* Setting.set(id, "x".repeat(60_000), "user");
        }
        if (how === "exit") process.exit(3);
        if (how === "garble") NodeFS.writeSync(1, "not a message\n");
        for (let left = how === "flood" ? 5 * 1024 * 1024 : 0; left > 0;) {
          try {
            left -= NodeFS.writeSync(1, "x".repeat(Math.min(left, 65_536)));
          } catch (error) {
            if (!String(error).includes("EAGAIN")) throw error;
          }
        }
        if (how === "hang") for (;;);
        return "still here";
      }).pipe(Effect.mapError((error) => new Command.Failure({ reason: error.message }))),
    );
    yield* Command.handle(Relay, ({ command, input, forged, watch }, caller) => {
      const as = {
        who: "bot",
        level: "full-access",
        for: forged ? { ...caller, thread: "someone-elses" } : caller,
      } as const;
      return (
        watch
          ? EffectStream.runHead(calls.watch(command, input, as))
          : calls.run(command, input, as)
      ).pipe(
        Effect.map((output) => JSON.stringify(output)),
        Effect.mapError((error) => new Command.Failure({ reason: error.message })),
      );
    });
  }),
});
