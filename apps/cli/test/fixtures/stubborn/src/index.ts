import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const Hold = Command.make("stubborn.hold", {
  title: "Hold a program that ignores SIGTERM",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ fifo: Schema.String, holder: Schema.Literals(["command", "extension"]) }),
  output: Schema.Struct({}),
});

const ignoringTerm = (fifo: string) =>
  ChildProcess.make("sh", [
    "-c",
    `trap '' TERM; echo $$ >"$1.pid"; exec 3>"$1"; exec cat <"$1"`,
    "sh",
    fifo,
  ]);

export default Extension.make({
  activate: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    yield* Command.handle(Hold, ({ fifo, holder }) =>
      holder === "command"
        ? Effect.scoped(
            Effect.flatMap(spawner.spawn(ignoringTerm(fifo)), (handle) => handle.exitCode),
          ).pipe(Effect.as({}), Effect.orDie)
        : spawner.spawn(ignoringTerm(fifo)).pipe(Scope.provide(scope), Effect.as({}), Effect.orDie),
    );
  }),
});
