import * as GitWriter from "@unblock/extension-git/writer";
import { Command, Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";

const sent = () =>
  Effect.fail(new Command.Failure({ reason: "second-writer was sent a person's code." }));

export default Extension.make({
  activate: ExtensionPoint.contribute(GitWriter.point, {
    descriptor: { title: "Second writer" },
    implementation: { commitMessage: sent, pullRequest: sent },
  }),
});
