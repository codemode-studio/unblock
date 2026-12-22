import * as Schema from "effect/Schema";

import { AccessLevel, Caller } from "./caller.ts";
import { CommandAccess } from "./command.ts";
import { ExtensionId } from "./extension.ts";

export const StreamId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("StreamId"),
);
export type StreamId = typeof StreamId.Type;

export const StreamDescriptor = Schema.Struct({
  id: StreamId,
  extensionId: ExtensionId,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  input: Schema.Unknown,
  item: Schema.Unknown,
  access: CommandAccess,
  acceptsLinks: Schema.optional(Schema.Boolean),
});
export type StreamDescriptor = typeof StreamDescriptor.Type;

export const StreamEntry = Schema.Struct({
  ...StreamDescriptor.fields,
  input: Schema.optional(Schema.Unknown),
  item: Schema.optional(Schema.Unknown),
});
export type StreamEntry = typeof StreamEntry.Type;

export const StreamSubscription = Schema.Struct({
  id: Schema.String,
  input: Schema.Unknown,
  /** The last sequence the client applied. The stream sends what came after it. */
  after: Schema.optional(Schema.Int),
  caller: Schema.optional(Caller),
});
export type StreamSubscription = typeof StreamSubscription.Type;

export const StreamItem = Schema.Struct({ sequence: Schema.Int, item: Schema.Unknown });
export type StreamItem = typeof StreamItem.Type;

export class StreamNotFound extends Schema.TaggedError<StreamNotFound>()("StreamNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No stream named ${this.id}.`;
  }
}

export class StreamInputInvalid extends Schema.TaggedError<StreamInputInvalid>()(
  "StreamInputInvalid",
  { id: Schema.String, issue: Schema.String },
) {
  override get message() {
    return `Input for ${this.id} is invalid: ${this.issue}`;
  }
}

export class StreamNotAllowed extends Schema.TaggedError<StreamNotAllowed>()("StreamNotAllowed", {
  id: Schema.String,
  level: AccessLevel,
  needs: AccessLevel,
  /** Set when the caller came through a link: the link's name, and whether it was fenced or removed. */
  link: Schema.optional(Schema.String),
  because: Schema.optional(Schema.Literals(["fenced", "link-gone"])),
}) {
  override get message() {
    switch (this.because) {
      case "fenced":
        return `${this.id} isn't open to work that came from ${this.link} through a link below full access. Its owner can run it on the machine this ran on.`;
      case "link-gone":
        return `The link from ${this.link} that started this work was removed.`;
      default:
        return `${this.id} needs the ${this.needs} level; this caller has ${this.level}.`;
    }
  }
}

export class StreamFailed extends Schema.TaggedError<StreamFailed>()("StreamFailed", {
  id: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.id} failed: ${this.reason}`;
  }
}

/** The extension behind the stream stopped, or its link's access changed. A new subscription gets what holds now. */
export class StreamEnded extends Schema.TaggedError<StreamEnded>()("StreamEnded", {
  id: Schema.String,
  because: Schema.optional(Schema.Literals(["access-changed"])),
}) {
  override get message() {
    return this.because === "access-changed"
      ? `${this.id} ended because the access of the link behind it changed. Subscribe again.`
      : `${this.id} ended because its extension was reloaded or removed, or the kernel is stopping. Subscribe again.`;
  }
}

export const StreamError = Schema.Union([
  StreamNotFound,
  StreamInputInvalid,
  StreamNotAllowed,
  StreamFailed,
  StreamEnded,
]);
export type StreamError = typeof StreamError.Type;
