import { type Caller, fenced } from "@unblock/contracts/caller";
import {
  type StreamDescriptor,
  type StreamError,
  type StreamItem,
  StreamNotAllowed,
  StreamNotFound,
  type StreamSubscription,
} from "@unblock/contracts/stream";
import { Registry, Stream } from "@unblock/sdk";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as EffectStream from "effect/Stream";

import { capped, listedFor, needs, rank } from "./commands.ts";
import { Devices } from "./devices.ts";

export class Streams extends Context.Service<
  Streams,
  {
    /** The streams `caller` may see, listed as `Commands.listFor` lists commands. */
    readonly listFor: (caller: Caller) => Effect.Effect<ReadonlyArray<StreamDescriptor>>;
    readonly subscribe: (
      subscription: StreamSubscription,
      caller: Caller,
    ) => EffectStream.Stream<StreamItem, StreamError>;
  }
>()("unblock/kernel/Streams") {}

export const layer = Layer.effect(
  Streams,
  Effect.gen(function* () {
    const registry = yield* Registry;
    const devices = yield* Devices;

    const list = Effect.map(registry.contributions(Stream.point), (all) =>
      all.map((contribution) => contribution.descriptor),
    );

    return Streams.of({
      listFor: (sent) => listedFor(devices.linkLevelOf, sent, list),
      subscribe: ({ id, input, after }, sent) =>
        EffectStream.unwrap(
          Effect.gen(function* () {
            const caller = yield* capped(devices.linkLevelOf, sent).pipe(
              Effect.mapError(
                (gone) =>
                  new StreamNotAllowed({
                    id,
                    level: sent.level,
                    needs: sent.level,
                    link: gone.link,
                    because: "link-gone",
                  }),
              ),
            );
            const stream = (yield* registry.contributions(Stream.point)).find(
              (contribution) => contribution.descriptor.id === id,
            );
            if (stream === undefined) return yield* new StreamNotFound({ id });
            const needed = needs[stream.descriptor.access];
            if (rank(caller.level) < rank(needed)) {
              return yield* new StreamNotAllowed({ id, level: caller.level, needs: needed });
            }
            if (fenced(caller) && stream.descriptor.acceptsLinks !== true) {
              return yield* new StreamNotAllowed({
                id,
                level: caller.level,
                needs: needed,
                link: caller.origin.label,
                because: "fenced",
              });
            }
            return stream.implementation.subscribe(input, { after, caller });
          }),
        ),
    });
  }),
);
