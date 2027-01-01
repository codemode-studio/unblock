import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const CLAUDE = join(import.meta.dirname, "../apps/cli/test/fixtures/fake-claude-tasks/claude");

function topOf(shown, wanted) {
  const [[field, value]] = Object.entries(wanted);
  const found = shown.find((each) => each[field] === value);
  assert.ok(found, value + " is not in the window");
  return found.rect[1];
}

const answers = (run) => async (turn, itemId, text) => {
  await run("scripted.text", { turn: turn.turn, itemId, text, completed: true });
  await run("scripted.complete", { turn: turn.turn });
};

/** Follows two tasks an agent delegates, beside their thread and in its place, as a person does. */
export async function checkSubagents(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, input, capture } = tools;
  const over = (key) => input({ type: "move", key });
  const answer = answers(run);
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Speed up offline sync",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await run("threads.send", { threadId, text: "Split this up and check both halves" });
  const turn = await nextTurn(threadId);
  const delegate = (title, task, isolation) =>
    turn.run("threads.delegate", { title, task, isolation });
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
    "worktree",
  );
  const queueTurn = await nextTurn(queue.childThreadId);
  const mergeTurn = await nextTurn(merge.childThreadId);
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
  const nested = await queueTurn.run("threads.delegate", {
    title: "Profile the writes",
    task: "Time each write.",
  });
  await nextTurn(nested.childThreadId);
  await wait({ key: "subagents-" + nested.taskId, text: "Profile the writes" });
  await over("subagents-" + nested.taskId);
  await capture("subagents-nested");
  await tap("subagents-" + nested.taskId + "-stop");
  await wait({ key: "subagents-" + nested.taskId, text: "Stopped" });
  await capture("subagents-listed");
  passed("A subagent of a subagent showed under it at once, and Stop ended it alone");

  appendFileSync(join(mergeTurn.cwd, "README.md"), "\nMerged only in this worktree.\n");
  await tap("subagents-" + merge.taskId);
  await run("scripted.text", {
    turn: mergeTurn.turn,
    itemId: "spec",
    text: "[The spec](" + join(mergeTurn.cwd, "README.md") + ") covers it.",
    completed: true,
  });
  await wait({ text: "The spec" });
  const linked = await capture("subagent-in-its-worktree");
  const [x, y, , height] = linked.find(({ text }) => text === "The spec").rect;
  await input({ type: "tap", x: x + 8, y: y + height / 2 });
  await wait({ text: "Merged only in this worktree." });
  await capture("subagent-file-from-its-worktree");
  await tap("panel-tab-subagents");
  await tap("subagent-strip-stop");
  await gone("subagent-strip-stop");
  await capture("subagent-stopped");
  await tap("subagent-back");
  await wait({ key: "subagents-" + merge.taskId, text: "Stopped" });
  passed("A subagent's link opened the file of its own worktree, and its line stopped it");

  await tap("subagents-" + queue.taskId);
  await tap("subagent-open-main");
  await wait({ key: "header-parent" });
  const main = await capture("subagent-in-the-main-view");
  assert.ok(main.some((e) => e.key === "header-parent" && e.label.endsWith("offline sync")));
  await tap("header-parent");
  await gone("header-parent");
  await wait({ text: "Checking the queue and the merge separately." });
  passed("Its breadcrumb led back to the thread it works for");

  const spec = await delegate("Read the spec", "List what the spec says about merges.");
  const specTurn = await nextTurn(spec.childThreadId);
  await wait({ text: "Waiting on 2 subagents" });
  await answer(turn, "waiting", "Waiting for both checks.");
  await run("threads.wait", { threadId, timeoutSeconds: 15 });
  await wait({ key: "background-work", text: "Waiting on 2 subagents" });
  const specRow = "subagent-" + (await subagentItems(run, threadId)).at(-1);
  await wait({ key: specRow + "-stop" });
  const waiting = await capture("subagents-waited-on");
  const top = (found) => waiting.find(found).rect[1];
  const said = top(({ text }) => text === "Waiting for both checks.");
  assert.ok(said < top(({ key }) => key === queueRow));
  assert.ok(top(({ key }) => key === queueRow) < top(({ key }) => key === specRow));
  passed("The island says what the thread waits on, over a row with Stop for each subagent");
  await answer(queueTurn, "found", "Batch the queue's writes: src/queue.ts:42.");
  const woken = await nextTurn(threadId);
  await answer(woken, "sum", "Batching the queue's writes fixes it.");
  await wait({ text: "Batching the queue's writes fixes it." });
  await wait({ key: "background-work", text: "Waiting on 1 subagent" });
  await capture("subagent-reported-back-first");
  passed("The first subagent to finish woke its thread while the other was still at work");

  await answer(specTurn, "read", "The last write wins.");
  const again = await nextTurn(threadId);
  await answer(again, "both", "The spec agrees with the merge.");
  await wait({ text: "The spec agrees with the merge." });
  await gone("background-work");
  await capture("subagents-reported-back");
  await tap("event-" + (await itemsOf(run, threadId, "notification"))[0] + "-" + queue.taskId);
  await wait({ key: "subagent-strip" });
  await tap("thread-details");
  await wait({ key: "details-subagent-" + queue.taskId });
  await capture("subagents-in-the-details");
  await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  passed("Its result came back to the thread, whose details list both");

  await tap("subagent-back");
  await wait({ key: "subagents-" + queue.taskId });
  await run("threads.rollback", { threadId, turn: 0, restoreFiles: false });
  await gone("subagents-" + queue.taskId);
  await wait({ text: "No subagents yet" });
  await capture("subagents-rewound");
  passed("Rewinding the thread took the subagents of the undone turns off the list");

  await checkOneFromBefore(tools);
  await checkOneClaudeRuns(tools);
  await checkAWaitOnACommand(tools);
}

