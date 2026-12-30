import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import type { Computer } from "./boot.ts";

const hasScreen = (env: NodeJS.ProcessEnv) => !!(env.WAYLAND_DISPLAY || env.DISPLAY);

/** The variables in what `systemctl --user show-environment` says, but those it had to escape. */
const variablesIn = (said: string) =>
  Object.fromEntries(
    said.split("\n").flatMap((line) => {
      const [, name, value] = /^(\w+)=(?!\$')(.*)$/.exec(line) ?? [];
      return name === undefined || name.startsWith("UNBLOCK_") ? [] : [[name, value]];
    }),
  );

/**
 * A kernel that started before anyone signed in has no screen, so the editors, terminals and
 * agents it starts don't either. This adds what the session brings to `env` once someone signs in.
 */
export const follow = Effect.fnUntraced(function* (computer: Computer, env: NodeJS.ProcessEnv) {
  const { XDG_RUNTIME_DIR: runtime } = env;
  if (computer.platform !== "linux" || runtime === undefined || hasScreen(env)) return;
  const fs = yield* FileSystem.FileSystem;
  const session = yield* Stream.make(undefined).pipe(
    Stream.merge(fs.watch(runtime)),
    Stream.debounce("2 seconds"),
    Stream.mapEffect(() =>
      Effect.promise(() => computer.run("systemctl", "--user", "show-environment")),
    ),
    Stream.map(({ said }) => variablesIn(said)),
    Stream.filter(hasScreen),
    Stream.runHead,
  );
  if (session._tag === "Some") Object.assign(env, { ...session.value, ...env });
});
