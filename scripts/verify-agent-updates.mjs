import assert from "node:assert/strict";
import { join } from "node:path";

import { installGrok } from "../apps/cli/test/standalone-grok.ts";

const ABSENT = ["claude", "codex", "antigravity"];

/** Updates two agents that are behind as a person does, from the sidebar's notice on. */
export async function checkAgentUpdates(tools) {
  const { run, passed, wait, gone, tap, input, capture, home } = tools;
  const set = (id, value) => run("settings.set", { id, value });
  const reset = (id) => run("settings.reset", { id });
  const grok = installGrok(join(home, "grok"));
  const work = installGrok(join(home, "grok-work"));
  const both = [grok, work];
  const notice = (text) => wait({ key: "agent-updates-open", text });
  const escape = () => input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });

  for (const agent of ABSENT) await set(`agent-${agent}.program`, join(home, "missing"));
  await set("agent-grok.program", grok.program);
  await set("agent-grok.instances", [
    { id: "grok-work", name: "Grok Work", home: work.home, program: work.program },
  ]);
  await run("agent-grok.refresh");
  await set("threads.checkProviderUpdates", true);

  await notice("New versions of 2 agents");
  await capture("agent-updates-available");
  await tap("agent-updates-open");
  await tap("provider-grok");
  await wait({ key: "provider-update-section", text: `${grok.behind} → ${grok.newest}` });
  await capture("agent-updates-provider");

  grok.set("refuses", true);
  await tap("provider-update");
  await wait({ key: "provider-update-problem", text: "The disk is full" });
  await capture("agent-updates-failed");
  await escape();
  await notice("Couldn’t update Grok Build");
  await capture("agent-updates-failed-notice");
  await tap("agent-updates-dismiss");
  await notice("New versions of 2 agents");
  assert.equal(grok.version(), grok.behind);
  grok.set("refuses", false);
  passed("A failed update says why, keeps the old program and can be dismissed");

  for (const each of both) each.set("holds", true);
  await tap("agent-updates-open");
  await tap("provider-update-all");
  await wait({ key: "provider-update-section", text: "Updating to" });
  await capture("agent-updates-updating");
  await escape();
  await notice("Updating 2 agents");
  await capture("agent-updates-updating-notice");
  for (const each of both) each.set("holds", false);
  await notice("Updated 2 agents");
  await capture("agent-updates-done");
  await gone("agent-updates");
  assert.deepEqual(
    both.map((each) => each.version()),
    both.map((each) => each.newest),
  );
  passed("One press updates both agents, and the notice leaves once they are");

  for (const agent of ABSENT) await reset(`agent-${agent}.program`);
  for (const id of ["agent-grok.instances", "agent-grok.program", "threads.checkProviderUpdates"])
    await reset(id);
}
