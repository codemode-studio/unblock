import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

const bytes = <E>(output: Stream.Stream<Uint8Array, E>) =>
  Effect.map(Stream.runCollect(output), (chunks) => Buffer.concat(chunks));

/**
 * Runs a program to its end and collects what it printed. Given `env`, the
 * program gets that environment and nothing of the kernel's. `input` is what it reads.
 */
export const runBytes = (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly input?: string;
  },
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: options.env === undefined,
        stdin:
          options.input === undefined
            ? "ignore"
            : Stream.make(new TextEncoder().encode(options.input)),
        forceKillAfter: "1 second",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [bytes(handle.stdout), bytes(handle.stderr), handle.exitCode],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr: stderr.toString(), exitCode: Number(exitCode) };
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      (error) =>
        new Command.Failure({ reason: `Could not run ${command}: ${firstLine(String(error))}` }),
    ),
  );

export const run = (...args: Parameters<typeof runBytes>) =>
  Effect.map(runBytes(...args), ({ stdout, ...ended }) => ({
    ...ended,
    stdout: stdout.toString(),
  }));
