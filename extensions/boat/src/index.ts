import * as Provider from "@unblock/extension-ssh/provider";
import { Extension, ExtensionPoint, Secrets } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import * as Boat from "./boat.ts";
import * as OAuth from "./oauth.ts";

export default Extension.make({
  activate: Effect.gen(function* () {
    const { account, access } = yield* OAuth.make(yield* Secrets.Secrets);
    yield* ExtensionPoint.contribute(Provider.point, {
      descriptor: { title: "Boat", icon: "boat" },
      implementation: { account, ...Boat.make(access) },
    });
  }),
});
