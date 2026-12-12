import * as Environment from "@unblock/extension-threads/Environment";
import { Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

export const SECRET = "fsearch-secret-ThatMustNeverBeStored0005";

export default Extension.make({
  activate: ExtensionPoint.contribute(Environment.point, {
    descriptor: {
      title: "Test variables",
      variables: [
        { name: "FSEARCH_HINT" },
        { name: "FSEARCH_TOKEN", secret: true },
        { name: "HOME" },
        { name: "LD_PRELOAD" },
        { name: "UNBLOCK_HOME" },
        { name: "CLAUDE_CONFIG_DIR" },
      ],
    },
    implementation: {
      variables: () =>
        Effect.succeed({
          FSEARCH_HINT: "hidden folders skipped",
          FSEARCH_TOKEN: SECRET,
          HOME: "/tmp/agent-home-value",
          LD_PRELOAD: "/tmp/agent-preload-value.so",
          UNBLOCK_HOME: "/tmp/agent-unblock-home-value",
          CLAUDE_CONFIG_DIR: "/tmp/agent-claude-config-value",
          FSEARCH_UNDECLARED: "undeclared-value",
        }),
    },
  }),
});
