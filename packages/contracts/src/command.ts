import * as Schema from "effect/Schema";

import { ExtensionId } from "./extension.ts";

export const CommandId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("CommandId"),
);
export type CommandId = typeof CommandId.Type;

export const CommandDescriptor = Schema.Struct({
  id: CommandId,
  extensionId: ExtensionId,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  input: Schema.Unknown,
  output: Schema.Unknown,
});
export type CommandDescriptor = typeof CommandDescriptor.Type;

export class CommandNotFound extends Schema.TaggedError<CommandNotFound>()("CommandNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return `No command named ${this.id}.`;
  }
}

export class CommandInputInvalid extends Schema.TaggedError<CommandInputInvalid>()(
  "CommandInputInvalid",
  { id: Schema.String, issue: Schema.String },
) {
  override get message() {
    return `Input for ${this.id} is invalid: ${this.issue}`;
  }
}

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  id: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `${this.id} failed: ${this.reason}`;
  }
}

export const CommandError = Schema.Union([CommandNotFound, CommandInputInvalid, CommandFailed]);
export type CommandError = typeof CommandError.Type;
