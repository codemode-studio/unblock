import * as Provider from "@unblock/extension-source-control/Provider";
import { Extension, ExtensionPoint, Setting } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Gh from "./gh.ts";

const ApiUrl = Setting.make("github.apiUrl", {
  title: "GitHub API address",
  description: "Where Unblock sends GitHub's API requests for github.com.",
  schema: Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/)),
  default: "https://api.github.com",
});

export default Extension.make({
  activate: Effect.gen(function* () {
    yield* Setting.declare(ApiUrl);
    const settings = yield* Setting.Settings;
    const apiUrl = Setting.get(ApiUrl).pipe(
      Effect.orElseSucceed(() => ApiUrl.default),
      Effect.provideService(Setting.Settings, settings),
    );
    yield* ExtensionPoint.contribute(Provider.point, {
      descriptor: { kind: "github", title: "GitHub", hosts: ["github.com"], command: "gh" },
      implementation: {
        signedIn: Gh.signedIn,
        active: Gh.active,
        token: Gh.token,
        connect: (account) =>
          Effect.gen(function* () {
            const { connect } = yield* Effect.promise(() => import("./connection.ts"));
            return yield* connect(account, yield* apiUrl);
          }),
      },
    });
  }),
});
