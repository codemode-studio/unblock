import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const sideChatsOf = async (run, threadId) =>
  (await run("threads.list", { sideChatsOf: threadId })).threads;

/** Asks about a working thread beside it, and brings the answer back, as a person does. */
export async function checkSideChats(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, type, input, capture } =
    tools;
  const answer = async (turn, itemId, text) => {
    await run("scripted.text", { turn: turn.turn, itemId, text, completed: true });
    await run("scripted.complete", { turn: turn.turn });
  };
  const { threadId, agentFolder } = await run("threads.create", {
    folder: repo,
    title: "Speed up thread reads",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await run("threads.send", { threadId, text: "Read the slowest query first" });
  const first = await nextTurn(threadId);
  writeFileSync(join(agentFolder, "plan.md"), "# Plan\n");
  await answer(
    first,
    "plan",
    "The slowest query reads every message.\n\nAn index on the thread and its position would let it stop early.",
  );
  await run("threads.wait", { threadId, timeoutSeconds: 15 });
  await capture("side-chat-thread");
  await tap(threadId);
  await wait({ text: "An index on the thread and its position would let it stop early." });
  await run("threads.send", { threadId, text: "Add that index" });
  const working = await nextTurn(threadId);
  await run("scripted.text", {
    turn: working.turn,
    itemId: "adding",
    text: "Adding the index now.",
    completed: true,
  });
  await wait({ text: "Adding the index now." });

  await type(threadId, "/btw Which position does it use?");
  await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
  const asked = await nextTurn();
  const [chat, ...others] = await sideChatsOf(run, threadId);
  assert.equal(others.length, 0);
  assert.equal(asked.threadId, chat.threadId);
  assert.ok(asked.text.endsWith("Which position does it use?"));
  assert.equal(asked.cwd, working.cwd);
  assert.equal(asked.accessMode, "auto-accept-edits");
  await answer(asked, "position", "The one each item gets when it is first written.");
  await wait({ text: "The one each item gets when it is first written." });
  const both = await capture("side-chat-beside-working-thread");
  assert.ok(both.some((e) => e.text === "Adding the index now."));
  assert.ok(!both.some((e) => e.key === chat.threadId), "a side chat has no row in the sidebar");
  passed("A question opened a side chat beside a working thread, which kept working");

  const itemId = await answerItem(run, chat.threadId);
  await input({ type: "move", key: "side/assistant-msg-" + itemId });
  await tap("side/add-to-chat-" + itemId);
  await wait({ key: "composer-reply-bar", text: "From side chat" });
  await capture("side-chat-answer-brought-back");
  await tap("composer-reply-dismiss");
  await gone("composer-reply-bar");
  passed("Its answer went into the thread's composer without being sent");

  await tap("panel-new");
  await tap("surface-comment");
  await wait({ key: "side/model" });
  await capture("side-chat-empty");
  const opened = (await capture("side-chat-tabs"))
    .map((e) => e.key)
    .findLast((key) => key?.startsWith("panel-close-side-chat-"));
  await tap(opened);
  await gone(opened);
  assert.equal((await sideChatsOf(run, threadId)).length, 1);
  passed("Closing a side chat nobody wrote in deleted it");

  await answer(working, "added", "Added it.");
  await run("threads.wait", { threadId, timeoutSeconds: 15 });
  await tap("thread-details");
  await wait({ key: "side-chat-" + chat.threadId });
  await capture("side-chats-listed-by-their-thread");
  await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  await tap("thread-options");
  await tap("options-delete");
  await wait({ key: "delete-warning", text: "This deletes the thread with its side chat" });
  await capture("side-chat-deleted-with-its-thread");
  await tap("delete-anyway");
  await wait({ key: "composer-new" });
  for (const id of [threadId, chat.threadId])
    assert.equal((await run("threads.exists", { threadId: id })).exists, false);
  passed("Deleting the thread said it takes its side chat along, and did");
}

/** The id the window draws the thread's last answer under. */
async function answerItem(run, threadId) {
  const { projection } = await run("threads.get", { threadId });
  return projection.visibleTurnItems.findLast(({ item }) => item.type === "assistant_message").item
    .id;
}
