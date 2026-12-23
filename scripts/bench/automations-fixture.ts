import { indexes, inSequence } from "./scenarios.ts";

const CHECKS = ["the build", "every dependency", "open pull requests across all repositories"];

/** Fills the kernel with fifty automations, the last with a hundred runs, and returns its id. */
export const fillAutomations = async (
  projectId: string,
  modelSelection: object,
  invoke: (command: string, input?: object) => Promise<unknown>,
) => {
  const create = async (fields: object) => {
    const { automation } = (await invoke("automations.create", {
      projectId,
      accessMode: "auto",
      ...fields,
    })) as { automation: { id: string } };
    return automation.id;
  };
  await inSequence(indexes(49), async (n) => {
    await create({
      name: `Automation ${n} that checks ${CHECKS[n % CHECKS.length]}`,
      modelSelection,
      prompt: "Check it and say what needs attention.",
      workspace: "folder",
      enabled: n % 5 !== 0,
      triggers: [
        n % 2
          ? { kind: "schedule", timeOfDay: `0${n % 10}:15` }
          : { kind: "inbox.item", itemKind: "issue", state: "open" },
      ],
    });
  });
  const busy = await create({
    name: "Automation with a long history",
    action: { kind: "command", command: "scripted.echo", input: { say: "hello" } },
    triggers: [{ kind: "manual" }],
  });
  await inSequence(indexes(100), async () => {
    await invoke("automations.run", { automationId: busy });
  });
  return busy;
};
