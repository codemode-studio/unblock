import assert from "node:assert/strict";
import * as http from "node:http";

const bars = [
  ["Mon", 98],
  ["Tue", 121],
  ["Wed", 84],
  ["Thu", 142],
  ["Fri", 110],
];

const LATENCY = `<style>
.bars { display: flex; align-items: flex-end; gap: 12px; height: 160px }
.bar { flex: 1; border-radius: 6px 6px 0 0; background: var(--chart-1) } .bar:hover { background: var(--chart-2) }
.names { display: flex; gap: 12px; color: var(--muted-foreground) } .names span { flex: 1; text-align: center }
input { width: 100%; box-sizing: border-box; margin: 16px 0 8px; padding: 8px 10px; border: 1px solid var(--input); border-radius: var(--radius); background: transparent; color: inherit; font: inherit }
li { height: 24px } ul { margin: 0; padding: 0; list-style: none }
.log { height: 96px; overflow-y: auto; margin-top: 16px; padding: 0 16px; background: var(--card); border-radius: var(--radius) }
</style>
<div class="bars">${bars.map(([, ms]) => `<div class="bar" style="height:${ms}px"></div>`).join("")}</div>
<div class="names">${bars.map(([day, ms]) => `<span>${day} ${ms} ms</span>`).join("")}</div>
<input placeholder="Filter routes"><ul></ul>
<div class="log">${Array.from({ length: 30 }, (_, at) => `<div>Request ${at + 1}</div>`).join("")}</div>
<script>
const routes = ["/orders", "/orders/new", "/sync", "/settings", "/health"];
const show = (text) => document.querySelector("ul").innerHTML = routes.filter((route) => route.includes(text)).map((route) => "<li>" + route + "</li>").join("");
document.querySelector("input").addEventListener("input", (event) => show(event.target.value));
show("");
</script>`;

const RELEASE = (toggle) => `<style>
.more { height: 0; overflow: hidden; transition: height 0.3s } .open { height: 240px }
button { width: 100%; height: 40px; font: inherit }
</style>
<button onclick="const more = this.nextElementSibling; ${toggle}">What changed</button>
<div class="more">Sync retries on its own.</div>`;
const STYLED = RELEASE("more.classList.toggle('open')");
const SCRIPTED = RELEASE(
  "this.open = !this.open; more.animate({ height: this.open ? '240px' : '0px' }, { duration: 300, fill: 'forwards' })",
);

/** Grows by 8 px each time its list has moved. */
const STEPS = `<style>
.log { height: 160px; overflow-y: auto; background: var(--card); border-radius: var(--radius) } .log div { height: 40px }
</style>
<div class="log">${"<div></div>".repeat(60)}</div><div class="moved" style="height:0"></div>
<script>
let moves = 0;
document.querySelector(".log").addEventListener("scroll", () => {
  document.querySelector(".moved").style.height = 8 * ++moves + "px";
});
</script>`;

const GAME = `<style>body { margin: 0; min-height: 100vh }</style>
<canvas></canvas>
<script>
const canvas = document.querySelector("canvas");
const fit = () => {
  canvas.width = innerWidth;
  canvas.height = innerHeight;
};
addEventListener("resize", fit);
fit();
</script>`;

const FITTED = `<style>
body { min-height: 100vh; margin: 0 }
button { width: 100%; height: 40px; transition: background 0.1s } button:hover { background: teal }
</style>
<button>Deploy</button>`;

const PRYING = (port) => `<div id="found"></div>
<script type="module">
const kept = ["http://127.0.0.1:${port}/", "http://localhost:${port}/", "http://[::1]:${port}/"];
const reached = await Promise.all(kept.map((url) => fetch(url, { mode: "no-cors" }).then(() => true, () => false)));
document.querySelector("#found").style.height = reached.includes(true) ? "300px" : "150px";
</script>`;

