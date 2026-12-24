import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const source = (repo, modelSelection) => `import * as NodeFS from "node:fs";
import * as Workflow from "@unblock/extension-workflows/workflow";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const PROJECT = ${JSON.stringify(repo)};

const ship = Workflow.define(
  "ship-release",
  {
    version: 1,
    title: "Ship a release",
    project: PROJECT,
    accessMode: "auto",
    payload: Schema.Struct({}),
    outline: [
      { name: "check", kind: "step", title: "Check that main is clean", doing: "Checking that main is clean", done: "Checked that main is clean" },
      { name: "write-notes", kind: "agent", title: "Write the release notes", doing: "Writing the release notes", done: "Wrote the release notes" },
      { name: "publish", kind: "ask", title: "Ask me to publish", choices: ["Publish", "Not yet"], stopsAt: "Not yet" },
      { name: "tag", kind: "step", title: "Tag and push", doing: "Tagging v0.4.0", done: "Tagged and pushed v0.4.0" },
      { name: "wait-ci", kind: "step", title: "Wait for CI", doing: "Waiting for CI", done: "CI passed" },
    ],
  },
  () =>
    Effect.gen(function* () {
      yield* Workflow.title("Release 0.4.0");
      yield* Workflow.step("check", { returns: Schema.String }, Effect.succeed("No local changes"));
      const notes = yield* Workflow.agent("write-notes", {
        brief: "Write the release notes of 0.4.0.",
        project: PROJECT,
        model: ${JSON.stringify(modelSelection)},
        workspace: { type: "root" },
      });
      const answer = yield* Workflow.ask("publish", { title: "Publish 0.4.0?", choices: ["Publish", "Not yet"], data: notes.value });
      if (Option.isNone(answer) || answer.value.choice === "Not yet") return yield* Workflow.stop("Nothing was published.");
      yield* Workflow.step("tag", { returns: Schema.Struct({ tag: Schema.String, commits: Schema.Number, commitId: Schema.String }) }, Effect.succeed({ tag: "v0.4.0", commits: 12, commitId: "4f2a9c1e" }));
      yield* Workflow.step(
        "wait-ci",
        { returns: Schema.String },
        Effect.suspend(() =>
          NodeFS.existsSync(\`\${PROJECT}/../ci-passed\`)
            ? Effect.succeed("All 584 tests passed")
            : Effect.fail("macOS · app tests\\n473 passed, 1 failed\\n\\nscrolled_automations_reopen_where_they_were_left"),
        ),
      );
    }),
);

const plain = Workflow.define(
  "sync-labels",
  { version: 1, accessMode: "auto", payload: Schema.Struct({}) },
  () => Workflow.step("copyLabels", { returns: Schema.String }, Effect.succeed("Copied 8 labels")),
);

export default Extension.make({ activate: Effect.all([ship, plain], { discard: true }) });
`;

