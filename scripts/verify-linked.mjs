import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { headlessDisplay, settledFrame, withApp } from "../apps/app/inspector.mjs";
import { SCRATCH } from "./git-isolation.ts";
import { verification } from "./verification.ts";
import { checkLinkedBrowser } from "./verify-browser.mjs";
import { checkSignIn } from "./verify-sign-in.mjs";

const here = verification("linked-here");
const there = verification("linked-there");
const out = join(SCRATCH, "proof", here.name);
const model = { instanceId: "scripted", model: "scripted-model" };
const origin = (repo, env) =>
  execFileSync(
    "git",
    ["-C", repo, "remote", "add", "origin", "https://github.com/example/monodrive.git"],
    { env },
  );
const picture = (kernel, name, icon) => {
  const folder = join(kernel.home, "..", "shots");
  mkdirSync(folder, { recursive: true });
  copyFileSync(join("apps/app/fixtures/project-icons", icon + ".png"), join(folder, name + ".png"));
};
const pictured = (kernel, name) =>
  `![The ${name} header](${join(kernel.home, "..", "shots", name + ".png")})`;
const set = (kernel, id, value) => kernel.run("settings.set", { id, value });
const costs = (folder, total) =>
  writeFileSync(
    join(folder, "src", "index.ts"),
    `import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Total = Command.make("cost-on-rows.total", {
  title: "Total cost",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({ total: Schema.String }),
});

export default Extension.make({
  activate: Command.handle(Total, () => Effect.succeed({ total: "${total}" })),
});
`,
  );
const notes = {
  name: "notes",
  command: "npx",
  args: ["-y", "notes-server", "--read-only"],
  env: { NOTES_TOKEN: { secret: "for one machine alone" } },
};
const activeOrderKey = async (kernel, threadId) =>
  (await kernel.run("threads.get", { threadId })).projection.thread.activeOrderKey ?? null;
const timing = {};
const timed = async (name, work) => {
  const from = performance.now();
  const value = await work();
  timing[name] = Math.round(performance.now() - from);
  return value;
};

const asked = [];
const site = createServer((request, response) => {
  asked.push(request.url);
  response.setHeader("content-type", "image/png");
  response.end(readFileSync("apps/app/fixtures/project-icons/unblock.png"));
});
await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
site.unref();

