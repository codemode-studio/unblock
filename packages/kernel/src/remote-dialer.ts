import type { Caller } from "@unblock/contracts/caller";
import type { CommandError } from "@unblock/contracts/command";
import type { ConnectionBusy, KernelStopping } from "@unblock/contracts/kernel";
import { type MachineId, type Open, RefusalReason, type Reply } from "@unblock/contracts/machine";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

/** What the other kernel's key must be: a link's saved key, or the one a code names. */
export type Pin =
  | { readonly _tag: "Key"; readonly id: MachineId }
  | { readonly _tag: "Code"; readonly fingerprint: string };

export type Accepted = Extract<Reply, { readonly _tag: "Accepted" }>;

/** The most one answer line may take, newline aside. */
export const ANSWER_LIMIT = 4 * 1024 * 1024;

/** The connection ended after the request was written, so the command may have run. */
export class DialLost extends Schema.TaggedError<DialLost>()("DialLost", {
  url: Schema.String,
}) {
  override get message() {
    return `The connection to ${this.url} ended before the machine answered.`;
  }
}

/** The answer was longer than `ANSWER_LIMIT`, so the connection was cut: the command ran. */
export class DialAnswerTooLarge extends Schema.TaggedError<DialAnswerTooLarge>()(
  "DialAnswerTooLarge",
  { url: Schema.String },
) {
  override get message() {
    return `The answer from ${this.url} was over 4 MiB.`;
  }
}

/** Nothing but the opening line was written: no command was sent. */
export class DialFailed extends Schema.TaggedError<DialFailed>()("DialFailed", {
  reason: Schema.Literals([
    "cant-reach",
    "wrong-machine",
    "handshake",
    "no-answer",
    "lost",
    "refused",
  ]),
  refusal: Schema.optional(RefusalReason),
  urls: Schema.Array(Schema.String),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export interface Dialed {
  /** The key the other kernel proved. */
  readonly machine: MachineId;
  readonly accepted: Accepted;
  readonly url: string;
  /** What the other machine calls itself, or undefined when it doesn't say. */
  readonly name: Effect.Effect<string | undefined>;
  /** Writes one command's request and waits for its answer. */
  readonly invoke: (
    id: string,
    input: unknown,
    caller: Caller,
  ) => Effect.Effect<
    unknown,
    CommandError | ConnectionBusy | KernelStopping | DialLost | DialAnswerTooLarge
  >;
}

/**
 * Opens channels to other kernels with this machine's key, which only the
 * host holds.
 */
export class RemoteDialer extends Context.Service<
  RemoteDialer,
  {
    /**
     * Tries `urls` best first, moving past one that is slow, can't be reached
     * or proves another key, and sends `open` to the first whose key matches
     * `pin`, and to no other. The scope owns the connection.
     */
    readonly dial: (options: {
      readonly urls: ReadonlyArray<string>;
      readonly pin: Pin;
      readonly open: Open;
    }) => Effect.Effect<Dialed, DialFailed, Scope.Scope>;
    /**
     * Asks the kernel with key `id`, at the first of `urls` that answers, to unpair this machine,
     * only from the pairing made at `pairedAt` when that is given.
     */
    readonly leave: (
      urls: ReadonlyArray<string>,
      id: MachineId,
      pairedAt?: number,
    ) => Effect.Effect<"left" | "unpaired" | "unreachable">;
  }
>()("unblock/kernel/RemoteDialer") {}
