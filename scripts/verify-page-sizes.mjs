import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const PAGE = `<!doctype html><html><head><title>Shared files</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
body { font: 16px sans-serif; margin: 0; padding: 24px; background: #eef4ff; color: #10203a }
header { display: flex; justify-content: space-between; align-items: center }
button { font: inherit; padding: 10px 16px; border: 0; border-radius: 8px; background: #2457d6; color: #fff }
li { padding: 14px 0; border-bottom: 1px solid #c7d4ee } ul { list-style: none; padding: 0 }
.wide { display: none } @media (min-width: 900px) { .wide { display: inline } }
</style></head><body><header><h1>Shared files</h1><button id="add">New link</button></header>
<p id="out">Clicks 0</p><input id="name" aria-label="Name">
<ul>${Array.from({ length: 60 }, (_, at) => `<li>report-${at + 1}.pdf <span class="wide">shared with everyone who has the link</span></li>`).join("")}</ul>
<script>let clicks = 0; add.onclick = () => (out.textContent = "Clicks " + ++clicks)</script></body></html>`;

const until = async (what, holds, read) => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = await read();
    if (holds(found)) return found;
    assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(found)}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
};

const rectOf = (shown, key) => shown.find((e) => e.key === key)?.rect;

const middle = ([x, y, w, h]) => [x + w / 2, y + h / 2];