/** Runs a workflow in the window through a question, a failure and a retry to its end. */
export async function checkWorkflows({
  run,
  nextTurn,
  finish,
  passed,
  home,
  repo,
  project,
  modelSelection,
  wait,
  tap,
  input,
  capture,
}) {
  const type = (text) => input({ type: "type", text, every: 0 });
  await run("settings.set", { id: "threads.defaultModel", value: modelSelection });
  await run("settings.set", { id: "threads.defaultPermissions", value: "auto" });
  /** Selects a workflow and waits for its detail to replace the last one's. */
  const choose = async (name, title) => {
    await tap("workflow-" + name);
    await wait({ key: "workflow-title", text: title, idle: true });
  };
  const folder = join(home, "spaces", "default", "extensions", "release-desk");

  await tap("automations-area-workflows");
  await wait({ key: "workflow-template-ship-release" });
  mkdirSync(join(folder, "src"), { recursive: true });
  writeFileSync(join(folder, "src", "index.ts"), source(repo, modelSelection));
  writeFileSync(
    join(folder, "extension.json"),
    JSON.stringify({ name: "Release desk", version: "0.1.0" }),
  );
  await wait({ key: "workflow-ship-release", text: "Started by you · " + project.title });
  await wait({ key: "workflow-outline-publish", text: "Stops at “Not yet”" });
  await capture("workflows-steps");
  passed("A workflow an extension defines appeared in the open window with its steps in words");

  await choose("sync-labels", "Sync labels");
  await wait({ text: "Its steps show here after its first run" });
  await tap("workflow-start");
  await wait({ key: "workflow-run-state", text: "Done" });
  await wait({ key: "workflow-step-copyLabels", text: "Copied 8 labels" });
  await tap("workflow-run-back");
  await tap("workflow-tab-steps");
  await wait({ key: "workflow-outline-copyLabels", text: "Copy labels" });

  await choose("ship-release", "Ship a release");
  await tap("workflow-start");
  const writing = await nextTurn();
  assert.equal(writing.text, "Write the release notes of 0.4.0.");
  await wait({ key: "workflow-run-title", text: "Release 0.4.0" });
  await wait({ key: "workflow-step-write-notes", text: "Writing the release notes" });
  await capture("workflows-running");
  await finish(
    writing,
    "notes",
    "## Unblock 0.4.0\n\n- The Inbox opens without a stutter\n- Extensions can add a page or a panel tab\n- A failed automation run can run again",
  );
  await wait({ key: "workflow-step-publish", text: "Publish 0.4.0?" });
  await wait({ key: "automations-count" });
  await choose("sync-labels", "Sync labels");
  await tap("workflow-ship-release");
  await wait({ key: "workflow-choice-0", text: "Publish" });
  await wait({ text: "Extensions can add a page or a panel tab" });
  const asked = await capture("workflows-waiting");
  assert.ok(!asked.some((e) => /write-notes|commitId|[{}]/.test(e.text ?? "")));
  passed("Run now followed the agent to a question, which opened by itself with what to decide on");

  await tap("workflow-choice-0");
  await wait({ key: "workflow-run-state", text: "Failed" });
  await wait({ text: "You chose Publish" });
  await wait({ key: "workflow-try-again" });
  await capture("workflows-failed");
  const [paused] = (await run("workflows.runs", { workflow: "ship-release" })).runs;
  assert.equal(paused.status, "paused");
  writeFileSync(join(repo, "..", "ci-passed"), "");
  await tap("workflow-try-again");
  await wait({ key: "workflow-run-state", text: "Done" });
  await wait({ key: "workflow-step-wait-ci", text: "All 584 tests passed" });
  await tap("workflow-step-tag");
  await wait({ text: "Commits: 12" });
  const done = await capture("workflows-done");
  assert.ok(!done.some((e) => e.text?.includes("4f2a9c1e")));
  const finished = await run("workflows.get", { runId: paused.runId });
  assert.equal(finished.run.status, "completed");
  assert.equal(finished.steps.find((step) => step.name === "publish").result.choice, "Publish");
  passed("Answering in the window went on to a failed step, and trying it again finished the run");

  await tap("workflow-thread-write-notes");
  await wait({ key: "composer-" + writing.threadId });
  await tap("Automations");
  await wait({ key: "workflow-ship-release", text: "Ran just now" });
  await choose("sync-labels", "Sync labels");
  await choose("ship-release", "Ship a release");
  await tap("workflow-add-trigger");
  await tap("workflow-add-schedule");
  await tap("workflow-save");
  await wait({ key: "workflow-switch-ship-release" });
  const [starter] = (await run("automations.list")).automations;
  assert.deepEqual(starter.action, {
    kind: "command",
    command: "workflows.start",
    input: { workflow: "ship-release" },
    dataField: "input",
  });
  assert.equal(starter.accessMode, "auto");
  await capture("workflows-trigger");
  await run("automations.run", { automationId: starter.id });
  const automated = await nextTurn();
  await finish(automated, "again", "Nothing changed.");
  await wait({ key: "workflow-ship-release", text: "Waiting for you" });
  await tap("workflow-tab-runs");
  await capture("workflows-runs");
  await choose("sync-labels", "Sync labels");
  await tap("workflow-ship-release");
  await tap("workflow-choice-1");
  await wait({ key: "workflow-run-state", text: "Stopped" });
  await wait({ key: "workflow-run-ending", text: "Nothing was published." });
  await tap("automations-area-tasks");
  await wait({ key: "automation-scratch" });
  passed("A trigger added in the window started a run, and stays out of the tasks");

  await tap("automations-area-workflows");
  await tap("workflow-ship-release");
  await tap("workflow-run-back");
  await tap("workflow-tab-steps");
  await tap("workflow-change-ship-release-0");
  await type("Run the tests first");
  await tap("workflow-change-send");
  await wait({ key: "workflow-allow-confirm", text: "Allow full access" });
  await capture("workflows-allow");
  await tap("workflow-allow-confirm");
  const change = await nextTurn();
  assert.match(
    change.text,
    /^Change the workflow “Ship a release”: Run the tests first\n\nThe workflow is ship-release, version 1, in the extension release-desk\./,
  );
  const [, guide] = /The guide is (.*\.md)\./.exec(change.text) ?? [];
  assert.ok(existsSync(guide));
  await finish(change, "changed", "It runs the tests first.");
  await tap("Automations");
  await tap("workflow-new");
  await wait({ key: "workflow-template-ship-release" });
  await capture("workflows-new");
  await tap("workflow-describe-0");
  await type("Every Friday, write release notes, ask me, then publish");
  await tap("workflow-describe-create");
  await tap("workflow-allow-confirm");
  const described = await nextTurn();
  assert.match(described.text, /^Write a workflow: Every Friday, write release notes/);
  await finish(described, "described", "It runs on Fridays.");
  await wait({ key: "composer-" + described.threadId, text: "It runs on Fridays." });
  const thread = await capture("workflow-described");
  assert.ok(!thread.some((e) => /extensions\.create/.test(e.text ?? "")));
  await tap(thread.find((e) => /^instructions-(?!.*-fold$)/.test(e.key ?? "")).key);
  await wait({ text: described.text.split("\n\n")[1] });
  await capture("workflow-described-instructions");
  passed("Describing a workflow and asking for a change handed both to agents with the guide");

  await run("automations.remove", { automationId: starter.id });
  rmSync(folder, { recursive: true });
  await tap("Automations");
  await wait({ key: "workflow-template-ship-release" });
  await tap("automations-area-tasks");
  await run("settings.reset", { id: "threads.defaultModel" });
  await run("settings.reset", { id: "threads.defaultPermissions" });
}

