// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/vcs/CheckoutCloner.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

export class CheckoutCloneError extends Schema.TaggedError<CheckoutCloneError>()(
  "CheckoutCloneError",
  {
    source: Schema.String,
    destination: Schema.String,
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not clone ${this.source} to ${this.destination}${this.errno === undefined ? "" : ` (errno ${this.errno})`}.`;
  }
}

/**
 * Copies a file or a whole folder copy-on-write in one call, sharing data blocks until either
 * copy changes. The destination must not exist. Undefined where the platform has no such call.
 */
export const CheckoutCloner = Context.Reference<
  ((source: string, destination: string) => Effect.Effect<void, CheckoutCloneError>) | undefined
>("un/vcs/CheckoutCloner", { defaultValue: () => undefined });

// macOS ships Perl, whose `syscall` reaches `clonefileat(2)`: call 462, taking AT_FDCWD (-2) twice
// and CLONE_NOFOLLOW (1), which clones a symlink itself rather than its target. Exits with its errno.
const CLONE = "exit(syscall(462, -2, $ARGV[0], -2, $ARGV[1], 1) == 0 ? 0 : $! + 0 || 1)";

/** macOS `clonefile(2)`, which clones a folder hierarchy in the kernel; elsewhere nothing. */
export const layer = Layer.effect(
  CheckoutCloner,
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) !== "darwin") return undefined;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return Effect.fn("CheckoutCloner.clonefile")(function* (source: string, destination: string) {
      const errno = yield* spawner
        .exitCode(
          ChildProcess.make("/usr/bin/perl", ["-e", CLONE, source, destination], {
            env: {},
            extendEnv: false,
          }),
        )
        .pipe(Effect.mapError((cause) => new CheckoutCloneError({ source, destination, cause })));
      if (errno !== 0) return yield* new CheckoutCloneError({ source, destination, errno });
    });
  }),
);
