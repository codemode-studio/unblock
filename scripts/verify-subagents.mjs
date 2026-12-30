import assert from "node:assert/strict";

/** Follows two tasks an agent delegates, beside their thread and in its place, as a person does. */
export async function checkSubagents(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, input, capture } = tools;
  const answer = async (turn, itemId, text) => {
    await run("scripted.text", { turn: turn.turn, itemId, text, completed: true });
    await run("scripted.complete", { turn: turn.turn });
  };
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Speed up offline sync",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await run("threads.send", { threadId, text: "Split this up and check both halves" });
  const turn = await nextTurn(threadId);
  const delegate = (title, task) => turn.run("threads.delegate", { title, task });
  await run("scripted.text", {
    turn: turn.turn,
    itemId: "split",
    text: "Checking the queue and the merge separately.",
    completed: true,
  });
  const queue = await delegate(
    "Check the offline queue",
    "Read the offline queue and find what blocks it.\n\nReport the slowest step with its file and line.",
  );
  const merge = await delegate(
    "Check how two devices merge edits to the same file while both were offline for a week",
    "Compare the merge with the spec.",
  );
  const queueTurn = await nextTurn(queue.childThreadId);
  await nextTurn(merge.childThreadId);
  await tap(threadId);
  const [queueRow, mergeRow] = (await subagentItems(run, threadId)).map((id) => "subagent-" + id);
  await wait({ key: queueRow });
  await wait({ key: mergeRow });
  await capture("subagents-running");
  await input({ type: "move", key: queueRow });
  await wait({ key: "subagent-card" });
  await capture("subagent-card");
  passed("Each task the agent delegated has its own row, with its agent and time");

  await tap(queueRow);
  await wait({ key: "side/prompt-" + (await promptOf(run, queue.childThreadId)) });
  await run("scripted.text", {
    turn: queueTurn.turn,
    itemId: "reading",
    text: "The queue writes each edit in its own transaction.",
    completed: true,
  });
  await wait({ text: "The queue writes each edit in its own transaction." });
  const both = await capture("subagent-beside-its-thread");
  assert.ok(both.some((e) => e.text === "Checking the queue and the merge separately."));
  assert.ok(!both.some((e) => e.text?.includes("Report the slowest step")));
  passed("Opened a running subagent beside its thread, its long prompt folded");

  await tap("subagent-back");
  await wait({ key: "subagents" });
  await wait({ key: "subagents-" + queue.taskId, text: "Check the offline queue" });
  await turn.run("threads.taskCancel", { taskId: merge.taskId });
  await wait({ key: "subagents-" + merge.taskId, text: "Stopped" });
  await capture("subagents-listed");
  passed("The list showed one at work and one that ended, as it happened");

  await tap("subagents-" + queue.taskId);
  await tap("subagent-open-main");
  await wait({ key: "header-parent" });
  const main = await capture("subagent-in-the-main-view");
  assert.ok(main.some((e) => e.key === "header-parent" && e.label.endsWith("offline sync")));
  await tap("header-parent");
  await gone("header-parent");
  await wait({ text: "Checking the queue and the merge separately." });
  passed("Its breadcrumb led back to the thread it works for");

  await answer(turn, "waiting", "Waiting for the queue check.");
  await run("threads.wait", { threadId, timeoutSeconds: 15 });
  await capture("subagent-waited-on");
  await answer(queueTurn, "found", "Batch the queue's writes: src/queue.ts:42.");
  const woken = await nextTurn(threadId);
  await answer(woken, "sum", "Batching the queue's writes fixes it.");
  await wait({ text: "Batching the queue's writes fixes it." });
  await capture("subagents-reported-back");
  await tap("event-" + (await itemsOf(run, threadId, "notification"))[0] + "-" + queue.taskId);
  await wait({ key: "subagent-strip" });
  await tap("thread-details");
  await wait({ key: "details-subagent-" + queue.taskId });
  await capture("subagents-in-the-details");
  await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  passed("Its result came back to the thread, whose details list both");
}

const itemsOf = async (run, threadId, type) =>
  (await run("threads.get", { threadId })).projection.visibleTurnItems
    .map(({ item }) => item)
    .filter((item) => item.type === type)
    .map(({ id }) => id);

const subagentItems = (run, threadId) => itemsOf(run, threadId, "subagent");

const promptOf = async (run, threadId) => (await itemsOf(run, threadId, "user_message"))[0];