/** Adds a template in the window and follows its release on a stand-in for GitHub to the end. */
export async function checkTemplates({
  run,
  nextTurn,
  passed,
  env,
  github,
  repository,
  folder,
  project,
  modelSelection,
  wait,
  tap,
  input,
  capture,
}) {
  const git = (...args) => execFileSync("git", args, { cwd: folder, env, encoding: "utf8" }).trim();
  const bare = folder + ".git";
  execFileSync("git", ["clone", "--quiet", "--bare", folder, bare], { env });
  git("config", "url." + bare + ".insteadOf", "https://github.com/donnes/vorea.git");
  git("commit", "--quiet", "--allow-empty", "-m", "feat: keep a draft when the window closes");
  git("push", "--quiet", bare, "HEAD:main");
  repository.bare = bare;
  await run("settings.set", { id: "threads.defaultModel", value: modelSelection });

  await tap("automations-area-workflows");
  await tap("workflow-template-fix-bug");
  await tap("workflow-setup-project");
  await tap("workflow-setup-project-" + project.id);
  await wait({ key: "workflow-setup-when", text: "donnes/vorea" });
  await capture("workflows-template-issue");
  await tap("workflow-setup-cancel");
  await tap("workflow-template-second-opinion");
  await wait({ key: "workflow-setup-then" });
  await capture("workflows-template-models");
  await tap("workflow-setup-cancel");

  await tap("workflow-template-ship-release");
  await tap("workflow-setup-project");
  await tap("workflow-setup-project-" + project.id);
  await tap("workflow-setup-name-0");
  await input({ type: "key", name: "End" });
  await input({ type: "type", text: " of vorea, with its notes, tag and checks", every: 0 });
  await tap("workflow-setup-access");
  await capture("workflows-template-access");
  await tap("workflow-setup-access-auto");
  await capture("workflows-template");
  await tap("workflow-setup-add");
  const title = "Ship a release of vorea, with its notes, tag and checks";
  await wait({ key: "workflow-title", text: title });
  await capture("workflows-template-added");
  const [added] = (await run("workflows.list")).workflows.filter((each) => each.title === title);
  assert.equal(added.accessMode, "auto");
  assert.equal(added.project, folder);
  assert.deepEqual((await run("extensions.check", { id: added.extensionId })).problems, []);
  const threads = (await run("threads.list")).threads.length;
  passed("A template was set up and added in the window at once, with no agent");

  await tap("workflow-start");
  const writing = await nextTurn();
  assert.match(writing.text, /- feat: keep a draft when the window closes/);
  await writing.run("threads.submitOutput", {
    json: JSON.stringify({ notes: "- A draft stays when the window closes" }),
  });
  await run("scripted.complete", { turn: writing.turn });
  await wait({ key: "workflow-step-publish", text: "Publish v0.1.0?" });
  const asked = await capture("workflows-template-asks");
  assert.ok(!asked.some((e) => /source-control|[{}]|[0-9a-f]{40}/.test(e.text ?? "")));
  assert.equal(git("ls-remote", "--tags", bare), "");
  await tap("workflow-choice-0");
  await wait({ key: "workflow-step-ci", text: "Waiting for CI" });
  const done = { key: "workflow-run-state", text: "Done", timeout: 14 };
  await wait(done).catch(() => wait(done));
  await capture("workflows-template-done");
  assert.deepEqual(
    repository.releases.map((each) => each.tagName),
    ["v0.1.0"],
  );
  assert.match(git("ls-remote", "--tags", bare), /refs\/tags\/v0\.1\.0$/m);
  assert.equal((await run("threads.list")).threads.length, threads);
  assert.ok(github.requests.length > 0);
  passed(
    "Its run asked with the version and the notes, then tagged and published the release once",
  );

  const { id: change } = await run("extensions.remove", { id: added.extensionId });
  assert.ok(change);
  await wait({ key: "workflow-template-ship-release" });
  await run("settings.reset", { id: "threads.defaultModel" });
  await tap("automations-area-tasks");
}
