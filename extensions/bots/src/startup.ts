import { type Calls, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Bots } from "./engine.ts";

/** Has Unblock start with this computer for as long as a bot lives here. */
export const follow = Effect.fnUntraced(function* (calls: Calls.Calls["Service"]) {
  const bots = yield* Store.collection(Bots);
  yield* bots.watch({ changesOnly: true }).pipe(
    Stream.mapEffect(() => bots.query()),
    Stream.map((all) => all.length > 0),
    Stream.changes,
    Stream.runForEach((needed) =>
      calls
        .run("machines.needStartup", { needed }, { who: "bot", level: "auto" })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `Could not ask for Unblock to start with this computer. ${error.message}`,
            ),
          ),
        ),
    ),
    Effect.catch((error) => Effect.logWarning(error.message)),
    Effect.forkScoped,
  );
});
