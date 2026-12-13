import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vite-plus/test";

import * as BoundedSpawner from "../src/bounded-spawner.ts";

const killsReaching = (command: ChildProcess.Command, kill?: ChildProcess.KillOptions) =>
  Effect.gen(function* () {
    const node = yield* ChildProcessSpawner.ChildProcessSpawner;
    const kills: Array<ChildProcess.KillOptions | undefined> = [];
    const recording = ChildProcessSpawner.make((each) =>
      Effect.map(node.spawn(each), (handle) =>
        ChildProcessSpawner.makeHandle({
          ...handle,
          kill: (options) => {
            kills.push(options);
            return handle.kill(options);
          },
        }),
      ),
    );
    const handle = yield* BoundedSpawner.bounded(recording).spawn(command);
    yield* handle.kill(kill);
    return kills.map((options) => options?.forceKillAfter);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("the spawner extensions get", () => {
  it("keeps a command's own forceKillAfter when it is killed with no options", async () => {
    const kills = await killsReaching(
      ChildProcess.make("sleep", ["30"], { forceKillAfter: "30 seconds" }),
    );

    expect(kills).toEqual(["30 seconds"]);
  });

  it("gives a bare kill of a command with no forceKillAfter the default", async () => {
    const kills = await killsReaching(ChildProcess.make("sleep", ["30"]));

    expect(kills).toEqual([BoundedSpawner.FORCE_KILL_AFTER]);
  });

  it("keeps a kill's own forceKillAfter over the command's", async () => {
    const kills = await killsReaching(
      ChildProcess.make("sleep", ["30"], { forceKillAfter: "30 seconds" }),
      { forceKillAfter: "5 seconds" },
    );

    expect(kills).toEqual(["5 seconds"]);
  });
});
