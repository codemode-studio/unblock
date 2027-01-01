import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { socketForSpace } from "../extensions/spaces/src/socket.ts";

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
    if (request.url === "/me") {
      const session = /session=(\w+)/.exec(request.headers.cookie ?? "")?.[1];
      return response.end(session ? `Signed in as ${session}` : "Signed out");
    }
    response.end(`<title>Page ${request.url}</title><h1>This is ${request.url}</h1>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { loads, url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
};

/**
 * The window's surroundings for someone whose Firefox is signed in to two sites, so the check never
 * reads the browsers of whoever runs it. The engine stays where it is. On a Mac it saves cookies
 * only when the home has a keychain, so this one gets its own.
 */
export const withFirefox = (env, folder) => {
  const mac = process.platform === "darwin";
  const root = join(
    folder,
    ...(mac ? ["Library/Application Support/Firefox"] : [".mozilla/firefox"]),
  );
  mkdirSync(join(root, "ana"), { recursive: true });
  writeFileSync(join(root, "profiles.ini"), "[Profile0]\nName=Ana\nIsRelative=1\nPath=ana\n");
  const cookies = new DatabaseSync(join(root, "ana/cookies.sqlite"));
  cookies.exec(
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT, name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER, creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)",
  );
  const add = cookies.prepare(
    "INSERT INTO moz_cookies VALUES (NULL, '', 'session', ?, ?, '/', ?, ?, ?, 0, 1, 1)",
  );
  const now = Date.now();
  const sites = ["github", "gitlab", "linear", "cloudflare", "slack", "telegram"];
  const hosts = ["127.0.0.1", "studio.localhost", ...sites.map((name) => `.${name}.example`)];
  for (const host of hosts) {
    add.run("ana", host, Math.round(now / 1000) + 86_400, now * 1000, now * 1000);
  }
  add.run("x", ".tracker.example", Math.round(now / 1000) + 86_400, now * 1000, now * 1000);
  cookies.exec("UPDATE moz_cookies SET name = 'uid2' WHERE host = '.tracker.example'");
  cookies.close();
  const favicons = new DatabaseSync(join(root, "ana/favicons.sqlite"));
  favicons.exec(
    "CREATE TABLE moz_icons (id INTEGER PRIMARY KEY, icon_url TEXT, width INTEGER, data BLOB); CREATE TABLE moz_pages_w_icons (id INTEGER PRIMARY KEY, page_url TEXT); CREATE TABLE moz_icons_to_pages (page_id INTEGER, icon_id INTEGER);",
  );
  const icon = favicons.prepare("INSERT INTO moz_icons VALUES (?, ?, 65535, ?)");
  const page = favicons.prepare("INSERT INTO moz_pages_w_icons VALUES (?, ?)");
  const link = favicons.prepare("INSERT INTO moz_icons_to_pages VALUES (?, ?)");
  for (const [i, name] of sites.entries()) {
    const url = `https://www.${name}.example/`;
    icon.run(
      i,
      url + "icon.svg",
      readFileSync(new URL(`../assets/brands/${name}.svg`, import.meta.url)),
    );
    page.run(i, url);
    link.run(i, i);
  }
  favicons.close();
  const surroundings = {
    ...env,
    HOME: folder,
    XDG_CONFIG_HOME: join(folder, ".config"),
    XDG_STATE_HOME: env.XDG_STATE_HOME ?? join(homedir(), ".local/state"),
  };
  if (mac) {
    mkdirSync(join(folder, "Library/Keychains"), { recursive: true });
    const security = (...args) => execFileSync("security", args, { env: surroundings });
    security("create-keychain", "-p", "", "login.keychain-db");
    security("set-keychain-settings", "login.keychain-db");
  }
  return surroundings;
};

/** Where a window that was given a kernel's socket keeps its browser. */
const profile = (socket) => socket.replace(/\.sock$/, ".browser");

