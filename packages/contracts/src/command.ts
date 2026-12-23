import * as Schema from "effect/Schema";

import { AccessLevel, Caller } from "./caller.ts";
import { ExtensionId } from "./extension.ts";
import { invokeFailures } from "./wire.ts";

export const CommandId = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+$/)),
  Schema.brand("CommandId"),
);
export type CommandId = typeof CommandId.Type;

export const CommandAccess = Schema.Literals(["read", "write", "destructive", "admin"]);
export type CommandAccess = typeof CommandAccess.Type;

/** The level a caller needs to run a command of each access. */
export const levelNeeded: Record<CommandAccess, AccessLevel> = {
  read: "read-only",
  write: "auto-accept-edits",
  destructive: "auto",
  admin: "full-access",
};

export const CommandExposure = Schema.Literals(["palette", "cli", "agent", "link"]);
export type CommandExposure = typeof CommandExposure.Type;

export const CommandDescriptor = Schema.Struct({
  id: CommandId,
  extensionId: ExtensionId,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  input: Schema.Unknown,
  output: Schema.Unknown,
  access: CommandAccess,
  expose: Schema.Array(CommandExposure),
  acceptsLinks: Schema.optional(Schema.Boolean),
  acceptsAutomations: Schema.optional(Schema.Boolean),
  listedToAgents: Schema.optional(Schema.Boolean),
});
export type CommandDescriptor = typeof CommandDescriptor.Type;

export const CommandEntry = Schema.Struct({
  ...CommandDescriptor.fields,
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
});
export type CommandEntry = typeof CommandEntry.Type;

export class CommandNotFound extends Schema.TaggedError<CommandNotFound>()("CommandNotFound", {
  id: Schema.String,
}) {
  override get message() {
    return invokeFailures.CommandNotFound(this);
  }
}

export class CommandInputInvalid extends Schema.TaggedError<CommandInputInvalid>()(
  "CommandInputInvalid",
  { id: Schema.String, issue: Schema.String },
) {
  override get message() {
    return invokeFailures.CommandInputInvalid(this);
  }
}

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  id: Schema.String,
  reason: Schema.String,
  /** The command went to another machine and its answer was lost, so it may have run there. */
  mayHaveRun: Schema.optional(Schema.Literal(true)),
}) {
  override get message() {
    return invokeFailures.CommandFailed(this);
  }
}

export class CommandNotAllowed extends Schema.TaggedError<CommandNotAllowed>()(
  "CommandNotAllowed",
  { id: Schema.String, level: AccessLevel, needs: AccessLevel },
) {
  override get message() {
    return invokeFailures.CommandNotAllowed(this);
  }
}

export class CommandNotExposed extends Schema.TaggedError<CommandNotExposed>()(
  "CommandNotExposed",
  { id: Schema.String, only: Schema.optional(Schema.Literals(["link"])) },
) {
  override get message() {
    return invokeFailures.CommandNotExposed(this);
  }
}

export class CommandFenced extends Schema.TaggedError<CommandFenced>()("CommandFenced", {
  id: Schema.String,
  link: Schema.String,
}) {
  override get message() {
    return invokeFailures.CommandFenced(this);
  }
}

export class LinkGone extends Schema.TaggedError<LinkGone>()("LinkGone", {
  link: Schema.String,
}) {
  override get message() {
    return invokeFailures.LinkGone(this);
  }
}

export const CommandInvocation = Schema.Struct({
  id: Schema.String,
  input: Schema.Unknown,
  caller: Schema.optional(Caller),
});
export type CommandInvocation = typeof CommandInvocation.Type;

export const CommandError = Schema.Union([
  CommandNotFound,
  CommandInputInvalid,
  CommandNotAllowed,
  CommandNotExposed,
  CommandFailed,
  CommandFenced,
  LinkGone,
]);
export type CommandError = typeof CommandError.Type;