/** Gives a page the size of a device and lets it float over its thread, as a person and as an agent. */
export async function checkPageSizes(tools) {
  const { run, nextTurn, finish, passed, modelSelection, repo, wait, gone, tap, input, capture } =
    tools;
  const agents = [];
  const server = createServer((request, response) => {
    agents.push(request.headers["user-agent"]);
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(PAGE);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Try the share links",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  const target = { threadId };
  const ask = async (expression) => (await run("browser.eval", { ...target, expression })).value;
  const viewport = () => ask("[innerWidth, innerHeight]");
  const measures = (width, height) =>
    until(
      `The page never measured ${width} × ${height}`,
      ([w, h]) => w === width && h === height,
      viewport,
    );
  const drag = async ([x, y], dx, dy) => {
    const steps = [0.25, 0.5, 0.75, 1].map((part) => ({
      type: "move",
      x: x + dx * part,
      y: y + dy * part,
    }));
    await input({ type: "move", x, y }, { type: "down", x, y }, ...steps, {
      type: "up",
      x: x + dx,
      y: y + dy,
    });
  };
  /** What is in the window once the panel and the page that floats have come to rest. */
  const resting = async (label) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    return capture(label);
  };
  try {
    await tap(threadId);
    await wait({ key: "composer-" + threadId });
    const { tab } = await run("browser.open", { ...target, url, reveal: true });
    const surface = `browser-page-${threadId}-${tab.tabId}`;
    await wait({ key: surface });
    await until("The page never loaded", Boolean, () => ask("!!document.getElementById('add')"));
    const fits = await viewport();
    let presses = 0;
    /** Presses an element of the page where it is drawn. */
    const press = async (selector) => {
      const shown = (await capture("page-size-press-" + ++presses)).find(
        (e) => e.key === surface,
      ).rect;
      const at = await ask(
        `(() => { const r = document.querySelector("${selector}").getBoundingClientRect(); return [(r.x + r.width / 2) / innerWidth, (r.y + r.height / 2) / innerHeight]; })()`,
      );
      const where = { x: shown[0] + at[0] * shown[2], y: shown[1] + at[1] * shown[3] };
      await input({ type: "move", ...where }, { type: "down", ...where }, { type: "up", ...where });
    };
    const clicks = (count) =>
      until(
        "The press never reached the page",
        (text) => text === `Clicks ${count}`,
        () => ask("out.textContent"),
      );

    await tap("browser-size");
    await wait({ key: "browser-size-bar" });
    await measures(402, 874);
    assert.equal(await ask("navigator.maxTouchPoints > 0"), true);
    await capture("page-size-phone");
    await press("#add");
    await clicks(1);
    await press("#name");
    await input({ type: "type", text: "Ana", every: 0 });
    await until(
      "Typing never reached the page",
      (text) => text === "Ana",
      () => ask("document.getElementById('name').value"),
    );
    passed("A page takes the size of a phone, and a press and typing land where they are drawn");

    const ratio = await ask("devicePixelRatio");
    const whole = async () => {
      const png = readFileSync(
        (await run("browser.screenshot", { ...target, fullPage: true })).path,
      );
      const tall = await ask("document.documentElement.scrollHeight");
      assert.deepEqual(
        [png.readUInt32BE(16), png.readUInt32BE(20)],
        [Math.round(402 * ratio), Math.round(tall * ratio)],
      );
      await measures(402, 874);
      assert.equal(await ask("navigator.maxTouchPoints > 0"), true);
      return tall;
    };
    assert.ok((await whole()) < 4096);
    await ask("void (document.querySelector('ul').style.paddingBottom = '3000px')");
    assert.ok((await whole()) > 4096);
    await ask("void (document.querySelector('ul').style.paddingBottom = '')");
    passed("A picture of a whole phone page has its real size");

    await tap("browser-rotate");
    await measures(874, 402);
    await capture("page-size-turned");
    await tap("browser-device");
    await wait({ text: "Laptop" });
    await capture("page-size-menu");
    await tap("browser-device-laptop").catch(async () => {
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await run("browser.resize", { ...target, device: "laptop" });
    });
    await measures(1280, 800);
    await capture("page-size-laptop");
    await press("#add");
    await clicks(2);
    passed("A computer's page is drawn whole in a narrow panel");

    const sized = await capture("page-size-before-drag");
    await drag(middle(rectOf(sized, "browser-grip-width")), -30, 0);
    const narrowed = await until("The drag changed nothing", ([w]) => w < 1280, viewport);
    assert.equal(narrowed[1], 800);
    await wait({ text: "Custom" });
    await capture("page-size-dragged");
    passed("Dragging the side of a page makes it narrower");

    await run("browser.resize", { ...target, width: 1000, height: 700 });
    await measures(1000, 700);
    await assert.rejects(run("browser.resize", { ...target, width: 1000 }));
    await tap("browser-size");
    await gone("browser-size-bar");
    await until("The page never fit the panel again", ([w]) => w === fits[0], viewport);
    passed("An agent sizes the page too, and the button fits it to the panel again");

    await tap("right-panel");
    await wait({ key: "browser-float" });
    const over = await resting("float-corner");
    assert.deepEqual(await viewport(), fits, "Floating the page laid it out again");
    const first = rectOf(over, "browser-float");
    const [, , threadWide] = rectOf(over, "thread-body");
    const gap = rectOf(over, "thread-body")[0] + threadWide - first[0] - first[2];
    assert.ok(Math.abs(gap - 12) < 1, `It stopped ${gap} from the side`);
    await drag(middle(first), -700, 400);
    const moved = await resting("float-moved");
    const second = rectOf(moved, "browser-float");
    assert.ok(second[0] < first[0] && second[1] > first[1], `It stayed at ${second}`);
    await drag(middle(rectOf(moved, "browser-float-grip")), 60, -60);
    const larger = await resting("float-larger");
    assert.ok(rectOf(larger, "browser-float")[2] > second[2], "It never grew");
    passed("The page floats over its thread once the panel closes, and goes where it is dragged");

    const [x, y] = middle(rectOf(larger, "browser-float"));
    await input({ type: "move", x, y });
    await resting("float-hover");
    await input({ type: "down", x, y }, { type: "up", x, y });
    await wait({ key: surface });
    await gone("browser-float");
    await tap("right-panel");
    await tap("browser-float-close");
    await gone("browser-float");
    await capture("float-closed");
    passed("A press opens it in the panel, and closing it keeps it away");

    await run("browser.resize", { ...target, device: "iphone-16-pro" });
    await measures(402, 874);
    await tap("right-panel");
    await wait({ key: surface });
    await tap("right-panel");
    await wait({ key: "browser-float" });
    await resting("float-phone");
    await run("settings.set", { id: "browser.pageSize", value: "ipad-mini" });
    await run("settings.set", { id: "browser.agentPages", value: "floating" });
    await run("threads.send", { threadId, text: "Try the share links page on a tablet." });
    const agent = await nextTurn(threadId);
    const next = await agent.run("browser.open", { url: url + "next", reveal: true });
    assert.equal(next.tab.size.device, "ipad-mini");
    await wait({ key: `browser-page-float-${threadId}-${next.tab.tabId}` });
    await resting("float-agent");
    await run("browser.navigate", { ...target, tabId: next.tab.tabId, url: url + "again" });
    await until(
      "The server never heard of the tablet",
      (name) => name.includes("Android"),
      () => agents.at(-1),
    );
    passed("A page an agent opens floats, at the size new pages get");

    await drag(middle(rectOf(await resting("float-agent-again"), "browser-float")), 0, 500);
    await finish(agent, "said", "The page holds up on a tablet. I’m trying a phone next.");
    const low = await resting("float-over-composer");
    const [, top, , tall] = rectOf(low, "browser-float");
    assert.ok(top + tall <= rectOf(low, "composer-" + threadId)[1], "It covers the composer");
    const other = await run("threads.create", {
      folder: repo,
      title: "Another",
      modelSelection,
      accessMode: "auto-accept-edits",
    });
    await run("threads.send", { threadId: other.threadId, text: "Look around." });
    const stranger = await nextTurn(other.threadId);
    await assert.rejects(
      stranger.run("browser.resize", { threadId, tabId: next.tab.tabId, device: "laptop" }),
    );
    await agent.run("browser.resize", { tabId: next.tab.tabId, width: 600, height: 500 }).then(
      (shrunk) => assert.equal(shrunk.tab.size.width, 600),
      (error) => assert.match(String(error), /turn|ended|finished|expired/i),
    );
    await finish(stranger, "other", "Done.");
    passed("The page that floats stays off the composer, and another thread's agent can't size it");
  } finally {
    await run("settings.reset", { id: "browser.pageSize" }).catch(() => {});
    await run("settings.reset", { id: "browser.agentPages" }).catch(() => {});
    server.close();
  }
}
