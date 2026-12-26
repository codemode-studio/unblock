import type { AccessLevel, AskedFrom as Asker, Caller } from "@unblock/contracts/caller";
import type { StreamItem } from "@unblock/contracts/stream";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/** Who an extension acts as when it runs a command: never a person, a device or a link. */
export interface As {
  readonly who: "automation" | "bot";
  readonly level: AccessLevel;
  /**
   * The caller whose request this call carries out, as a command's handler received it. The call
   * keeps that caller's device, link and thread and never runs above its level, so what they may
   * not reach stays closed through the extension.
   */
  readonly for?: Caller | undefined;
}

/**
 * The paired device whose person asked for the calls made now, for an extension that carries out
 * what a caller asked without calling `for` it. The kernel puts it on each call.
 */
export const AskedFrom = Context.Reference<Asker | undefined>("unblock/sdk/Calls/AskedFrom", {
  defaultValue: () => undefined,
});

export class CallsNotAllowed extends Schema.TaggedError<CallsNotAllowed>()("CallsNotAllowed", {
  id: Schema.String,
}) {
  override get message() {
    return `${this.id} cannot run other extensions' commands. Add "commands" to the capabilities in its extension.json.`;
  }
}

/** A command or stream refused or failed: `error` is the kernel's tag, such as CommandNotFound. */
export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", {
  id: Schema.String,
  error: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}

/**
 * Runs other extensions' commands and subscribes to their streams as a caller
 * this extension names, through the checks a client's call goes through. It
 * never reaches an admin command or stream, nor a link-only one, and the
 * caller is never a person. Needs the `commands` capability.
 */
export class Calls extends Context.Service<
  Calls,
  {
    readonly run: (
      command: string,
      input: unknown,
      as: As,
    ) => Effect.Effect<unknown, CallsNotAllowed | CallFailed>;
    /** The stream's items as the kernel sends them on the socket, in their JSON form. */
    readonly watch: (
      stream: string,
      input: unknown,
      as: As,
    ) => Stream.Stream<StreamItem, CallsNotAllowed | CallFailed>;
  }
>()("unblock/sdk/Calls") {}
