// Stand-in for T3 Code's apps/server/src/terminal/Manager.ts at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Terminals are not in this build, so a thread has none to close, and a missing working folder is not recovered.

import type { TerminalCwdNotFoundError } from "@unblock/orchestration-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class TerminalCwdRecovery extends Context.Reference<
  (error: TerminalCwdNotFoundError) => Effect.Effect<void, TerminalCwdNotFoundError>
>("un/terminal/TerminalCwdRecovery", { defaultValue: () => (error) => Effect.fail(error) }) {}

export class TerminalManager extends Context.Service<
  TerminalManager,
  {
    readonly close: (input: {
      readonly threadId: string;
      readonly deleteHistory?: boolean;
    }) => Effect.Effect<void>;
  }
>()("un/terminal/Manager/TerminalManager") {}

export const layer = Layer.succeed(TerminalManager, { close: () => Effect.void });
