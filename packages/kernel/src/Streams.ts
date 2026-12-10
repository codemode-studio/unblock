import type { Caller } from "@unblock/contracts/caller";
import {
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

import { needs, rank } from "./Commands.ts";

export class Streams extends Context.Service<
  Streams,
  {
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

    return Streams.of({
      subscribe: ({ id, input, after }, caller) =>
        EffectStream.unwrap(
          Effect.gen(function* () {
            const stream = (yield* registry.contributions(Stream.point)).find(
              (contribution) => contribution.descriptor.id === id,
            );
            if (stream === undefined) return yield* new StreamNotFound({ id });
            const needed = needs[stream.descriptor.access];
            if (rank(caller.level) < rank(needed)) {
              return yield* new StreamNotAllowed({ id, level: caller.level, needs: needed });
            }
            return stream.implementation.subscribe(input, { after, caller });
          }),
        ),
    });
  }),
);
