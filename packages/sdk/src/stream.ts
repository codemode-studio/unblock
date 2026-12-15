import type { Caller } from "@unblock/contracts/caller";
import { CommandAccess } from "@unblock/contracts/command";
import {
  StreamEnded,
  StreamFailed,
  type StreamDescriptor,
  StreamId,
  StreamInputInvalid,
  type StreamItem,
} from "@unblock/contracts/stream";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

import { ExtensionContext } from "./extension-context.ts";
import * as ExtensionPoint from "./extension-point.ts";
import { jsonSchema } from "./json-schema.ts";

export interface Stream<Input, Item> {
  readonly id: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly input: Schema.Codec<Input, unknown>;
  readonly item: Schema.Codec<Item, unknown>;
  /** The level a caller needs to subscribe, as for a command. */
  readonly access: CommandAccess;
  /**
   * The handler checks `caller.origin` itself. A fenced caller (one from a
   * link below full access) reaches only commands and streams that say this.
   */
  readonly acceptsLinks?: boolean | undefined;
}

/** An item and its place in the stream. A client resumes after the last sequence it applied. */
export interface Sequenced<Item> {
  readonly sequence: number;
  readonly item: Item;
}

/** Who subscribed, and the sequence they applied last when they are resuming. */
export interface Subscriber {
  readonly after: number | undefined;
  readonly caller: Caller;
}

export interface Implementation {
  readonly subscribe: (
    input: unknown,
    subscriber: Subscriber,
  ) => EffectStream.Stream<StreamItem, StreamInputInvalid | StreamFailed | StreamEnded>;
}

export const point = ExtensionPoint.make<StreamDescriptor, Implementation>("stream");

export class StreamNotRegistered extends Schema.TaggedError<StreamNotRegistered>()(
  "StreamNotRegistered",
  { id: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Cannot register ${this.id}: ${this.reason}`;
  }
}

const isAccess = Schema.is(CommandAccess);

export const make = <Input, Item>(
  id: string,
  options: Omit<Stream<Input, Item>, "id">,
): Stream<Input, Item> => ({ id, ...options });

/**
 * Serves a stream. The handler gets the decoded input, the caller and the
 * sequence the client applied last, if it is resuming, and returns the items
 * after it.
 */
export const handle = Effect.fnUntraced(function* <
  Input,
  Item,
  E extends { readonly message: string },
  R,
>(
  stream: Stream<Input, Item>,
  handler: (input: Input, subscriber: Subscriber) => EffectStream.Stream<Sequenced<Item>, E, R>,
) {
  const extension = yield* ExtensionContext;
  const notRegistered = (reason: string) => new StreamNotRegistered({ id: stream.id, reason });

  if (!stream.id.startsWith(`${extension.id}.`)) {
    return yield* notRegistered(`its id must start with "${extension.id}."`);
  }
  const id = yield* Schema.decodeUnknownEffect(StreamId)(stream.id).pipe(
    Effect.mapError(() => notRegistered("its id must look like extension.name")),
  );
  if (!isAccess(stream.access)) {
    return yield* notRegistered(`its access must be one of ${CommandAccess.literals.join(", ")}`);
  }
  const existing = yield* ExtensionPoint.descriptors(point);
  if (existing.some((contribution) => contribution.descriptor.id === id)) {
    return yield* notRegistered("a stream with this id is already registered");
  }

  const services = yield* Effect.context<R>();
  let decodeInput: ((input: unknown) => Input) | undefined;
  let encodeItem: ((item: Item) => unknown) | undefined;
  let cachedInputSchema: unknown;
  let hasInputSchema = false;
  let cachedItemSchema: unknown;
  let hasItemSchema = false;

  const ended = yield* Deferred.make<never, StreamEnded>();
  yield* Effect.addFinalizer(() => Deferred.fail(ended, new StreamEnded({ id })));

  const descriptor: StreamDescriptor = {
    id,
    extensionId: extension.id,
    title: stream.title,
    ...(stream.description === undefined ? {} : { description: stream.description }),
    get input() {
      if (!hasInputSchema) {
        cachedInputSchema = jsonSchema(stream.input);
        hasInputSchema = true;
      }
      return cachedInputSchema;
    },
    get item() {
      if (!hasItemSchema) {
        cachedItemSchema = jsonSchema(stream.item);
        hasItemSchema = true;
      }
      return cachedItemSchema;
    },
    access: stream.access,
    ...(stream.acceptsLinks === true ? { acceptsLinks: true } : {}),
  };

  yield* ExtensionPoint.contribute(point, {
    descriptor,
    implementation: {
      subscribe: (input, subscriber) =>
        EffectStream.unwrap(
          Effect.suspend(() => {
            let decoded: Input;
            try {
              decodeInput ??= Schema.decodeUnknownSync(Schema.toCodecJson(stream.input));
              decoded = decodeInput(input);
            } catch (error) {
              return Effect.fail(
                new StreamInputInvalid({
                  id,
                  issue: error instanceof Error ? error.message : String(error),
                }),
              );
            }
            return Effect.succeed(
              EffectStream.suspend(() => handler(decoded, subscriber)).pipe(
                EffectStream.map(({ sequence, item }) => {
                  encodeItem ??= Schema.encodeUnknownSync(Schema.toCodecJson(stream.item));
                  return { sequence, item: encodeItem(item) };
                }),
                EffectStream.provideContext(services),
                EffectStream.mapError((error) => new StreamFailed({ id, reason: error.message })),
                EffectStream.catchDefect((defect) =>
                  EffectStream.fail(
                    new StreamFailed({ id, reason: `it crashed: ${String(defect)}` }),
                  ),
                ),
              ),
            );
          }),
        ).pipe(EffectStream.interruptWhen(Deferred.await(ended))),
    },
  });
});
