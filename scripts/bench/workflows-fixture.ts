import * as fs from "node:fs";
import * as path from "node:path";

import { indexes, inSequence } from "./scenarios.ts";

const STEPS = 160;

const SOURCE = `import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const outline = [
  { name: "notes", kind: "step", title: "Write the release notes" },
  { name: "checks", kind: "step", title: "Run every check of the project and of each package it publishes" },
  { name: "publish", kind: "ask", title: "Ask me to publish", choices: ["Publish", "Not yet"], stopsAt: "Not yet" },
] as const;

const short = (index: number) =>
  Workflow.define(
    \`short-\${index}\`,
    { version: 1, title: \`Workflow \${String(index).padStart(2, "0")} that ships package \${index}\`, accessMode: "auto", payload: Schema.Struct({}), outline },
    () => Workflow.step("notes", { returns: Schema.String }, Effect.succeed("Nothing to release")),
  );

const long = Workflow.define(
  "long",
  { version: 1, title: "A workflow with a long run", accessMode: "auto", payload: Schema.Struct({}), outline },
  () =>
    Effect.gen(function* () {
      yield* Workflow.title("Release train");
      for (let index = 0; index < ${STEPS}; index++) {
        yield* Workflow.step(
          \`merge-\${index}\`,
          { returns: Schema.Struct({ merged: Schema.String, files: Schema.Number, checks: Schema.Array(Schema.String) }) },
          Effect.succeed({ merged: \`Pull request \${index}\`, files: index, checks: ["Linux", "macOS"] }),
        );
      }
      yield* Workflow.ask("publish", { title: "Publish the train?", choices: ["Publish", "Not yet"], data: "- One change\\n- Another change" });
    }),
);

export default Extension.make({
  activate: Effect.all([long, ...Array.from({ length: 49 }, (_, index) => short(index))], { discard: true }),
});
`;

/** Defines fifty workflows, gives half of them a run, and leaves one long run at its question. */
export const fillWorkflows = async (
  home: string,
  projectId: string,
  invoke: (command: string, input?: object) => Promise<unknown>,
) => {
  const folder = path.join(home, "spaces", "default", "extensions", "bench-workflows");
  fs.mkdirSync(path.join(folder, "src"), { recursive: true });
  fs.writeFileSync(path.join(folder, "src", "index.ts"), SOURCE);
  fs.writeFileSync(
    path.join(folder, "extension.json"),
    JSON.stringify({ name: "Bench workflows", version: "0.1.0" }),
  );
  await invoke("extensions.check", { id: "bench-workflows" });
  await inSequence(indexes(24), async (n) => {
    await invoke("workflows.start", { workflow: `short-${n * 2}`, input: {} });
    await invoke("automations.create", {
      name: `Starts ${n}`,
      projectId,
      accessMode: "auto",
      triggers: [{ kind: "schedule", timeOfDay: `0${n % 10}:15` }],
      action: { kind: "command", command: "workflows.start", input: { workflow: `short-${n}` } },
    });
  });
  const { runId } = (await invoke("workflows.start", { workflow: "long", input: {} })) as {
    runId: string;
  };
  return runId;
};
