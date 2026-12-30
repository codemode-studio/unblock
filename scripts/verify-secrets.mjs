import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const ASKED = "sk_test_51Nx8QeR2pT0yVh3uAbC";
const PASTED = "ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

/** Answers an agent that asks for a key, and pastes another into a message, as a person does. */
export async function checkSecrets(tools) {
  const { run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, type, input, capture } = tools;
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Check billing",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  const field = "composer-" + threadId;
  await tap(threadId);
  await wait({ key: field });
  await run("threads.send", { threadId, text: "Check that billing works" });
  const agent = await nextTurn(threadId);
  const ask = (name) =>
    agent.run("threads.requestSecret", {
      name,
      reason: "To place a test order.",
      url: "https://dashboard.stripe.com/apikeys",
    });

  const asked = ask("STRIPE_SECRET_KEY");
  await wait({ key: "secret-field" });
  await capture("secret-asked");
  await type(threadId, "Still my message");
  await wait({ key: field, text: "Still my message" });
  await tap("secret-field");
  await input({ type: "type", text: ASKED, every: 0 });
  const covered = await capture("secret-typed");
  assert.ok(!covered.some(({ text }) => text?.includes(ASKED)), "The key can be read");
  await tap("secret-save");
  const { status, file } = await asked;
  assert.equal(status, "saved");
  assert.equal(readFileSync(file, "utf8"), ASKED);
  await gone("secret-field");
  passed("The agent asks for a key in the island and gets it in a file, and the draft stays");

  const again = ask("STRIPE_WEBHOOK_SECRET");
  await wait({ text: "STRIPE_WEBHOOK_SECRET" });
  // The island still slides in, and a press misses what moves.
  await capture("secret-asked-again");
  await tap("secret-decline");
  assert.equal((await again).status, "declined");
  await finish(agent, "done", "The order went through.");
  await wait({ text: "Worked for" });
  await capture("secret-answered");
  passed("Declining tells the agent so");

  await tap(field);
  await input(
    { type: "key", name: "End" },
    { type: "key-up", name: "End" },
    { type: "paste", text: PASTED },
  );
  await wait({ key: field, text: "GITHUB_TOKEN" });
  await wait({ text: "Key kept out of the message" });
  const drawn = await capture("secret-pasted");
  assert.ok(!drawn.some(({ text }) => text?.includes(PASTED)), "The key is in the message");
  await tap("secret-as-text");
  await wait({ key: field, text: PASTED });
  await input({ type: "key", name: "z", cmd: true }, { type: "key-up", name: "z", cmd: true });
  await wait({ key: field, text: "GITHUB_TOKEN" });
  await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
  const sent = await nextTurn(threadId);
  assert.match(sent.text, /^Still my message \[secret GITHUB_TOKEN\]\s*\n\n<secrets>/);
  assert.ok(!sent.text.includes(PASTED), sent.text);
  const [given] = JSON.parse(sent.text.split("\n").at(-2));
  assert.equal(basename(given.file), "GITHUB_TOKEN");
  assert.equal(readFileSync(given.file, "utf8"), PASTED);
  await finish(sent, "used", `I used ${PASTED}.`);
  await wait({ text: "I used [secret]." });
  await capture("secret-sent");
  const read = JSON.stringify(await run("threads.read", { threadId, view: "activity" }));
  assert.ok(!read.includes(PASTED) && !read.includes(ASKED), read);
  passed("A pasted key stays out of the message and out of what the agent says");

  await tap("new-thread");
  await wait({ key: "composer-new" });
  await tap("composer-new");
  await input(
    { type: "type", text: "Deploy with ", every: 0 },
    { type: "paste", text: PASTED },
    { type: "key", name: "Enter" },
    { type: "key-up", name: "Enter" },
  );
  const first = await nextTurn();
  assert.match(first.text, /^Deploy with \[secret GITHUB_TOKEN\]\s*\n\n<secrets>/);
  assert.ok(!first.text.includes(PASTED), first.text);
  await finish(first, "deployed", "Deployed.");
  await wait({ text: "Deployed." });
  await capture("secret-new-thread");
  passed("A new thread sent right after pasting a key starts with the key's name in its message");
}