/** The sites the browser in `folder` has a session of. */
const signedInTo = (folder) => {
  const copy = join(folder, "read.sqlite");
  copyFileSync(join(folder, "Default/Cookies"), copy);
  const cookies = new DatabaseSync(copy);
  try {
    const query = "SELECT host_key FROM cookies WHERE name = 'session' ORDER BY host_key";
    return cookies
      .prepare(query)
      .all()
      .map((row) => row.host_key);
  } finally {
    cookies.close();
    rmSync(copy);
  }
};

/** Deletes what the window kept for the spaces here, once it closed. */
export const forgetBrowsers = (home, socket) => {
  const lab = join(dirname(socket), basename(socketForSpace(home, "lab")));
  for (const each of [socket, lab]) rmSync(profile(each), { recursive: true, force: true });
};

/** Uses a page beside a thread as a person and as an agent, who share it. */
export async function checkBrowser(tools) {
  const { run, un, passed, modelSelection, home, repo, socket } = tools;
  const { wait, gone, tap, input, capture, display } = tools;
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

    const ask = (expression) => run("browser.eval", { ...target, expression });
    const turn = async (wheel) => {
      const at = { x: page[0] + page[2] / 2, y: page[1] + page[3] / 2 };
      await ask("scrollTo(0, 0)");
      await input({ type: "move", ...at }, { type: "move", x: at.x + 1, y: at.y });
      await new Promise((resolve) => setTimeout(resolve, 300));
      await ask("window.moves = 0; onscroll = () => void window.moves++");
      await input({ type: "wheel", ...at, dy: -60, ...wheel });
      await new Promise((resolve) => setTimeout(resolve, 700));
      const { value } = await ask("[window.moves, scrollY]");
      return value;
    };
    assert.deepEqual(await turn({ precise: true }), [1, 60], "A precise wheel was eased");
    if (process.platform === "linux") {
      const [moves] = await turn({ precise: false, notch: true });
      assert.ok(moves > 1, "A notch of the wheel was not eased");
    }
    passed("The page follows a precise wheel at once, and eases one with notches");

    await ask("scrollTo(0, 300)");
    const full = await run("browser.screenshot", { ...target, fullPage: true });
    for (const part of readFileSync(full.path, "base64").match(/.{1,16000}/g)) {
      await ask(`void (window.picture = (window.picture ?? "") + "${part}")`);
    }
    const { value: differs } = await ask(`(async () => {
      const bytes = Uint8Array.fromBase64(window.picture);
      const all = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const part = (top) => {
        const canvas = new OffscreenCanvas(all.width, innerHeight);
        canvas.getContext("2d").drawImage(all, 0, -top);
        return canvas.getContext("2d").getImageData(0, 0, all.width, innerHeight).data;
      };
      const [first, second] = [part(0), part(innerHeight)];
      return all.height > innerHeight && first.some((value, at) => value !== second[at]);
    })()`);
    assert.equal(differs, true, "The picture of the whole page repeats what is in the window");
    await until(
      "The page never went back to where it was",
      ({ value }) => value === 300,
      () => ask("scrollY"),
    );
    passed("A picture of the whole page has what is below the window");

    const capturing = async (how) => {
      await tap("browser-capture");
      await tap("browser-capture-" + how);
    };
    await ask("scrollTo(0, 0)");
    await tap("browser-capture");
    await wait({ key: "browser-capture-record" });
    await capture("browser-capture-menu");
    await tap("browser-capture-screenshot");
    await wait({ key: "attachment-0" });
    await capturing("record");
    await wait({ key: "browser-stop-recording" });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await click("#add");
    await capture("browser-recording");
    await tap("browser-stop-recording");
    await wait({ key: "attachment-1" });
    await capture("browser-recorded");
    await run("settings.set", { id: "browser.captureTo", value: "downloads" });
    await capturing("screenshot");
    await wait({ key: "browser-captured" });
    await capture("browser-captured");
    await tap("browser-captured-dismiss");
    await run("settings.reset", { id: "browser.captureTo" });
    passed("Screenshots and recordings go in the message, or in Downloads");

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

    const me = { ...target, tabId: opened.tab.tabId };
    const session = async (says) => {
      await run("browser.navigate", { ...me, url: site.url + "me" });
      await until(
        `The page never said ${says}`,
        ({ text }) => text.includes(says),
        () => run("browser.snapshot", me),
      );
    };
    await session("Signed out");
    const studio = site.url.replace("127.0.0.1", "studio.localhost") + "me";
    await run("browser.navigate", { ...me, url: studio });
    await run("browser.open", { ...me, reveal: true });
    await wait({ key: "browser-sign-in-use" });
    await capture("browser-offer");
    await tap("browser-sign-in-use");
    await until(
      "Signing in here never signed the page in",
      ({ text }) => text.includes("Signed in as ana"),
      () => run("browser.snapshot", me),
    );
    await capture("browser-offer-taken");
    passed("A page someone is signed in to elsewhere signs in here at the press of a button");
    await tap("spaces");
    await tap("open-settings");
    await tap("settings-nav-browser");
    await wait({ key: "setting-row-browser.agents" });
    const settings = await capture("browser-settings");
    const [x, y] = settings.find((e) => e.key === "setting-row-browser.agents").rect;
    /** Scrolls the page down to where people import and clear sign-ins. */
    const toSignIns = () =>
      input({ type: "move", x, y }, { type: "wheel", x, y, dy: -2000, precise: true });
    /** Imports one site's sign-in into the space Settings shows. */
    const importSite = async (host, picture) => {
      // The rows of the space before stay, out of reach, until this one's are in.
      const opens = async (tries) => {
        await toSignIns();
        await tap("browser-import-0");
        const shows = wait({ key: "browser-import-some", timeout: 1 });
        await (tries ? shows.catch(() => opens(tries - 1)) : shows);
      };
      await opens(5);
      await tap("browser-import-some");
      await wait({ key: "browser-site-linear.example" });
      await tap("browser-site-" + host);
      await capture(picture);
      await tap("browser-import-submit");
      await wait({ text: "Imported" });
    };
    await wait({ key: "browser-import-0" });
    await toSignIns();
    await tap("browser-import-0");
    await wait({ key: "browser-import-all" });
    await capture("browser-import");
    await tap("browser-import-cancel");
    await importSite("127.0.0.1", "browser-import-sites");
    await capture("browser-imported");
    await tap("settings-nav-projects");
    await tap("project-settings-0");
    await tap("project-browser");
    await wait({ key: "project-browser-reset" });
    await capture("browser-project");
    const { projects } = await run("projects.list", {});
    const access = () => run("browser.projectAccess", { projectId: projects[0].id });
    assert.deepEqual(await access(), { agents: false, setting: true });
    await tap("project-browser-reset");
    await until("The project never followed the setting", ({ agents }) => agents === null, access);
    passed("A project keeps its agents out of the browser until it is reset");
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
    await session("Signed in as ana");
    passed("A sign-in imported from another browser works on the page");

    await run("spaces.create", { id: "lab", name: "Lab" });
    await un("serve", "--ensure", "--space", "lab");
    try {
      const own = profile(socket);
      const lab = profile(join(dirname(socket), basename(socketForSpace(home, "lab"))));
      await tap("spaces");
      await tap("open-settings");
      await tap("settings-nav-browser");
      await tap("settings-space");
      await tap("settings-space-lab");
      await importSite("linear.example", "browser-import-lab");
      assert.deepEqual(signedInTo(lab), [".linear.example"]);
      assert.ok(!signedInTo(own).includes(".linear.example"));
      passed("A sign-in imported into another space stays in that space");
      await tap("settings-space");
      await tap("settings-machine-defaults");
      await gone("browser-import-0");
      await wait({ key: "setting-row-browser.agents" });
      const all = await capture("browser-all-spaces");
      assert.ok(!all.some((each) => /^browser-(import|clear)/.test(each.key ?? "")));
      await tap("settings-space");
      await tap("settings-space-default");
      await wait({ key: "browser-import-0" });
      await toSignIns();
      await tap("browser-clear-data");
      await wait({ key: "browser-clear-confirm" });
      await capture("browser-clear");
      await tap("browser-clear-confirm");
      await until(
        "The sign-ins never went",
        (hosts) => hosts.length === 0,
        async () => signedInTo(own),
      );
      assert.deepEqual(signedInTo(lab), [".linear.example"]);
      await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
      await session("Signed out");
      passed("Clearing a space's browser signs its pages out and leaves the other space's alone");
    } catch (error) {
      await capture("browser-lab-failure").catch(() => {});
      throw error;
    } finally {
      await un("stop", "--space", "lab");
    }
    return { site, surface };
  } finally {
    site.close();
  }
}