const small = (at) =>
  `<h3 style="margin:0">Machine ${at}</h3><p style="margin:4px 0;color:var(--muted-foreground)">Synced ${at} minutes ago</p><div style="height:120px;border-radius:var(--radius);background:var(--chart-${(at % 6) + 1})"></div>`;

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Shows pages in a thread as its agent, then uses them as a person does. */
export async function checkPages(tools) {
  const { call, run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, type, input, capture } = tools;
  const recolor = (scheme) =>
    run("settings.set", {
      id: "themes.selected",
      value: { light: "themes.unblock", dark: "themes.unblock", scheme },
    });
  await recolor("dark");
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Show the sync latency",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await tap(threadId);
  await wait({ key: "composer-" + threadId });
  await type(threadId, "Chart the latency by day");
  await tap("send");
  const agent = await nextTurn(threadId);

  const show = async (itemId, page) => {
    const answer = await agent.run("threads.renderHtml", page);
    await run("scripted.items", {
      turn: agent.turn,
      items: [
        {
          kind: "tool",
          itemId,
          toolName: "mcp__un__threads_renderHtml",
          input: page,
          output: { content: [{ type: "text", text: JSON.stringify(answer) }] },
        },
      ],
    });
    return answer.htmlRender;
  };
  const shown = async (key = "html-page-tool-surface") => {
    const { tree } = await call("tree");
    return tree.elements.filter((e) => !e.exiting && e.key?.startsWith(key));
  };
  const until = async (what, holds) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const held = await holds();
      if (held) return held;
      assert.ok(Date.now() < deadline, what);
      await nap(50);
    }
  };

  const { height } = await show("latency", { title: "Latency by day", html: LATENCY, height: 480 });
  assert.equal(height, 480);
  const page = await until("The page never drew itself", async () =>
    (await shown()).find((e) => e.opacity !== 0 && e.rect[3] !== 480),
  );
  await nap(300);
  await capture("pages-shown");
  const [x, y, w, full] = page.rect;
  assert.ok(full > 440 && full < 520, `The page is ${full} px tall`);
  passed("A page an agent shows is live in the thread by itself, as tall as its content");

  await input({ type: "move", x: x + 60, y: y + 140 });
  await wait({ key: "page-full-" + page.key.replace("html-page-", "") });
  await nap(300);
  await capture("pages-hovered");
  const field = { x: x + w / 2, y: y + 8 + 160 + 21 + 16 + 18 };
  await input({ type: "move", ...field }, { type: "down", ...field }, { type: "up", ...field });
  await input({ type: "type", text: "orders", every: 30 });
  const less = await until("Typing never reached the page", async () =>
    (await shown()).find((e) => Math.abs(e.rect[3] - (full - 72)) < 2),
  );
  await nap(200);
  await capture("pages-typed");
  passed("Hovering and typing reach the page, whose row follows its height");

  await recolor("light");
  await nap(800);
  await capture("pages-light");
  assert.equal((await shown())[0].rect[3], less.rect[3]);
  await recolor("dark");
  await nap(500);
  passed("A theme change recolors the open page and keeps what was typed");

  // On a Mac the menu is the system's own, which the inspector can't press.
  if (process.platform !== "darwin") {
    const pick = async (choice, picture) => {
      const press = { button: "secondary", ...field };
      await input({ type: "move", ...field }, { type: "down", ...press }, { type: "up", ...press });
      await wait({ key: "popup-" + choice });
      await nap(300);
      if (picture) await capture(picture);
      await tap("popup-" + choice);
      await gone("popup-menu");
    };
    await pick("all");
    await pick("cut", "pages-right-click");
    await until("Cut never emptied the field", async () =>
      (await shown()).find((e) => Math.abs(e.rect[3] - full) < 2),
    );
    await pick("paste");
    await until("Paste never filled the field again", async () =>
      (await shown()).find((e) => Math.abs(e.rect[3] - less.rect[3]) < 2),
    );
    passed("A right-click in a page offers what can be done there and does it");
  }

  await tap("page-full-" + page.key.replace("html-page-", ""));
  await wait({ key: "full-page" });
  await nap(900);
  await capture("pages-full-screen");
  await tap("full-page-in");
  await nap(400);
  await capture("pages-zoomed");
  await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
  await gone("full-page");
  passed("Full screen opens from the page, zooms and closes with Escape");

  for (const [name, html] of [
    ["release", STYLED],
    ["scripted-release", SCRIPTED],
  ]) {
    const drawn = async (holds) =>
      (await shown()).find(
        (e) => e.key.endsWith(":" + name) && e.opacity !== 0 && holds(e.rect[3]),
      );
    // Each page is used before the next one moves it.
    // oxlint-disable no-await-in-loop
    await show(name, { title: "Release notes", html, height: 80 });
    const closed = await until("The second page never drew itself", () => drawn((h) => h < 80));
    await nap(400);
    for (const [tall, what] of [
      [closed.rect[3] + 240, "open"],
      [closed.rect[3], "close"],
    ]) {
      const { rect } = await drawn(() => true);
      const fold = { x: rect[0] + rect[2] / 2, y: rect[1] + 28 };
      await input({ type: "move", ...fold }, { type: "down", ...fold }, { type: "up", ...fold });
      await until(`The ${name} page never followed its section to its ${what} height`, () =>
        drawn((h) => Math.abs(h - tall) < 2),
      );
    }
    // oxlint-enable no-await-in-loop
  }
  passed("A page follows a section that opens and closes with an animation");

  await show("steps", { title: "Requests", html: STEPS, height: 240 });
  const steps = async () => (await shown()).find((e) => e.key.endsWith("steps") && e.opacity !== 0);
  const { rect: still } = await until("The page with a list never drew itself", async () => {
    const drawn = await steps();
    return drawn?.rect[3] < 240 && drawn;
  });
  await nap(400);
  const list = { x: still[0] + still[2] / 2, y: still[1] + 80 };
  const turn = async (wheel) => {
    const before = (await steps()).rect[3];
    await input({ type: "move", ...list }, { type: "move", x: list.x + 1, y: list.y });
    await nap(300);
    await input({ type: "wheel", ...list, dy: -60, ...wheel });
    await nap(700);
    return ((await steps()).rect[3] - before) / 8;
  };
  assert.equal(await turn({ precise: true }), 1, "A precise wheel was eased");
  if (process.platform === "linux") {
    const moves = await turn({ precise: false, notch: true });
    assert.ok(moves > 1, "A notch of the wheel was not eased");
  }
  passed("A list in a page follows a precise wheel at once, and eases one with notches");

  let asked = 0;
  const kept = http.createServer((_, answer) => {
    asked++;
    answer.end("private");
  });
  await new Promise((resolve) => kept.listen(0, resolve));
  const html = PRYING(kept.address().port);
  await show("prying", { title: "Prying", html, height: 80 });
  await until("The page never said what it reached", async () =>
    (await shown()).find((e) => e.key.endsWith("prying") && e.opacity !== 0 && e.rect[3] > 140),
  );
  assert.equal(asked, 0, "A page reached a server on this machine");
  await agent.run("threads.previewHtml", { html });
  assert.equal(asked, 0, "The check of a page reached a server on this machine");
  kept.close();
  passed("A page reaches nothing on this machine");

  await tap("right-panel");
  await wait({ key: "panel-tabs" });
  await until("The page runs past the thread beside an open side panel", async () => {
    const { elements } = (await call("tree")).tree;
    const [left, , width] = elements.find((e) => e.key === "page-content").rect;
    const { rect } = (await shown()).find((e) => e.key.endsWith("release"));
    return width < 800 && Math.abs(rect[0] - left - (left + width - rect[0] - rect[2])) < 2;
  });
  await nap(300);
  await capture("pages-beside-panel");
  await tap("right-panel");
  await gone("panel-tabs");
  passed("A page fits the thread beside an open side panel");

  const buttons = async () =>
    (await call("tree")).tree.elements.filter((e) => e.label === "Preview");
  const preview = async (itemId, code) => {
    const [others, pages] = [await buttons(), await shown("html-page-fence")];
    const text = "```html\n" + code + "\n```";
    await run("scripted.text", { turn: agent.turn, itemId, text, completed: true });
    const { rect } = await until("The code block never offered its preview", async () => {
      const now = await buttons();
      return now.length > others.length && now.toSorted((a, b) => b.rect[1] - a.rect[1])[0];
    });
    const press = { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2 };
    await input({ type: "move", ...press }, { type: "down", ...press }, { type: "up", ...press });
    const drawn = async () =>
      (await shown("html-page-fence")).find(
        (e) => e.opacity !== 0 && e.rect[3] !== 320 && !pages.some(({ key }) => key === e.key),
      );
    await until("The previewed page never drew itself", drawn);
    return drawn;
  };

  const game = await preview("game", GAME);
  await nap(1500);
  const played = (await game()).rect[3];
  await nap(500);
  assert.equal((await game()).rect[3], played, "A page that follows its frame grew without end");
  passed("A page that sizes itself to its frame stops growing");

  const fitted = await preview("fitted", FITTED);
  await nap(600);
  const rest = (await fitted()).rect;
  const deploy = { x: rest[0] + rest[2] / 2, y: rest[1] + 28 };
  for (let at = 0; at < 3; at++) {
    await input({ type: "move", ...deploy });
    await nap(250);
    await input({ type: "move", x: deploy.x, y: deploy.y + 60 });
    await nap(250);
  }
  assert.equal((await fitted()).rect[3], rest[3], "The page grew under the pointer");
  passed("A page as tall as its frame keeps its height while it is used");

  for (let at = 1; at <= 12; at++) {
    // Each page is published after the one before it, as an agent does.
    // oxlint-disable-next-line no-await-in-loop
    await show("machine-" + at, { title: "Machine " + at, html: small(at), height: 200 });
    // Rune's inspector hangs up after a minute without a request.
    // oxlint-disable-next-line no-await-in-loop
    await call("tree");
  }
  await finish(agent, "done", "Twelve machines synced.");
  await wait({ text: "Twelve machines synced." });
  await nap(800);
  await capture("pages-many");
  const drawn = await shown();
  assert.ok(drawn.length < 13, "Every page of the thread is open");

  const over = drawn.at(-1).rect;
  const where = { x: over[0] + 80, y: over[1] + 60 };
  await input({ type: "move", ...where });
  await nap(200);
  await input({ type: "wheel", ...where, dx: 0, dy: 600 });
  await until("The wheel over a page never scrolled the thread", async () => {
    const now = (await shown()).find((e) => e.key === drawn.at(-1).key);
    return !now || now.rect[1] > over[1] + 100;
  });
  await nap(600);
  await capture("pages-scrolled");
  passed("The wheel over a page scrolls the thread, which opens only the pages near the screen");
  return { threadId };
}