/** A thread that waits on a command still looks at work, and its open island folds as it wakes. */
async function checkAWaitOnACommand(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, capture } = tools;
  const answer = answers(run);
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Check the offline queue",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await run("threads.send", { threadId, text: "Run the checks" });
  const turn = await nextTurn(threadId);
  const suite = { taskId: "suite", kind: "command", command: "cd repo; vp run check > check.log" };
  const waitOn = async (each, task) => {
    await run("scripted.background", { turn: each.turn, tasks: [task] });
    await each.run("threads.awaitBackground", { taskIds: [task.taskId] });
  };
  await waitOn(turn, { ...suite, description: "Run the full check" });
  await answer(turn, "started", "I'll report the result when it finishes.");
  await tap(threadId);
  await wait({ key: "background-work", text: "Run the full check" });
  await wait({ key: "island-spinner" });
  const waiting = await capture("command-waited-on");
  assert.ok(!waiting.some(({ text }) => text?.includes("vp run check")));
  passed("The island names the command a thread waits on and keeps its text in the card");

  await tap("island-toggle");
  await wait({ key: "island-body" });
  await capture("command-waited-on-open");
  await run("threads.send", { threadId, text: "How far is it?" });
  const next = await nextTurn(threadId);
  await wait({ key: "working-pill" });
  await gone("island-body");
  await waitOn(next, suite);
  await answer(next, "far", "Halfway.");
  await wait({ key: "background-work", text: "Waiting on 1 command" });
  const back = await capture("command-nobody-described");
  assert.ok(!back.some(({ key }) => key === "island-body"));
  passed(
    "The open island folded as its state changed and stayed so, counting what nobody described",
  );
}

/**
 * A subagent at work since before the history its thread opens with stays in reach at the end, then
 * goes back to where it started.
 */
async function checkOneFromBefore(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, input, capture } = tools;
  const answer = answers(run);
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Batch the writes",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  const ask = async (text) => {
    await run("threads.send", { threadId, text });
    return nextTurn(threadId);
  };
  const first = await ask("Audit the merge while we talk");
  const audit = await first.run("threads.delegate", {
    title: "Audit the merge",
    task: "Compare every merge with the spec.",
  });
  await nextTurn(audit.childThreadId);
  await answer(first, "begun", "An audit runs beside this.");
  const [item] = await subagentItems(run, threadId);
  for (let at = 1; at <= 14; at++)
    await answer(await ask("Question " + at), "a" + at, "Reply " + at);
  await tap(threadId);
  await wait({ text: "Reply 14" });
  await wait({ key: "background-work", text: "Waiting on 1 subagent" });
  const row = "subagent-" + audit.taskId;
  await wait({ key: row + "-stop" });
  const waiting = await capture("subagent-from-before");
  assert.ok(!waiting.some(({ text }) => text === "Question 1"));
  assert.ok(topOf(waiting, { text: "Reply 14" }) < topOf(waiting, { key: row }));
  passed("A subagent from before the loaded history has its row at the end of its thread");

  await tap(row + "-stop");
  await gone(row);
  await gone("background-work");
  const [x, y] = waiting.find(({ text }) => text === "Reply 14").rect;
  const up = () => input({ type: "wheel", x, y, dx: 0, dy: 400_000, precise: true });
  await up();
  await wait({ text: "Reply 4" });
  await up();
  await wait({ key: "subagent-" + item });
  const stopped = await capture("subagent-from-before-stopped");
  const place = topOf(stopped, { key: "subagent-" + item });
  assert.ok(topOf(stopped, { text: "Audit the merge while we talk" }) < place);
  assert.ok(place < topOf(stopped, { text: "Question 1" }));
  passed("Once it stopped, it was back where it started");
}

/** A subagent Claude Code runs itself takes no messages, and still says what it is and stops. */
async function checkOneClaudeRuns({ run, passed, repo, wait, gone, tap, capture }) {
  await run("settings.set", { id: "agent-claude.program", value: CLAUDE });
  await run("agent-claude.refresh");
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Tidy the parser",
    modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-4-6" },
    accessMode: "full-access",
  });
  await run("threads.send", { threadId, text: "Ask a subagent" });
  await tap(threadId);
  await wait({ text: "Audit the parser" });
  const [item] = await subagentItems(run, threadId);
  await tap("subagent-" + item);
  await wait({ text: "Runs on its own" });
  await capture("subagent-claude-runs");
  await tap("subagent-back");
  await wait({ text: "Check the lexer" });
  await capture("subagents-claude-nested");
  await tap("subagent-" + item);
  await wait({ text: "Runs on its own" });
  await tap("subagent-open-main");
  await wait({ key: "subagent-bar-parent" });
  await capture("subagent-claude-runs-in-the-main-view");
  await tap("subagent-bar-stop");
  await gone("subagent-bar-stop");
  await tap("subagent-bar-parent");
  await wait({ text: "The audit was stopped." });
  await capture("subagent-claude-stopped");
  passed(
    "A subagent Claude runs said so, listed the one it started under it, stopped alone and led back to its parent",
  );
}

const itemsOf = async (run, threadId, type) =>
  (await run("threads.get", { threadId })).projection.visibleTurnItems
    .map(({ item }) => item)
    .filter((item) => item.type === type)
    .map(({ id }) => id);

const subagentItems = (run, threadId) => itemsOf(run, threadId, "subagent");

const promptOf = async (run, threadId) => (await itemsOf(run, threadId, "user_message"))[0];
