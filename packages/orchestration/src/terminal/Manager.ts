// Stand-in for T3 Code's apps/server/src/terminal/Manager.ts at commit ecc3ba72778f1835c1d6df110f4080e387b8f282.
// Terminals are not in this build, so a thread has none to close and none running a program, and a missing
// working folder is not recovered.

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
    readonly closeOnSettle: (input: { readonly threadId: string }) => Effect.Effect<void>;
    readonly hasActiveSubprocess: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  }
>()("un/terminal/Manager/TerminalManager") {}

export const layer = Layer.succeed(TerminalManager, {
  close: () => Effect.void,
  closeOnSettle: () => Effect.void,
  hasActiveSubprocess: () => Effect.succeed(false),
});
