import { Collection, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Unattended = Collection.make("unattended", {
  schema: Schema.Struct({ threadId: Schema.String }),
  key: "threadId",
});

/** The threads whose latest work came from an automation or a bot, with no person writing since. */
export const marks = Effect.gen(function* () {
  const kept = yield* Store.collection(Unattended);
  return {
    has: (threadId: string) => Effect.orDie(Effect.map(kept.get(threadId), Option.isSome)),
    set: (threadId: string) => Effect.orDie(kept.put({ threadId })),
    clear: (threadId: string) => Effect.orDie(kept.delete(threadId)),
  };
});
export type Marks = Effect.Success<typeof marks>;