const WIRED = `<!doctype html><title>Dev server</title><h1>On the studio</h1>
<p id="posted"></p><p id="socket"></p><script>
addEventListener("click", () => (globalThis.pressed = true));
const say = (id, text) => (document.getElementById(id).textContent = text);
fetch("/post", { method: "POST", body: "x".repeat(200000) }).then((r) => r.text()).then((t) => say("posted", t));
new WebSocket(location.origin.replace("http", "ws") + "/live").onmessage = ({ data }) => say("socket", data);
</script>`;

/** A dev server: a page that posts and listens on a WebSocket. It notes who connected. */
const devServer = async () => {
  const callers = new Set();
  const held = [];
  const port = () => server.address().port;
  const noteCaller = ({ remotePort }) => {
    const found = execFileSync("ss", ["-tnpH", `sport = :${remotePort} and dport = :${port()}`]);
    const pid = /pid=(\d+)/.exec(found.toString())?.[1];
    if (pid) callers.add(Number(pid));
  };
  const server = createServer(async (request, response) => {
    noteCaller(request.socket);
    if (request.url === "/slow.png") return held.push(response);
    if (request.url !== "/post") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      return response.end(site.slow ? WIRED + '<img src="/slow.png">' : WIRED);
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
  const site = { url: `http://127.0.0.1:${port()}/`, callers, held, close, slow: false };
  return site;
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
    const deadline = Date.now() + 20_000;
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
    const shown = await shot("2d-browser");
    const value = async (expression) =>
      (await there.run("browser.eval", { threadId, tabId: tab.tabId, expression })).value;
    const [x, y] = shown.find((e) => e.key?.startsWith("browser-page-")).rect;
    const where = { x: x + 40, y: y + 30 };
    const press = () =>
      input({ type: "move", ...where }, { type: "down", ...where }, { type: "up", ...where });
    await tap("browser-comment");
    site.slow = true;
    await tap("browser-reload");
    while (!site.held.length) {
      assert.ok(Date.now() < deadline, "The page never came back");
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    await press();
    for (const response of site.held) response.end();
    while (!(await value("!!globalThis.__unblockPoint"))) {
      assert.ok(Date.now() < deadline, "The page never let itself be pointed at");
    }
    await press();
    await wait({ key: "page-comment-editor" });
    assert.equal(await value("!!globalThis.pressed"), false, "A press reached the page");
    await shot("2d-browser-comment");
    await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
    await tap("browser-comment");
    await there.run("browser.resize", { threadId, tabId: tab.tabId, device: "laptop" });
    while ((await value("innerWidth")) !== 1280) {
      assert.ok(Date.now() < deadline + 20_000, "The page never took the size of a laptop");
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    await tap("right-panel");
    await wait({ key: "browser-float" });
    await new Promise((resolve) => setTimeout(resolve, 800));
    await shot("2d-browser-float");
    assert.equal(await value("innerWidth"), 1280, "Floating the page laid it out again");
    await tap("browser-float-open");
    await wait({ key: `browser-page-${threadId}-${tab.tabId}` });
  } finally {
    site.close();
  }
}
