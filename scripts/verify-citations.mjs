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

  await type(threadId, "Look at this:");
  await cite(saved, "citation");
  await tap("citation-save");
  await gone("citation-editor");
  const token = "composer-" + threadId + "-citation-0";
  await wait({ key: "composer-" + threadId, text: "Ship the queue first" });
  const drawn = (await capture("citation-in-composer")).find((e) => e.key === token);
  assert.ok(drawn, "The composer draws no citation");
  const [x, y, , h] = drawn.rect;
  const press = { x: x + 40, y: y + h / 2 };
  await input({ type: "move", ...press }, { type: "down", ...press }, { type: "up", ...press });
  await wait({ key: "citation-editor" });
  await input({ type: "type", text: "Who reviews it?", every: 0 });
  await capture("citation-comment");
  await tap("citation-save");
  await gone("citation-editor");
  await wait({ key: "composer-" + threadId, text: "Who reviews it?" });
  await capture("citation-commented");
  passed("Cited a passage in the composer's text, and commented on it from there");

  await cite(sent, "second-citation");
  await tap("citation-send");
  const { text } = await nextTurn(threadId);
  assert.match(text, /^Look at this: \[assistant-quote-1\] \[assistant-quote-2\]/);
  for (const said of [saved, "Who reviews it?", sent]) assert.ok(text.includes(said), text);
  assert.ok(!text.includes("un-citation:"), text);
  const read = JSON.stringify(await run("threads.read", { threadId }));
  assert.ok(read.includes(saved) && !read.includes("un-citation:"), read);
  await wait({ text: "Who reviews it?" });
  await capture("citation-sent");
  passed("Sending from a second citation took the first and the typed message along");
}
