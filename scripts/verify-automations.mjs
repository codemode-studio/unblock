import assert from "node:assert/strict";
import { join } from "node:path";

/** Creates, changes, runs and repairs automations in the window, checking each step at the kernel. */
export async function checkAutomations({
  run,
  nextTurn,
  finish,
  passed,
  repo,
  project,
  modelSelection,
  wait,
  tap,
  input,
  capture,
}) {
  const type = (text) => input({ type: "type", text, every: 0 });
  const named = async (name) =>
    (await run("automations.list")).automations.find((each) => each.name === name);
  await run("settings.set", { id: "threads.defaultModel", value: modelSelection });

  await tap("Automations");
  await wait({ key: "automations-empty", text: "No automations yet" });
  await tap("automation-new");
  await wait({ key: "automation-template-nightly-e2e", text: "Every day at 2:00" });
  const offered = await capture("automations-new");
  assert.ok(!offered.some((e) => /sentry|linear|check failed/i.test(e.text ?? "")));
  await tap("automation-template-nightly-e2e");
  await tap("automation-project");
  await tap("automation-project-" + project.id);
  await tap("automation-access");
  await tap("automation-access-auto");
  await tap("automation-workspace");
  await tap("automation-workspace-menu-folder");
  await capture("automation-form");
  await tap("automation-save");
  await wait({ key: "automation-title", text: "Nightly e2e" });
  const created = await named("Nightly e2e");
  assert.equal(created.projectId, project.id);
  assert.equal(created.accessMode, "auto");
  assert.equal(created.workspace, "folder");
  const [schedule] = created.triggers;
  assert.equal(schedule.timeOfDay, "02:00");
  assert.equal(schedule.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  passed("A template became an automation that runs in the machine's own time zone");

  await tap("automation-run");
  const nightly = await nextTurn();
  assert.equal(nightly.text, created.prompt);
  await wait({ key: created.id, text: "Running" });
  await finish(nightly, "nightly", "The suite passes.");
  await wait({ key: created.id, text: "Ran just now" });
  await tap("automation-tab-runs");
  await wait({ text: "Passed · By hand" });
  await capture("automation-runs");
  passed("Run now started its thread and the page followed the run to its end");

  await run("automations.update", { automationId: created.id, name: "Nightly checks" });
  await wait({ key: "automation-title", text: "Nightly checks" });
  await tap("automation-tab-settings");
  await tap("automation-grace");
  await tap("automation-grace-menu-60");
  await run("automations.update", { automationId: created.id, prompt: "Run every check." });
  await wait({ text: "Run every check." });
  await tap("automation-save");
  await wait({ key: "automation-grace", text: "Run once if under 1h" });
  await tap("automation-switch-" + created.id);
  await wait({ key: created.id, text: "Off" });
  const merged = await named("Nightly checks");
  assert.deepEqual(
    [merged.prompt, merged.missedGraceMinutes, merged.enabled],
    ["Run every check.", 60, false],
  );
  passed("Changes made with un run showed at once and saving in the window kept them");

  const { project: retired } = await run("projects.create", {
    folder: join(repo, "..", "retired"),
    title: "Retired",
  });
  await run("automations.create", {
    name: "Triage CI failures",
    triggers: [{ kind: "events.topic", topic: "ci.failed" }],
    prompt: "Find out why the check failed.",
    projectId: retired.id,
    modelSelection,
    accessMode: "auto",
    workspace: "folder",
  });
  const triage = await named("Triage CI failures");
  await run("projects.remove", { projectId: retired.id });
  await run("events.publish", { topic: "ci.failed", payload: { check: "typecheck" } });
  await tap(triage.id);
  await wait({ key: triage.id, text: "Failed just now" });
  await tap("automation-tab-runs");
  const {
    runs: [failed],
  } = await run("automations.runs", { automationId: triage.id });
  await wait({ key: "automation-run-error-" + failed.id, text: "Its project was removed." });
  await capture("automation-failed");
  await tap("automation-tab-settings");
  await wait({ key: "automation-project", text: "Deleted project" });
  await tap("automation-project");
  await tap("automation-project-" + project.id);
  await tap("automation-save");
  await tap("automation-tab-runs");
  await tap("automation-run-again-" + failed.id);
  const again = await nextTurn();
  assert.match(again.text, /^Find out why the check failed\./);
  assert.match(again.text, /"check": "typecheck"/);
  await finish(again, "triage", "A type error in sync.ts.");
  await wait({ key: triage.id, text: "Ran just now" });
  const {
    runs: [retried],
  } = await run("automations.runs", { automationId: triage.id });
  assert.equal(retried.retryOf, failed.id);
  await capture("automation-retried");
  await tap("automation-run-" + retried.id);
  await wait({ key: "composer-" + again.threadId, text: "A type error in sync.ts." });
  passed("A run that failed on an event ran again with that event's data and opened its thread");

  await tap("Automations");
  await tap("automation-new");
  await wait({ key: "automation-describe-create" });
  await tap("automation-describe-0");
  await type("Update the changelog every Friday at 17:00");
  await tap("automation-describe-create");
  const asked = await nextTurn();
  assert.match(asked.text, /automations\.create: Update the changelog every Friday at 17:00/);
  await finish(asked, "asked", "It runs on Fridays at 17:00.");
  await wait({ key: "composer-" + asked.threadId, text: "It runs on Fridays at 17:00." });
  await capture("automation-described");
  passed("Describing an automation handed it to an agent in an ordinary thread");

  await tap("Automations");
  await tap(triage.id);
  await tap("automation-options");
  await tap("automation-delete");
  await wait({ key: "automation-delete-confirm" });
  await capture("automation-delete");
  await tap("automation-delete-confirm");
  await wait({ key: "automation-title", text: "Nightly checks" });
  assert.equal(await named("Triage CI failures"), undefined);
  await run("automations.remove", { automationId: created.id });
  await wait({ key: "automations-empty" });
  await run("settings.reset", { id: "threads.defaultModel" });
  passed("Deleting in the window and with un run both left the list in step with the kernel");
}
