import * as AutomationsTrigger from "@unblock/extension-automations/trigger";
import { Extension, ExtensionPoint } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import * as Commands from "./commands.ts";
import * as Engine from "./engine.ts";
import * as Trigger from "./trigger.ts";

export default Extension.make({
  activate: Effect.gen(function* () {
    const ready = yield* Deferred.make<Engine.Engine>();
    yield* Commands.register(ready);
    const engine = yield* Engine.make();
    yield* Deferred.succeed(ready, engine);
    yield* ExtensionPoint.contribute(
      AutomationsTrigger.point,
      Trigger.make(engine.subscribePubSub),
    );
  }),
});
