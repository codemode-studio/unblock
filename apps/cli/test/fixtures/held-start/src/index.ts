import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Command, Extension, KernelHome } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Echo = Command.make("held-start.echo", {
  title: "Echo",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
});

const released = (home: string) =>
  Effect.callback<void>((resume) => {
    const release = NodePath.join(home, "held-start.release");
    const check = () => {
      if (NodeFS.existsSync(release)) resume(Effect.void);
    };
    const watcher = NodeFS.watch(home, check);
    NodeFS.writeFileSync(NodePath.join(home, "held-start.holding"), "");
    check();
    return Effect.sync(() => watcher.close());
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* released((yield* KernelHome).path);
    yield* Command.handle(Echo, (input) => Effect.succeed(input));
  }),
});
