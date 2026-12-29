import assert from "node:assert/strict";

/** Cites two passages of an answer, one saved and one sent, as a person does. */
export async function checkCitations(tools) {
  const { run, nextTurn, passed, modelSelection, repo, wait, gone, tap, type, input, capture } =
    tools;
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Plan the sync release",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  const saved = "Ship the queue first, since every other change reads from it.";
  const sent = "Conflicts can wait for the second release.";
  await wait({ key: threadId });
  await capture("citation-thread");
  await tap(threadId);
  await wait({ key: "composer-" + threadId });
  await run("threads.send", { threadId, text: "What ships first?" });
  const first = await nextTurn(threadId);
  await run("scripted.text", {
    turn: first.turn,
    itemId: "order",
    text: saved + "\n\n" + sent,
    completed: true,
  });
  await run("scripted.complete", { turn: first.turn });
  await wait({ text: "Worked for" });

  const cite = async (passage, label) => {
    await wait({ text: passage });
    const { rect } = (await capture(label + "-answer")).find((e) => e.text === passage);
    const [x, y, , h] = rect;
    const at = y + h / 2;
    await input({ type: "move", x: x + 1, y: at }, { type: "down", x: x + 1, y: at });
    await input({ type: "move", x: x + 700, y: at });
    await input({ type: "up", x: x + 700, y: at });
    await wait({ key: "passage-toolbar" });
    await capture(label + "-toolbar");
    await tap("cite");
    await wait({ key: "citation-editor" });
  };

  await type(threadId, "Then write the notes.");
  await cite(saved, "citation");
  await input({ type: "type", text: "Who reviews it?", every: 0 });
  await capture("citation-comment");
  await tap("citation-save");
  await gone("citation-editor");
  await wait({ key: "citation-0" });
  await capture("citation-in-composer");
  passed("Cited a passage with a comment, and it waits in the composer");

  await cite(sent, "second-citation");
  await tap("citation-send");
  const { text } = await nextTurn(threadId);
  assert.equal(
    text,
    ["> " + saved, "Who reviews it?", "> " + sent, "Then write the notes."].join("\n\n"),
  );
  await gone("citation-0");
  await capture("citation-sent");
  passed("Sending from a second citation took the first and the typed message along");
}
