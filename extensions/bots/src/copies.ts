import { linkConnection } from "@unblock/contracts/caller";
import { Command, type Machine } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as Engine from "./engine.ts";
import { Copy } from "./model.ts";

const Copies = Schema.Struct({ bots: Schema.Array(Copy) });
const Settle = Command.make("bots.settleCopies", {
  title: "Settle copies of bots",
  description:
    "Drops the unused copies an older version made here of the linked machine's bots, and says which bots it still has.",
  access: "admin",
  expose: ["link"],
  input: Copies,
  output: Copies,
});
const decode = Schema.decodeUnknownEffect(Copies);

/** Goes over the bots both have with each linked machine, once, as soon as it lists its bots. */
export const settle = Effect.fnUntraced(function* (options: {
  readonly engine: Effect.Effect<Engine.Engine>;
  readonly machine: string;
  readonly links: Machine.Links["Service"];
}) {
  const { links, machine: here } = options;

  yield* Command.handle(Settle, ({ bots }, caller) =>
    linkConnection(caller) && caller.level === "full-access"
      ? Effect.flatMap(options.engine, (engine) =>
          Effect.map(engine.settleCopies(bots, { here, there: caller.origin.link }), (kept) => ({
            bots: kept,
          })),
        )
      : Effect.fail(
          new Command.Failure({ reason: "Only a machine linked at full access settles copies." }),
        ),
  );

  const caller = { who: "kernel", level: "full-access" } as const;
  const settleWith = Effect.fnUntraced(function* (there: string) {
    const engine = yield* options.engine;
    const { bots } = yield* links
      .call(there, { command: Settle.id, input: { bots: yield* engine.copies }, caller })
      .pipe(Effect.flatMap(decode));
    yield* engine.settleCopies(bots, { here, there });
    return true;
  });

  const known = new Set<string>();
  const follow = (there: string) =>
    links.watch(there, { stream: "bots.all", input: {}, caller }).pipe(
      Stream.filter((event) => "item" in event && isSnapshot(event.item)),
      Stream.mapEffect(() => settleWith(there).pipe(Effect.orElseSucceed(() => false))),
      Stream.takeUntil((settled) => settled),
      Stream.catch(() => Stream.fromEffectDrain(Effect.sync(() => known.delete(there)))),
    );
  yield* Effect.gen(function* () {
    if ((yield* (yield* options.engine).copies).length === 0) return;
    yield* links.changes.pipe(
      Stream.map((all) =>
        all.flatMap(({ machine, level, ended }) => {
          if (level !== "full-access" || ended !== undefined || known.has(machine)) return [];
          known.add(machine);
          return [machine];
        }),
      ),
      Stream.flattenIterable,
      Stream.flatMap(follow, { concurrency: "unbounded" }),
      Stream.runDrain,
    );
  }).pipe(
    Effect.catch((error) => Effect.logWarning(`Could not settle copied bots. ${error.message}`)),
    Effect.forkScoped,
  );
});

const isSnapshot = Schema.is(Schema.Struct({ _tag: Schema.Literal("Snapshot") }));