await there.verify(async () => {
  await there.run("settings.set", { id: "machines.name", value: "studio" });
  await there.run("settings.set", {
    id: "machines.listen",
    value: { enabled: true, host: "127.0.0.1", port: 0 },
  });
  origin(there.repo, there.env);
  writeFileSync(join(there.repo, "only-on-studio.md"), "# There\n");
  for (const args of [
    ["add", "."],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "there"],
  ])
    execFileSync("git", ["-C", there.repo, ...args], { env: there.env });
  const { project: original } = await there.run("projects.add", {
    folder: there.repo,
    title: "Monodrive",
  });
  const [bare, checkout] = ["vorea.git", "vorea"].map((name) => join(there.home, "..", name));
  const git = (...args) => execFileSync("git", args, { env: there.env });
  git("clone", "-q", "--bare", there.repo, bare);
  git("clone", "-q", bare, checkout);
  git("-C", checkout, "remote", "set-url", "origin", "https://github.com/example/vorea.git");
  const old = await there.run("threads.create", {
    folder: there.repo,
    title: "Benchmark startup on Linux",
    modelSelection: model,
    accessMode: "auto-accept-edits",
  });
  const onlyThere = join(there.home, "..", "unblock");
  mkdirSync(join(onlyThere, "public"), { recursive: true });
  copyFileSync(
    "apps/app/fixtures/project-icons/unblock.png",
    join(onlyThere, "public/favicon.png"),
  );
  await there.run("projects.add", { folder: onlyThere, title: "Unblock" });
  const onlyThereThread = await there.run("threads.create", {
    folder: onlyThere,
    title: "Fix the update dialog",
    modelSelection: model,
    accessMode: "auto-accept-edits",
  });
  await here.verify(
    async (socket) => {
      await here.run("settings.set", { id: "machines.name", value: "macbook" });
      origin(here.repo, here.env);
      copyFileSync("apps/app/fixtures/project-icons/monodrive.png", join(here.repo, "icon.png"));
      const { project: monodriveHere } = await here.run("projects.add", {
        folder: here.repo,
        title: "Monodrive",
      });
      await here.run("projects.update", { projectId: monodriveHere.id, faviconPath: "icon.png" });
      const nearby = await here.run("threads.create", {
        folder: here.repo,
        title: "Speed up thread reads",
        modelSelection: model,
        accessMode: "auto-accept-edits",
      });
      mkdirSync(out, { recursive: true });
      await using display = await headlessDisplay();
      await withApp(
        ["--kernel-socket", socket],
        out,
        async (call) => {
          const elements = async () => (await call("tree")).tree.elements;
          const wait = async (params) => {
            try {
              return await call("wait", { timeout: 6, ...params });
            } catch (error) {
              const seen = (await elements()).filter((e) => e.key || e.text);
              writeFileSync(
                join(out, "failure.txt"),
                seen.map((e) => [e.key, e.text, e.label].join(" | ")).join("\n"),
              );
              await call("snap", { path: join(out, "failure.png") });
              throw new Error("no " + JSON.stringify(params) + ": " + error.message, {
                cause: error,
              });
            }
          };
          const gone = async (key) => {
            for (let tries = 0; tries < 60; tries++) {
              if (!(await elements()).some((e) => e.key === key && !e.exiting)) return;
              await sleep(100);
            }
            throw new Error(key + " is still there");
          };
          const input = (...events) => call("input", { events });
          const tap = async (key) => {
            await wait({ key });
            await input({ type: "tap", key });
          };
          const shot = async (label) => {
            const tree = await settledFrame(
              call,
              (e) => e.moving && (e.text || e.key?.startsWith("thread:")),
            );
            writeFileSync(join(out, label + ".json"), JSON.stringify(tree));
            await call("snap", { path: join(out, label + ".png") });
            await call("clock", { mode: "wall" });
            return tree.elements.filter((e) => !e.exiting);
          };
          const approvalShot = async (label) => {
            const view = await shot(label);
            assert(
              !view.some(
                ({ key }) =>
                  key === "sync-history" ||
                  key?.startsWith("sync-change-") ||
                  key?.startsWith("sync-show-"),
              ),
              "history visible during review",
            );
          };
          const openFromSpaces = async (key) => {
            await tap("spaces");
            await wait({ key });
            await settledFrame(call, (e) => e.moving);
            await call("clock", { mode: "wall" });
            await tap(key);
          };
          const openProjects = async () => {
            await openFromSpaces("open-settings");
            await tap("settings-nav-projects");
          };
          await wait({ text: "Speed up thread reads" });
          const alone = (text) => async () => (await elements()).some((e) => e.text === text);
          const labelled = (label) => async () => (await elements()).some((e) => e.label === label);
          const settles = async (shown, wanted, what) => {
            for (let tries = 0; tries < 60; tries++) {
              if ((await shown()) === wanted) return;
              await sleep(100);
            }
            await call("snap", { path: join(out, "failure.png") });
            throw new Error(what);
          };
          const showsPictures = async (kernel, threadId, label) => {
            await tap("composer-" + threadId);
            await input({ type: "type", text: "Show me the header", every: 0 });
            await tap("send");
            const { turn } = await kernel.nextTurn(threadId);
            picture(kernel, "closed", "monodrive");
            await kernel.run("scripted.text", {
              turn,
              itemId: "shots",
              text: `Closed, then open:\n\n${pictured(kernel, "closed")}\n\n${pictured(kernel, "open")}`,
              completed: true,
            });
            await settles(alone("Unavailable"), true, "a missing picture says so");
            await settles(labelled("Open The closed header"), true, "the picture is not drawn");
            await shot(label + "-missing");
            picture(kernel, "open", "vorea");
            await kernel.run("scripted.complete", { turn });
            await settles(labelled("Open The open header"), true, "the picture never came");
            assert.equal(await alone("Unavailable")(), false);
            await shot(label + "-there");
          };
          const press = async (text) => {
            const [x, y, , height] = (await elements()).find((e) => e.text === text).rect;
            const at = { x: x + 8, y: y + height / 2 };
            await input({ type: "move", ...at }, { type: "down", ...at }, { type: "up", ...at });
          };
          const opensFiles = async (kernel, threadId) => {
            await tap("composer-" + threadId);
            await input({ type: "type", text: "And the rest", every: 0 });
            await tap("send");
            const { turn } = await kernel.nextTurn(threadId);
            const folder = join(kernel.home, "..", "shots");
            copyFileSync("apps/app/src/film/turned.mp4", join(folder, "demo.mp4"));
            writeFileSync(join(folder, "notes.txt"), "Written on studio\n");
            const host = "127.0.0.1:" + site.address().port;
            await kernel.run("scripted.text", {
              turn,
              itemId: "rest",
              text: `![The demo](${join(folder, "demo.mp4")})\n\n[The notes](${join(folder, "notes.txt")})\n\nThe badge: ![Badge](http://${host}/badge.png)`,
              completed: true,
            });
            await kernel.run("scripted.complete", { turn });
            const offer = "Load image from " + host;
            await wait({ text: offer });
            await shot("2-files-there");
            assert.deepEqual(asked, [], "the site heard of a message nobody pressed");
            await press(offer);
            await settles(alone(offer), false, "the web image never came");
            await settles(async () => asked.join(), "/badge.png", "the site was asked otherwise");
            await press("The notes");
            await wait({ text: "Written on studio" });
            await shot("2-text-there");
            await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
            await gone("file-preview");
            const video = (await elements()).find((e) => e.label === "Play The demo");
            await tap(video.key);
            await settles(labelled("Pause The demo"), true, "the video from there never played");
            await tap("player-larger");
            await wait({ key: "file-preview-open" });
            await sleep(1500);
            await shot("2-video-there");
            await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
            await gone("file-preview");
            await tap("right-panel");
            await wait({ key: "surface-image" });
            await settledFrame(call, (e) => e.moving && e.key?.startsWith("surface-"));
            await call("clock", { mode: "wall" });
            await tap("surface-image");
            const tile = "gallery-" + join(folder, "open.png");
            await wait({ key: tile });
            await settles(alone("open.png"), false, "the gallery never drew the copy");
            await shot("2-gallery-there");
            await tap(tile);
            await wait({ key: "gallery-copy" });
            await shot("2-gallery-image-there");
            await tap("right-panel");
            await gone("gallery-copy");
          };
          const pageDrawn = async () =>
            (await elements()).some(
              (e) =>
                e.key?.startsWith("html-page-tool-surface") &&
                e.opacity !== 0 &&
                e.rect[3] > 160 &&
                e.rect[3] < 400,
            );
          const showsPage = async (kernel, threadId) => {
            await tap("composer-" + threadId);
            await input({ type: "type", text: "Chart it", every: 0 });
            await tap("send");
            const agent = await kernel.nextTurn(threadId);
            const page = {
              title: "First read",
              html: "<h3>First read</h3><div style='height:160px;background:var(--chart-1)'></div>",
              height: 400,
            };
            const answer = await agent.run("threads.renderHtml", page);
            const output = { content: [{ type: "text", text: JSON.stringify(answer) }] };
            await kernel.run("scripted.items", {
              turn: agent.turn,
              items: [
                {
                  kind: "tool",
                  itemId: "page",
                  toolName: "mcp__un__threads_renderHtml",
                  input: page,
                  output,
                },
              ],
            });
            await settles(pageDrawn, true, "the page made on the other machine never showed");
            await sleep(300);
            await shot("2-page-there");
            await kernel.run("scripted.complete", { turn: agent.turn });
          };
          const showsContext = async (kernel, threadId) => {
            const skill = join(kernel.home, "..", "shots", "SKILL.md");
            writeFileSync(skill, "Kept on studio.");
            const items = [{ name: "verify", tokens: 9_000, path: skill }];
            await kernel.run("scripted.context", {
              parts: [{ id: "skills", group: "setup", name: "Skills", tokens: 9_000, items }],
            });
            await tap("composer-" + threadId);
            await input({ type: "type", text: "Use the skill", every: 0 });
            await tap("send");
            const { turn } = await kernel.nextTurn(threadId);
            await kernel.run("scripted.tokens", {
              turn,
              tokenUsage: {
                usedTokens: 9_000,
                maxTokens: 200_000,
                updatedAt: new Date().toISOString(),
              },
            });
            await kernel.run("scripted.complete", { turn });
            await tap("context");
            await wait({ key: "context-tile-skills" });
            await shot("2-context-there");
            await tap("context-part-skills-0");
            await wait({ text: "Kept on studio." });
            await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
            await gone("file-preview");
            await tap("panel-close-context");
            await gone("context-view");
            await tap("right-panel");
            await gone("panel-tabs");
          };
          const inOrder = async () => {
            const rows = (await elements()).filter((e) => threadsShown.includes(e.key));
            return rows.toSorted((a, b) => a.rect[1] - b.rect[1]).map((e) => e.key);
          };
          let threadsShown = [];
          const drag = async (id, onto, label) => {
            const rows = await elements();
            const [from, to] = [id, onto].map((key) => rows.find((e) => e.key === key).rect);
            const at = { x: from[0] + 60, y: from[1] + 16 };
            const by = to[1] - from[1];
            await input({ type: "move", ...at }, { type: "down", ...at });
            for (let step = 1; step <= 6; step++)
              await input({ type: "move", x: at.x, y: at.y + (by * step) / 8 });
            await shot(label);
            const end = { x: at.x, y: at.y + by };
            await input({ type: "move", ...end }, { type: "up", ...end });
          };
          const dragsThreads = async (ids) => {
            const [mine, , theirs] = ids;
            threadsShown = ids;
            const active = await inOrder();
            const last = active.at(-1);
            const wanted = [last, ...active.slice(0, -1)];
            await drag(last, active[0], "1-active-dragged");
            const order = async () => (await inOrder()).join();
            await settles(order, wanted.join(), "the active thread went back");
            await settles(
              async () => (await activeOrderKey(last === mine ? here : there, last)) !== null,
              true,
              "the place was never saved",
            );
            await shot("1-active-dropped");

            threadsShown = [mine, theirs];
            const turns = [];
            for (const [kernel, threadId] of [
              [here, mine],
              [there, theirs],
            ]) {
              await kernel.run("threads.send", { threadId, text: "Go on" });
              turns.push([kernel, (await kernel.nextTurn(threadId)).turn]);
            }
            await wait({ key: "working" });
            await settles(order, [theirs, mine].join(), "the newest message does not lead");
            const before = await activeOrderKey(here, mine);
            await drag(mine, theirs, "1-working-dragged");
            await settles(
              async () => (await activeOrderKey(here, mine)) !== before,
              true,
              "the working thread's place was never saved",
            );
            await settles(order, [mine, theirs].join(), "the working thread went back");
            await shot("1-working-dropped");
            for (const [kernel, turn] of turns) await kernel.run("scripted.complete", { turn });
            await gone("working");
            await settles(order, [theirs, mine].join(), "a finished thread does not lead");
            await shot("1-finished");
          };
          await tap(nearby.threadId);
          await showsPictures(here, nearby.threadId, "0-pictures-here");
          const { link } = await there.run("machines.pair", { kind: "link", level: "full-access" });
          await here.run("machines.link", { link, name: "studio" });
          await timed("listed after linking", () => wait({ text: "Benchmark startup on Linux" }));
          const lettered = (threadId, letter) => async () => {
            const seen = await elements();
            const [, top, , height] = seen.find((e) => e.key === threadId).rect;
            return seen.some(
              (e) => e.text === letter && e.rect[1] >= top && e.rect[1] < top + height,
            );
          };
          await settles(
            lettered(old.threadId, "M"),
            false,
            "the project there lacks the icon it has here",
          );
          await settles(
            lettered(onlyThereThread.threadId, "U"),
            false,
            "the icon of a project only there never came",
          );
          await shot("1-sidebar");
          await timed("threads dragged", () =>
            dragsThreads([nearby.threadId, old.threadId, onlyThereThread.threadId]),
          );
          await here.run("projects.update", { projectId: monodriveHere.id, faviconPath: null });

          await tap(old.threadId);
          await wait({ key: "thread-empty-" + old.threadId });
          await tap("composer-" + old.threadId);
          await input({ type: "type", text: "Where is the time going?", every: 0 });
          await tap("send");
          const turn = await timed("send reaches the other machine", () =>
            there.nextTurn(old.threadId),
          );
          assert.equal(turn.text, "Where is the time going?");
          await there.run("scripted.text", {
            turn: turn.turn,
            itemId: "a",
            text: "Mostly in the first read.",
            completed: true,
          });
          await timed("answer shows here", () => wait({ text: "Mostly in the first read." }));
          await there.run("scripted.complete", { turn: turn.turn });
          await shot("2-remote-thread");
          await timed("pictures from there", () =>
            showsPictures(there, old.threadId, "2-pictures-there"),
          );
          await timed("files from there", () => opensFiles(there, old.threadId));
          await timed("page from there", () => showsPage(there, old.threadId));
          await timed("context from there", () => showsContext(there, old.threadId));

          await tap("composer-" + old.threadId);
          await input(
            { type: "type", text: "/side Is it the disk?", every: 0 },
            { type: "key", name: "Enter" },
            { type: "key-up", name: "Enter" },
          );
          const aside = await there.nextTurn();
          assert.notEqual(aside.threadId, old.threadId);
          await there.run("scripted.text", {
            turn: aside.turn,
            itemId: "side",
            text: "No, the pages are in memory.",
            completed: true,
          });
          await there.run("scripted.complete", { turn: aside.turn });
          await wait({ text: "No, the pages are in memory." });
          await shot("2a-side-chat");
          const { threads } = await there.run("threads.list", { sideChatsOf: old.threadId });
          assert.deepEqual(
            threads.map((thread) => thread.threadId),
            [aside.threadId],
          );

          await tap("panel-new");
          await wait({ key: "surface-folder" });
          await settledFrame(call, (e) => e.moving && e.key?.startsWith("surface-"));
          await tap("surface-folder");
          await wait({ text: "only-on-studio.md" });
          await shot("2b-files");
          await tap("panel-new");
          await wait({ key: "surface-folder" });
          const offered = new Set((await elements()).map((e) => e.key));
          assert.ok(offered.has("surface-globe"));
          await tap("surface-terminal");
          await wait({ key: "terminal-view" });
          const shell = async (pattern) => {
            const deadline = Date.now() + 8_000;
            for (;;) {
              const { terminals } = await there.run("terminal.list", { threadId: old.threadId });
              const said = terminals.length
                ? (await there.run("terminal.read", { threadId: old.threadId, rows: 40 })).text
                : "";
              if (pattern.test(said)) return;
              assert.ok(
                Date.now() < deadline,
                `The shell on studio never said ${pattern}: ${said}`,
              );
              await sleep(60);
            }
          };
          await shell(/\S/);
          await settledFrame(call, (e) => e.moving);
          await input({ type: "type", text: "ls *studio*", every: 0 });
          await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
          await shell(/^only-on-studio\.md\s*$/m);
          await shot("2c-terminal");
          const { terminals } = await here.run("terminal.list", { threadId: old.threadId });
          assert.deepEqual(terminals, [], "the shell runs on this machine");
          await tap("panel-new");
          const { pid } = await there.un("status", "--json");
          await checkLinkedBrowser({ there, threadId: old.threadId, pid, wait, tap, input, shot });
          await tap("right-panel");
          await here.run("settings.set", {
            id: "threads.sidebarGrouping",
            value: "by-project",
            layer: "user",
          });
          await wait({ text: "Projects" });
          const headed = async (title) =>
            (await elements()).filter((e) => e.text === title && e.rect[0] < 200).length;
          assert.equal(await headed("Monodrive"), 1, "a repository on two machines is one project");
          assert.equal(await headed("Unblock"), 1, "a project only there is listed");
          await shot("2e-by-project");
          const { machine: studio } = await there.run("machines.status");
          await set(here, "machines.icons", { [studio]: "cloud" });
          await tap("new-thread");
          await tap("draft-machine");
          await wait({ key: "draft-machine-studio", text: "busy" });
          await shot("3-runs-on");
          await tap("draft-machine-studio");
          await tap("composer-new");
          await input({ type: "type", text: "Profile cold start", every: 0 });
          await tap("send");
          const placed = await timed("new thread starts there", () => there.nextTurn());
          assert.equal(placed.text, "Profile cold start");
          const mine = await here.run("threads.list", {});
          assert.ok(!JSON.stringify(mine).includes(placed.threadId), "the thread was made here");
          await there.run("scripted.text", {
            turn: placed.turn,
            itemId: "b",
            text: "Starting there.",
            completed: true,
          });
          await wait({ text: "Starting there." });
          await shot("4-placed");
          await tap("thread-details");
          await wait({ key: "details-machine", text: "studio" });
          await shot("4-thread-details");
          await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });

          const bothHave = async (id, value) => {
            for (const kernel of [here, there]) {
              let saved;
              for (let tries = 0; tries < 20 && saved !== value; tries++)
                saved = (await kernel.run("settings.get", { id })).value;
              assert.equal(saved, value, id + " on " + kernel.name);
            }
          };
          const order = "threads.projectOrder";
          const key = "settings/user/" + order;
          const latest = async () => "sync-change-" + (await here.run("sync.status")).changes[0].id;
          await set(here, order, "activity");
          await set(there, order, "name");
          await openFromSpaces("open-machines");
          await tap("machine-link-0-sync-switch");
          await wait({ key: "sync-prefer-here" });
          await shot("5-sync-offer");
          await tap("sync-enable");
          const review = "machine-link-0-sync-open";
          const closeReview = async () => {
            await tap("sync-activity-close");
            await gone("sync-activity");
          };
          await tap(review);
          await wait({ key: "sync-conflict-" + key });
          await bothHave(order, "activity");
          await tap("sync-conflict-" + key + "-choices");
          await wait({ key: "sync-versions" });
          await shot("6-sync-choice");
          const [{ choices }] = (await here.run("sync.status")).choices;
          await tap("sync-choice-" + key + "-" + choices[1].id);
          await wait({ text: "Last activity → Name" });
          await bothHave(order, "name");

          await closeReview();
          await tap("machine-link-0-icon");
          await wait({ key: "machine-icons" });
          await shot("6-machine-icons");
          await tap("machine-icon-server");
          for (const kernel of [here, there]) {
            const saved = async () =>
              (await kernel.run("settings.get", { id: "machines.icons" })).value[studio];
            await settles(saved, "server", "the icon didn't reach " + kernel.name);
          }
          await tap(review);

          await set(there, "threads.notifyEnabled", false);
          await timed("a change there shows here", () => wait({ text: "Changed to Off" }));
          await tap((await latest()) + "-options");
          await wait({ key: "sync-menu" });
          await shot("7-sync-menu");
          await tap("sync-undo");
          await wait({ text: "· Just now · Undone" });
          await bothHave("threads.notifyEnabled", true);

          await set(there, order, "activity");
          await wait({ text: "Name → Last activity" });
          await tap((await latest()) + "-options");
          await tap("sync-separate");
          await wait({ key: "sync-separate-" + key + "-share" });
          await shot("8-sync-separate");
          await set(there, order, "name");
          await set(there, "threads.separateWorking", false);
          await wait({ text: "Show working threads separately" });
          assert.equal((await here.run("settings.get", { id: order })).value, "activity");
          await tap("sync-separate-" + key + "-share");
          await bothHave(order, "name");

          const draft = join(there.home, "..", "cost-on-rows");
          mkdirSync(join(draft, "src"), { recursive: true });
          const manifest = JSON.stringify({ name: "Cost on rows", version: "0.1.0" });
          writeFileSync(join(draft, "extension.json"), manifest);
          costs(draft, "4.20");
          const id = "cost-on-rows";
          const answers = async (kernel, total) => {
            let seen;
            for (let tries = 0; tries < 40 && seen !== total; tries++)
              seen = (await kernel.run(id + ".total").catch(() => ({}))).total;
            assert.equal(seen, total, "the total on " + kernel.name);
          };
          await there.run("extensions.import", { source: draft, kind: "folder" });
          await there.run("extensions.setEnabled", { id, enabled: true });
          const approval = "sync-approval-extensions/" + id;
          await timed("code from there waits here", () => wait({ key: approval }));
          await closeReview();
          await tap("spaces");
          await wait({ key: "machines-count", text: "1" });
          await shot("8-waiting");
          await tap("open-machines");
          await tap(review);
          await tap(approval + "-code");
          await wait({ key: approval + "-diff" });
          await shot("8a-code");
          await tap(approval + "-approve");
          await answers(here, "4.20");
          costs(join(there.home, "spaces", "default", "extensions", id), "4.75");
          await there.run("extensions.commit", { id });
          await wait({ key: approval });
          await answers(here, "4.20");
          await tap(approval + "-approve");
          await answers(here, "4.75");
          await wait({ text: "Changed" });
          await shot("8b-approved");
          await tap((await latest()) + "-options");
          await tap("sync-undo");
          await wait({ text: "· Just now · Undone" });
          await answers(here, "4.20");
          await answers(there, "4.20");

          await closeReview();
          await openProjects();
          await wait({ key: "project-settings-0" });
          await shot("8b-projects");
          await tap("workspace-page-close");

          const waits = "sync-approval-mcp-servers/notes";
          await tap(review);
          await there.run("mcp-servers.set", notes);
          await timed("a server from there waits here", () => wait({ key: waits }));
          await wait({ text: "npx -y notes-server --read-only" });
          assert.deepEqual((await here.run("mcp-servers.list")).servers, []);
          await shot("8c-server-waits");
          await tap(waits + "-approve");
          await wait({ key: "sync-held-mcp-servers/notes" });
          await shot("8d-server-needs");
          await tap("sync-held-mcp-servers/notes-values");
          await wait({ key: "sync-value-NOTES_TOKEN" });
          await input({ type: "type", text: "for this machine alone", every: 0 });
          assert.ok(!JSON.stringify(await shot("8d-values")).includes("machine alone"));
          await tap("sync-values-save");
          await gone("sync-held-mcp-servers/notes");
          await closeReview();

          const { project } = await there.run("projects.add", { folder: checkout });
          const icon = { kind: "emoji", emoji: "🌿" };
          await there.run("projects.update", {
            projectId: project.id,
            title: "Vorea app",
            projectIcon: icon,
            scripts: [
              {
                id: "setup",
                name: "Setup",
                command: "vp i --frozen-lockfile",
                icon: "configure",
                runOnWorktreeCreate: true,
              },
            ],
          });
          const offer = "add-project-offer-projects/github.com/example/vorea";
          await tap("add-project");
          await timed("a project there is offered here", () => wait({ key: offer }));
          await shot("8e-offers");
          await tap(offer);
          await wait({ key: "add-project-offer-folder" });
          await shot("8f-offer");
          await tap("add-project-submit");
          const vorea = async () =>
            (await here.run("projects.list")).projects.find(({ title }) => title === "Vorea app");
          await timed("it is cloned here", () => gone("add-project-dialog"));
          const scripts = "sync-approval-project-scripts/github.com/example/vorea";
          await tap(review);
          await wait({ key: scripts });
          const cloned = await vorea();
          assert.deepEqual([cloned.projectIcon, cloned.scripts], [icon, []]);
          await wait({ key: "project:" + cloned.workspaceRoot, text: "Vorea app" });
          await approvalShot("8g-scripts-wait");
          await tap(scripts + "-approve");
          await gone(scripts);
          await closeReview();
          assert.equal((await vorea()).scripts[0].command, "vp i --frozen-lockfile");
          await here.run("projects.remove", { projectId: cloned.id });
          await tap("add-project");
          await tap(offer);
          await tap("add-project-offer-forget");
          await tap("add-project-forget-confirm");
          await gone(offer);
          await shot("8h-forgotten");
          await input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });
          const kept = (await there.run("projects.list")).projects.map(({ title }) => title);
          assert.ok(kept.includes("Vorea app"), "forgetting took the project away there");

          const { automation } = await there.run("automations.create", {
            name: "Morning review",
            projectId: original.id,
            prompt: "Review the latest changes.",
            triggers: [{ kind: "schedule", everyMinutes: 60 }],
            accessMode: "full-access",
            modelSelection: model,
          });
          await openFromSpaces("open-machines");
          await wait({ text: "Sync history" });
          await shot("8i-cards");
          await tap(review);
          await wait({ text: "Morning review" });
          const history = await shot("8i-history");
          assert(!history.some((e) => e.key?.startsWith("sync-approval-")));
          assert.equal(
            (await here.run("automations.get", { automationId: automation.id })).automation
              .nextRunAt,
            null,
          );
          await closeReview();
          await checkSignIn({
            run: there.run,
            home: there.home,
            passed: here.passed,
            machine: "settings-machine-1",
            wait,
            gone,
            tap,
            input,
            capture: (label) => shot("8i-" + label),
          });
          await openFromSpaces("open-machines");
          await tap("machines-map");
          await tap("machine-link-0-node");
          await wait({ key: review });
          const map = await shot("8i-map");
          const unlink = map.find((e) => e.key === "machine-remove");
          assert.equal(unlink.label, "Unlink machine");
          const details = map.find((e) => e.key === "machine-popover").rect;
          const [x, y, w, h] = unlink.rect;
          const right = details[0] + details[2] - x - w;
          assert(
            w === h && Math.abs(right - 6) < 1 && Math.abs(y - details[1] - 6) < 1,
            "Unlink should be a square button in the top right corner of the map card",
          );
          const name = map.find((e) => e.key === "machine-details-name").rect;
          const toggle = map.find((e) => e.key === "machine-link-0-sync-switch").rect;
          const above = name[1] - details[1];
          const below = details[1] + details[3] - toggle[1] - toggle[3];
          assert(Math.abs(above - below) <= 1, `Map padding: ${above} above, ${below} below`);
          const local = map.find((e) => e.key === "machine-local-node").rect;
          assert(
            details[0] >= local[0] + local[2] ||
              details[0] + details[2] <= local[0] ||
              details[1] >= local[1] + local[3] ||
              details[1] + details[3] <= local[1],
            "The sync popover covered the local machine",
          );
          await tap(review);
          assert(!map.some((e) => e.key === "machine-link-0-sync-dot"));
          await wait({ text: "Morning review" });
          await gone("machine-popover");
          await shot("8i-map-history");
          await closeReview();
          await tap("Automations");
          await tap(automation.id);
          await wait({ text: "Scheduled by studio" });
          await tap("automation-move");
          await wait({ text: "Move here" });
          await shot("8j-schedule-move");
          const params = { automationId: automation.id };
          const { targets } = await here.run("automations.scheduling", {
            ...params,
            inspect: true,
          });
          await tap("automation-move-menu-" + targets[0].machine);
          await wait({ text: "Scheduled here" });
          await shot("8k-schedule-here");
          assert.equal(
            (await here.run("automations.get", params)).automation.nextRunAt,
            automation.nextRunAt,
          );
          assert.equal((await there.run("automations.get", params)).automation.nextRunAt, null);
          here.passed(
            "An automation syncs automatically and changes scheduler without losing or doubling the next run",
          );
          await tap("automation-machine");
          const busy = async () =>
            (await elements()).filter((e) => / of \d+ busy$/.test(e.text ?? "")).length;
          await settles(busy, 2, "the machines never said how busy they are");
          await shot("8l-runs-on");
          await tap("automation-machine-studio");
          await tap("automation-save");
          await gone("automation-save");
          await shot("8m-runs-on-studio");
          await tap("automation-run");
          const placedRun = await timed("an automation runs there", () => there.nextTurn());
          assert.ok(placedRun.text.endsWith("Review the latest changes."), placedRun.text);
          await there.run("scripted.complete", { turn: placedRun.turn });
          await tap("automation-tab-runs");
          await wait({ text: "Passed · studio · By hand" });
          await shot("8n-ran-there");
          const { lastRun } = (await here.run("automations.get", params)).automation;
          const { links } = await here.run("machines.links", {});
          assert.deepEqual(
            [lastRun.threadId, lastRun.machine],
            [placedRun.threadId, links.find((each) => each.name === "studio").machine],
          );
          await tap("automation-run-" + lastRun.id);
          await wait({ key: "composer-" + placedRun.threadId });
          await wait({ text: "Review the latest changes." });
          await shot("8o-its-thread");
          here.passed("An automation runs on the machine picked for it and its thread opens here");
          const naming = await here.run("threads.create", {
            folder: here.repo,
            title: "Split the release",
            modelSelection: model,
            accessMode: "full-access",
          });
          await here.run("threads.send", {
            threadId: naming.threadId,
            text: "Have [Scripted](unblock://model/agent/scripted/scripted-model) write the changelog",
          });
          const first = await here.nextTurn(naming.threadId);
          await here.run("scripted.complete", { turn: first.turn });
          await tap(naming.threadId);
          await tap("composer-" + naming.threadId);
          await input({ type: "type", text: "Run it on @stu", every: 0 });
          await wait({ key: "references", text: "Machines" });
          await shot("8p-naming-a-machine");
          await input({ type: "key", name: "Enter" }, { type: "key-up", name: "Enter" });
          await gone("references");
          await input({
            type: "type",
            text: "with [Scripted](unblock://model/agent/scripted/scripted-model)",
            every: 0,
          });
          await shot("8p-named");
          await tap("send");
          const sent = await here.nextTurn(naming.threadId);
          assert.ok(sent.text.includes('"machine":"studio"'), sent.text);
          const away = await sent.run("threads.delegate", {
            title: "Write the changelog",
            task: "Write the changelog",
            modelSelection: model,
            machine: "studio",
          });
          const writing = await there.nextTurn(away.remoteChild.threadId);
          await settles(labelled("Write the changelog, Running"), true, "no time beside the name");
          await shot("8q-delegate-running-there");
          await there.run("scripted.text", {
            turn: writing.turn,
            itemId: "written",
            text: "The changelog is written.",
            completed: true,
          });
          await there.run("scripted.complete", { turn: writing.turn });
          await settles(labelled("Write the changelog, Done"), true, "the end never came");
          const ended = await shot("8r-delegate-done-there");
          const names = ended.filter((e) => e.role === "link" && e.label?.includes("Scripted"));
          const [left, top, , tall] = names.at(-1).rect;
          const at = { x: left + 20, y: top + tall / 2 };
          await input({ type: "move", ...at }, { type: "down", ...at }, { type: "up", ...at });
          await wait({ text: "The changelog is written." });
          await wait({ key: "composer-" + away.remoteChild.threadId });
          await shot("8s-delegate-open-there");
          await here.run("scripted.complete", { turn: sent.turn });
          here.passed(
            "A machine named in a message takes the delegate, shown and opened from here",
          );
          await tap(placed.threadId);
          await there.un("stop");
          await timed("says it is away", () => wait({ key: "machine-away" }));
          await shot("9-away");
          await openFromSpaces("open-machines");
          await wait({ key: "machine-link-0-sync-state", text: "Away" });
          await shot("10-sync-away");
          await openProjects();
          await wait({ key: "project-settings-search-search" });
          await shot("11-projects-away");
          console.log("timing", timing);
          here.passed(
            "Pictures outside the thread's folder show here and from the other machine, late ones too",
          );
          here.passed("Linked threads list, open, answer, start and go away in a real window");
          here.passed(
            "Code from the other machine waits for approval, runs, asks again and is undone on both",
          );
          here.passed(
            "A project and an MCP server from the other machine are offered, approved, removed here and forgotten",
          );
          here.passed(
            "Setup syncs, is chosen, undone, kept separate and waits for the other machine",
          );
        },
        { ...display.env, UNBLOCK_HOME: here.home },
      );
    },
    () => ({ timing }),
    ["https://github.com/example/vorea=" + bare],
  );
});
