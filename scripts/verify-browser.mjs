import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const PAGE = `<!doctype html><html><head><title>Try me</title><style>
body { font: 16px sans-serif; margin: 24px } input, button, a { display: block; margin: 0 0 16px; font: inherit }
</style></head><body>
<h1>Orders</h1>
<label for="name">Name</label><input id="name">
<button id="add" onclick="out.textContent = 'Clicks ' + ++clicks">Add one</button>
<button id="ask" onclick="out.textContent = 'Answered ' + confirm('Delete the order?')">Delete order</button>
<a id="next" href="/next">Next page</a>
<a id="window" href="/window" target="_blank">New window</a>
<p id="out">Clicks 0</p>
<p style="margin-top: 1600px" id="end">The needle is down here</p>
<script>let clicks = 0; const out = document.getElementById("out");</script>
</body></html>`;

/** Serves the page, and counts how often it was loaded. */
export const orders = async () => {
  const loads = {};
  const server = createServer((request, response) => {
    loads[request.url] = (loads[request.url] ?? 0) + 1;
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/") return response.end(PAGE);
    response.end(`<title>Page ${request.url}</title><h1>This is ${request.url}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { loads, url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
};

/** Uses a page beside a thread as a person and as an agent, who share it. */
export async function checkBrowser(tools) {
  const { run, passed, modelSelection, repo, wait, tap, input, capture, display } = tools;
  const site = await orders();
  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Look at the orders",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  const target = { threadId };
  const read = () => run("browser.snapshot", target);
  const until = async (what, holds, ask = read) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const found = await ask();
      if (holds(found)) return found;
      assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(found).slice(0, 600)}`);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  };
  const tab = async () => (await run("browser.list", target)).tabs[0];
  /** Clicks the page itself where its element is. */
  const click = async (selector) => {
    const { value } = await run("browser.eval", {
      ...target,
      expression: `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
    });
    const at = { x: page[0] + value[0], y: page[1] + value[1] };
    await input({ type: "move", ...at }, { type: "down", ...at }, { type: "up", ...at });
  };
  let surface;
  let page;
  try {
    await tap(threadId);
    await wait({ key: "composer-" + threadId });
    const opened = await run("browser.open", { ...target, url: site.url, reveal: true });
    surface = `${threadId}-${opened.tab.tabId}`;
    await wait({ key: "browser-view" });
    if (process.env.RUNE_DIRS_ROOT) {
      await wait({ key: "browser-downloading" });
      await capture("browser-downloading");
    }
    const shown = await until("The window never showed the page", (now) => now?.window, tab);
    const first = await until("The page never loaded", ({ text }) => text.includes("Orders"));
    assert.equal(first.tab.window, shown.window);
    await wait({ key: "browser-page-" + surface });
    page = (await capture("browser-page")).find((e) => e.key === "browser-page-" + surface).rect;
    passed("A page opens beside its thread, and an agent reads the one in the window");

    await click("#add");
    await until("The click never reached the page", ({ text }) => text.includes("Clicks 1"));
    await run("browser.act", { ...target, action: "fill", selector: "#name", value: "Ana " });
    await click("#name");
    await input({ type: "key", name: "End" }, { type: "type", text: "Souza", every: 0 });
    const name = { ...target, expression: "document.querySelector('#name').value" };
    const typed = await until(
      "What the person typed never reached the page",
      ({ value }) => value.includes("Souza"),
      () => run("browser.eval", name),
    );
    assert.equal(typed.value, "Ana Souza");
    await capture("browser-shared");
    passed("The person clicks and types in the page the agent fills in");

    await tap("right-panel");
    await tap("right-panel");
    await wait({ key: "browser-page-" + surface });
    const back = await read();
    assert.ok(back.text.includes("Clicks 1"));
    assert.equal(site.loads["/"], 1);
    passed("Hiding the panel keeps the page as it was, loaded once");

    await click("#ask");
    await wait({ key: "browser-dialog" });
    await capture("browser-dialog");
    await tap("browser-dialog-confirm");
    await until("The answer never reached the page", ({ text }) => text.includes("Answered true"));
    await click("#ask");
    await wait({ key: "browser-dialog" });
    await assert.rejects(read(), /waits for an answer to its dialog “Delete the order\?”/);
    await run("browser.act", { ...target, action: "dismiss" });
    assert.ok((await read()).text.includes("Answered false"));
    passed("The page's question is answered by the person or their agent");

    if (display.SWAYSOCK) {
      const show = (workspace) =>
        execFileSync("swaymsg", ["-s", display.SWAYSOCK, "workspace", workspace]);
      show("elsewhere");
      const from = performance.now();
      await run("browser.act", { ...target, action: "click", selector: "#add" });
      const away = await read();
      const { bytes } = await run("browser.screenshot", target);
      const took = Math.round(performance.now() - from);
      show("1");
      assert.ok(away.text.includes("Clicks 2") && bytes > 1000);
      assert.ok(took < 5_000, `Three requests took ${took} ms`);
      passed(`An agent uses the page while its window is on another workspace (${took} ms)`);
    }

    await input({ type: "key", name: "f", cmd: true }, { type: "key-up", name: "f", cmd: true });
    await wait({ key: "browser-find-bar" });
    await input({ type: "type", text: "needle", every: 0 });
    await wait({ key: surface + "-match-count", text: "1 / 1" });
    await until(
      "Finding text never scrolled the page to it",
      ({ value }) => value > 500,
      () => run("browser.eval", { ...target, expression: "scrollY" }),
    );
    await capture("browser-find");
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
    passed("Found text on the page");

    await run("browser.eval", { ...target, expression: "scrollTo(0, 0)" });
    await click("#next");
    await until("The link never loaded", (now) => now.url.endsWith("/next"), tab);
    await tap("browser-back");
    const returned = await until("Back never went back", (now) => now.url === site.url, tab);
    assert.equal(returned.canGoForward, true);
    passed("A link and Back move the page and the tab together");

    await run("browser.eval", { ...target, expression: "scrollTo(0, 0)" });
    await click("#window");
    const both = await until(
      "The new window never opened",
      ({ tabs }) => tabs.length === 2,
      () => run("browser.list", target),
    );
    const beside = both.tabs.find(({ tabId }) => tabId !== opened.tab.tabId);
    await until(
      "It never loaded",
      (now) => now.text.includes("This is /window"),
      () => run("browser.snapshot", { ...target, tabId: beside.tabId }),
    );
    passed("What a page opens in a new window becomes a tab");

    const silent = await orders();
    silent.close();
    const dead = { ...target, tabId: beside.tabId, url: silent.url };
    await run("browser.navigate", dead);
    await wait({ key: "browser-unreachable" });
    await capture("browser-unreachable");
    passed("An address nothing answers at says so");
    return { site, surface };
  } finally {
    site.close();
  }
}

const WIRED = `<!doctype html><title>Dev server</title><h1>On the studio</h1>
<p id="posted"></p><p id="socket"></p><script>
const say = (id, text) => (document.getElementById(id).textContent = text);
fetch("/post", { method: "POST", body: "x".repeat(200000) }).then((r) => r.text()).then((t) => say("posted", t));
new WebSocket(location.origin.replace("http", "ws") + "/live").onmessage = ({ data }) => say("socket", data);
</script>`;

/** A dev server: a page that posts and listens on a WebSocket. It notes who connected. */
const devServer = async () => {
  const callers = new Set();
  const port = () => server.address().port;
  const noteCaller = ({ remotePort }) => {
    const found = execFileSync("ss", ["-tnpH", `sport = :${remotePort} and dport = :${port()}`]);
    const pid = /pid=(\d+)/.exec(found.toString())?.[1];
    if (pid) callers.add(Number(pid));
  };
  const server = createServer(async (request, response) => {
    noteCaller(request.socket);
    if (request.url !== "/post") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      return response.end(WIRED);
    }
    let size = 0;
    for await (const chunk of request) size += chunk.length;
    response.end(`Posted ${size} bytes`);
  });
  server.on("upgrade", (request, socket) => {
    noteCaller(socket);
    const key = request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    const accept = createHash("sha1").update(key).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const said = Buffer.from("The socket is live");
    socket.write(Buffer.concat([Buffer.from([0x81, said.length]), said]));
    socket.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { url: `http://127.0.0.1:${port()}/`, callers, close };
};

/**
 * Shows a page of a linked machine's thread in this window. `there` is that machine's kernel, and
 * `pid` its process, which must be the one that reaches the dev server.
 */
export async function checkLinkedBrowser({ there, threadId, pid, wait, tap, input, shot }) {
  const site = await devServer();
  try {
    await tap("surface-globe");
    await tap("browser-open");
    await wait({ key: "browser-edit" });
    await input({ type: "type", text: site.url, every: 0 });
    await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
    await wait({ text: "Dev server" });
    const [tab] = (await there.run("browser.list", { threadId })).tabs;
    const deadline = Date.now() + 12_000;
    for (;;) {
      const page = await there.run("browser.snapshot", { threadId, tabId: tab.tabId });
      const done = page.text.includes("Posted 200000 bytes") && page.text.includes("is live");
      if (done) {
        assert.ok(page.tab.window, "The page runs in the hidden browser there");
        break;
      }
      assert.ok(Date.now() < deadline, `The page never came through: ${page.text}`);
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    assert.deepEqual([...site.callers], [pid], "Something other than that kernel connected");
    await shot("2d-browser");
  } finally {
    site.close();
  }
}
