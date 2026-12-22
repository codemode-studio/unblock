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
    /** `caller` at its link's level now, or the refusal of stream `id` once that link is gone. */
    readonly callerNow: (id: string, caller: Caller) => Effect.Effect<Caller, StreamNotAllowed>;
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

    const contributions = registry.contributions(Stream.point);
    type Contribution = Effect.Success<typeof contributions>[number];

    let cachedAll: ReadonlyArray<Contribution> | undefined;
    let cachedById = new Map<string, Contribution>();
    let cachedDescriptors: ReadonlyArray<StreamDescriptor> = [];

    const index = Effect.map(contributions, (all) => {
      if (cachedAll !== all) {
        const byId = new Map<string, Contribution>();
        const descriptors: Array<StreamDescriptor> = [];
        for (const contribution of all) {
          byId.set(contribution.descriptor.id, contribution);
          descriptors.push(contribution.descriptor);
        }
        cachedAll = all;
        cachedById = byId;
        cachedDescriptors = descriptors;
      }
      return { byId: cachedById, descriptors: cachedDescriptors };
    });

    const list = Effect.map(index, (current) => current.descriptors);

    const callerNow = (id: string, sent: Caller) =>
      capped(devices.linkLevelOf, sent).pipe(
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

    return Streams.of({
      callerNow,
      listFor: (sent) => listedFor(devices.linkLevelOf, sent, list),
      subscribe: ({ id, input, after }, sent) =>
        EffectStream.unwrap(
          Effect.gen(function* () {
            const caller = yield* callerNow(id, sent);
            const stream = (yield* index).byId.get(id);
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
