import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** How long a process an extension started has to exit after it is asked to, before SIGKILL. */
export const FORCE_KILL_AFTER = "2 seconds";

const withForceKill = (command: ChildProcess.Command): ChildProcess.Command => {
  if (ChildProcess.isPipedCommand(command)) {
    return ChildProcess.pipeTo(
      withForceKill(command.left),
      withForceKill(command.right),
      command.options,
    );
  }
  return command.options.forceKillAfter === undefined
    ? ChildProcess.make(command.command, command.args, {
        ...command.options,
        forceKillAfter: FORCE_KILL_AFTER,
      })
    : command;
};

/**
 * The spawner extensions get: every process it starts is killed `FORCE_KILL_AFTER` after it was
 * asked to stop, unless the kill or its command names its own `forceKillAfter`.
 */
export const bounded = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): ChildProcessSpawner.ChildProcessSpawner["Service"] =>
  ChildProcessSpawner.make((command) => {
    const started = withForceKill(command);
    const commandForceKillAfter = ChildProcess.isStandardCommand(started)
      ? started.options.forceKillAfter
      : FORCE_KILL_AFTER;
    return Effect.map(spawner.spawn(started), (handle) =>
      ChildProcessSpawner.makeHandle({
        ...handle,
        kill: (options) =>
          handle.kill({
            ...options,
            forceKillAfter: options?.forceKillAfter ?? commandForceKillAfter,
          }),
      }),
    );
  });
