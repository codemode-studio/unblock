import assert from "node:assert/strict";
import { createServer } from "node:http";

const PAGE = `<!doctype html><html lang="en"><head><title>Pricing</title><style>
body { font: 14px/20px system-ui, sans-serif; margin: 0; color: #17202b; background: #fff }
main { padding: 20px } h1 { font-size: 26px; line-height: 32px; margin: 0 0 4px }
.plans { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 16px 0 }
.plan { border: 1px solid #dfe5ea; border-radius: 10px; padding: 14px } strong { display: block; font-size: 24px; line-height: 34px }
button { width: 100%; border: 0; border-radius: 7px; padding: 9px; background: #1f6feb; color: #fff; font: inherit; margin-top: 10px }
</style></head><body><main><h1>Simple pricing</h1><p>Start free. Upgrade when your team needs it.</p>
<div class="plans"><section class="plan" id="free"><b>Free</b><strong>$0</strong>3 projects<button>Get started</button></section>
<section class="plan" id="team"><b>Team</b><strong>$12</strong>Unlimited projects<button onclick="document.title = 'Upgraded'"><span>Upgrade</span></button></section></div>
<p style="margin-top: 1400px" id="terms">Prices exclude tax.</p></main></body></html>`;

const until = async (what, holds) => {
  const deadline = Date.now() + 8_000;
  while (!(await holds())) {
    assert.ok(Date.now() < deadline, what);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
};

/** Comments on parts of a page beside a thread, as a person does, and sends them. */
export async function checkPageComments(tools) {
  const { run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, type, input, capture } = tools;
  let slow = false;
  const held = [];
  const server = createServer((request, response) => {
    if (request.url === "/slow.png") return held.push(response);
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(slow ? PAGE.replace("</main>", '<img src="/slow.png"></main>') : PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/pricing`;
  try {
    const { threadId } = await run("threads.create", {
      folder: repo,
      title: "Build the pricing page",
      modelSelection,
      accessMode: "auto-accept-edits",
    });
    const field = "composer-" + threadId;
    await tap(threadId);
    await wait({ key: field });
    const { tab } = await run("browser.open", { threadId, url, reveal: true });
    const surface = `browser-page-${threadId}-${tab.tabId}`;
    await wait({ key: "browser-comment" });
    const value = async (expression) =>
      (await run("browser.eval", { threadId, tabId: tab.tabId, expression })).value;
    const page = (await capture("page-comments")).find((e) => e.key === surface).rect;
    /** Where something of the page is in the window. */
    const at = async (selector, side = "center") => {
      const [density, ...rect] = await value(
        `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [devicePixelRatio, r.x, r.y, r.width, r.height]; })()`,
      );
      const [x, y, w, h] = rect.map((each) => (each * density) / unzoomed);
      // The pencil of a mark is at its corner.
      return side === "mark"
        ? { x: page[0] + x + w + 2, y: page[1] + y - 2 }
        : { x: page[0] + x + w / 2, y: page[1] + y + h / 2 };
    };
    const press = (where) =>
      input({ type: "move", ...where }, { type: "down", ...where }, { type: "up", ...where });
    const shows = () => value("!!globalThis.__unblockPoint");
    await until("The page never loaded", () => value("document.title === 'Pricing'"));
    const unzoomed = await value("devicePixelRatio");

    await type(threadId, "Two things:");
    await tap("browser-comment");
    await until("The page never let itself be pointed at", shows);
    await input({ type: "move", ...(await at("#team button")) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await capture("page-comments-pointing");
    await press(await at("#team button"));
    await wait({ key: "page-comment-editor" });
    await input({ type: "type", text: "Say “Try it free”", every: 0 });
    await capture("page-comments-editor");
    await tap("page-comment-save");
    await gone("page-comment-editor");
    await wait({ key: field, text: "Say “Try it free”" });
    assert.equal(await value("document.title"), "Pricing");
    passed("Pointing at a button puts a comment in the message and never presses the button");

    const upgrade = await at("#team button");
    slow = true;
    await tap("browser-reload");
    await until("The page never came back", () => held.length);
    await press(upgrade);
    await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
    await capture("page-comments-loading");
    slow = false;
    for (const response of held.splice(0)) response.end();
    await until("The page was never pointed at again", shows);
    assert.equal(await value("document.title"), "Pricing");
    passed("A press while the page loads again never reaches it");

    await press(await at("#free strong"));
    await wait({ key: "page-comment-editor" });
    await input({ type: "type", text: "Drop this", every: 0 });
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
    await gone("page-comment-editor");
    assert.ok(
      !(await capture("page-comments-cancelled")).some((e) => e.text?.includes("Drop this")),
    );
    await press(await at("h1"));
    await wait({ key: "page-comment-editor" });
    await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
    await gone("page-comment-editor");
    await wait({ key: field, text: "Simple pricing heading" });
    await capture("page-comments-two");
    passed("Escape drops a comment, and one without words names what it points at");

    await tap("browser-comment");
    await press(await at("h1", "mark"));
    await wait({ key: "page-comment-editor" });
    await input({ type: "type", text: "Bigger", every: 0 });
    await tap("page-comment-save");
    await gone("page-comment-editor");
    await wait({ key: field, text: "Bigger" });
    const drawn = (await capture("page-comments-marked")).find(
      (e) => e.key === field + "-citation-0",
    );
    assert.ok(drawn, "The composer draws no comment");
    const [x, y, , h] = drawn.rect;
    await press({ x: x + 40, y: y + h / 2 });
    await wait({ key: "citation-editor" });
    await capture("page-comments-from-composer");
    await input({ type: "type", text: " today", every: 0 });
    await tap("citation-save");
    await gone("citation-editor");
    await wait({ key: field, text: "Say “Try it free” today" });
    passed("A comment opens again from its mark on the page and from the message");

    await tap("browser-comment");
    const zoomIn = { name: "=", cmd: true };
    await input({ type: "key", ...zoomIn }, { type: "key-up", ...zoomIn });
    await until("The page never zoomed", () => value(`devicePixelRatio > ${unzoomed}`));
    await value("document.querySelector('#terms').scrollIntoView()");
    await press(await at("#terms"));
    await wait({ key: "page-comment-editor" });
    const zoomed = await capture("page-comments-zoomed");
    const [, top, , height] = zoomed.find((e) => e.key === "page-comment-editor").rect;
    const line = await at("#terms");
    const apart = Math.min(Math.abs(top - line.y), Math.abs(top + height - line.y));
    assert.ok(apart < 40, `The box is ${apart} px from the text it is about`);
    await tap("page-comment-send");
    const agent = await nextTurn(threadId);
    const { text, attachments } = agent;
    assert.match(text, /^Two things: \[page-note-1\] \[page-note-2\] \[page-note-3\]/);
    const notes = JSON.parse(
      text.slice(text.indexOf("\n[\n"), text.lastIndexOf("\n</page_notes>")),
    );
    const heard = notes.map(({ name, comment, selector, url: from }) => [
      name,
      comment,
      selector,
      from,
    ]);
    assert.deepEqual(heard, [
      ["Upgrade button", "Say “Try it free” today", "#team > button", url],
      // The caret was left behind the comment edited last.
      ["Prices exclude tax.", undefined, "#terms", url],
      ["Simple pricing heading", "Bigger", "h1", url],
    ]);
    // An empty picture of this size takes a few hundred bytes.
    const drawnFiles = attachments.filter(({ sha256, sizeBytes }) => sha256 && sizeBytes > 1_500);
    const pictures = drawnFiles.map(({ name }) => name);
    assert.deepEqual(pictures.toSorted(), notes.map(({ picture }) => picture).toSorted());
    await until("The marks stayed on the page", async () => !(await shows()));
    await finish(agent, "done", "Done.");
    await wait({ text: "Worked for" });
    for (const { name } of notes) await wait({ text: name });
    await capture("page-comments-sent");
    passed(
      "Send from a zoomed page took every comment and its picture along, and cleared the page",
    );
    await tap("browser-zoom");
    await until("The page stayed zoomed", () => value(`devicePixelRatio === ${unzoomed}`));
    return { url };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
