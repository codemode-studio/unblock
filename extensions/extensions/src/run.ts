import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

const text = <E>(output: Stream.Stream<Uint8Array, E>) =>
  output.pipe(Stream.decodeText(), Stream.mkString);

/**
 * Runs a program to its end and collects what it printed. Given `env`, the
 * program gets that environment and nothing of the kernel's.
 */
export const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string>>;
  },
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: options.env === undefined,
        stdin: "ignore",
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [text(handle.stdout), text(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr, exitCode: Number(exitCode) };
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      (error) =>
        new Command.Failure({ reason: `Could not run ${command}: ${firstLine(String(error))}` }),
    ),
  );
