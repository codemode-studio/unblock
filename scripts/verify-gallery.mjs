import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { picture as zoomable } from "./verify-media.mjs";

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PICTURES = 520;
const WIDE = 2_300;
const LAST_LINE = "the last line of the log";

const page = "0 0 300 400 re W n .2 .3 .8 rg 30 300 240 60 re f .7 g 30 260 240 8 re f";
const objects = [
  "<</Type/Catalog/Pages 2 0 R>>",
  "<</Type/Pages/Count 1/MediaBox[0 0 300 400]/Kids[4 0 R]>>",
  `<</Length ${page.length}>>stream\n${page}\nendstream`,
  "<</Type/Page/Parent 2 0 R/Contents 3 0 R>>",
];

/** Ends out of sight, and says in its color how often it was changed. */
const report = (color) => `<!doctype html><html><head><title>Upload report</title><style>
section { height: 1400px; padding: 24px } .bar { display: block; height: 48px; background: ${color} }
</style></head><body><section><h1>Upload report</h1><a class="bar" href="#end"></a></section>
<h2 id="end">The end of the report</h2><div class="bar"></div></body></html>`;

function pdf() {
  let text = "%PDF-1.4\n";
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  objects.forEach((object, at) => {
    table += String(text.length).padStart(10, "0") + " 00000 n \n";
    text += `${at + 1} 0 obj\n${object}\nendobj\n`;
  });
  return `${text}${table}trailer<</Root 1 0 R/Size ${objects.length + 1}>>\nstartxref\n${text.length}\n%%EOF`;
}

/** Reaches the oldest of many files a thread showed, the end of a long file and of a wide folder. */
export async function checkGallery(tools) {
  const { call, run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, input, capture, type, out } = tools;
  const shots = join(repo, "shots");
  const wide = join(repo, "wide");
  mkdirSync(shots, { recursive: true });
  mkdirSync(wide, { recursive: true });
  const plan = join(shots, "launch-plan.pdf");
  writeFileSync(plan, pdf());
  const results = join(repo, "report.html");
  writeFileSync(results, report("#2dd4bf"));
  const made = `-v error -y -f lavfi -i testsrc2=size=160x120:rate=5 -frames:v ${PICTURES}`;
  execFileSync("ffmpeg", [...made.split(" "), join(shots, "shot-%03d.png")]);
  execFileSync("ffmpeg", [
    ..."-v error -y -f lavfi -i testsrc2=size=1200x2400 -frames:v 1".split(" "),
    join(repo, "tall.png"),
  ]);
  const shot = (index) => join(shots, `shot-${String(index).padStart(3, "0")}.png`);
  for (let index = 0; index < WIDE; index++)
    writeFileSync(join(wide, `part-${String(index).padStart(4, "0")}.txt`), "part\n");
  const lines = Array.from(
    { length: 70_000 },
    (_, index) => `${index + 1} — uploaded part ${index % 97} of the queue, naïvely retried 🦀`,
  );
  writeFileSync(join(repo, "bundle.min.js"), "a(0);".repeat(500_000) + "theEnd()");
  writeFileSync(join(repo, "uploads.log"), [...lines, LAST_LINE].join("\n"));

  const { threadId } = await run("threads.create", {
    folder: repo,
    workspace: { type: "folder" },
    title: "Collect every screen",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await tap(threadId);
  await wait({ key: "composer-" + threadId });
  const answer = async (question, itemId, text) => {
    await type(threadId, question);
    await tap("send");
    await finish(await nextTurn(threadId), itemId, text);
  };
  await answer(
    "Where is the plan?",
    "plan",
    `It is in [the plan](${plan}), and [the report](${results}).`,
  );
  const pictures = Array.from({ length: PICTURES }, (_, index) => `![Shot](${shot(index + 1)})`);
  await answer("Show me every screen", "shots", pictures.join("\n"));

  const shown = async () => (await call("tree")).tree.elements.filter((e) => !e.exiting);
  const find = async (key) => (await shown()).find((e) => e.key === key);
  /** The page whose key starts with `key`, once the engine drew it. */
  const drawnPage = async (key) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const found = (await shown()).find((e) => e.key?.startsWith(key));
      if (found && found.opacity !== 0) return found;
      assert.ok(Date.now() < deadline, `${key} was never drawn`);
      await nap(50);
    }
  };
  /** Zooms the picture the side panel shows, with a click and then the wheel. */
  const zoomsIn = async (label) => {
    const until = async (holds) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const found = zoomable(await shown());
        if (found && holds(found.rect)) return found.rect;
        assert.ok(Date.now() < deadline, `${label}: the picture is at ${found?.rect}`);
        await nap(50);
      }
    };
    const [x, y, w, h] = await until(() => true);
    await nap(400);
    await picture(label + "-fitted");
    const at = { x: x + w / 2, y: y + h / 2 };
    await input({ type: "move", ...at }, { type: "down", ...at }, { type: "up", ...at });
    await until((rect) => Math.abs(rect[2] / w - 1.5) < 0.02);
    await input({ type: "wheel", ...at, dx: 0, dy: 60 });
    await until((rect) => rect[2] > w * 1.9);
    await nap(400);
    await picture(label + "-zoomed");
    assert.ok(!(await find("image-lightbox")), "A dialog opened over the panel");
  };
  const image = (label) => readFileSync(join(out, label + ".png"));
  /** Captures the page before and after it scrolls to its end. */
  const scrollsPage = async (key, label, go) => {
    const { rect } = await drawnPage(key);
    const at = { x: rect[0] + rect[2] / 2, y: rect[1] + 135 };
    await input({ type: "move", ...at });
    await nap(300);
    await picture(label + "-start");
    await go(at);
    await nap(500);
    await picture(label + "-end");
    assert.notDeepEqual(image(label + "-end"), image(label + "-start"), "The page never scrolled");
  };
  /** Captures the window, which writes on itself what a view took too long for. */
  const picture = async (label) => {
    const drawn = await capture(label);
    const slow = drawn.find((e) => /ran longer than/.test(e.text ?? ""));
    assert.ok(!slow, `${label}: ${slow?.text}`);
  };
  const scrollTo = async (view, key, holds = (e) => e.key === key) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const elements = await shown();
      const { rect } = elements.find((e) => e.key === view);
      const there = elements.find(
        (e) => holds(e) && e.rect[1] + e.rect[3] <= rect[1] + rect[3] + 1,
      );
      if (there) return there;
      assert.ok(Date.now() < deadline, `Scrolling ${view} never reached ${key}`);
      const x = rect[0] + rect[2] / 2;
      const y = rect[1] + rect[3] / 2;
      await input({ type: "wheel", x, y, dx: 0, dy: -400_000, precise: true });
      await nap(60);
    }
  };

  await tap("right-panel");
  await wait({ key: "surface-image" });
  await tap("surface-image");
  await wait({ key: "gallery-view" });
  await tap("files");
  await wait({ key: "gallery-" + plan });
  await nap(400);
  await picture("gallery-oldest-document");
  await tap("gallery-" + plan);
  await wait({ key: "pdf-page-1" });
  await nap(400);
  await picture("gallery-document-open");
  await tap("gallery-back");
  await wait({ key: "gallery-view" });
  passed(`A document older than ${PICTURES} pictures is in the Gallery's files and opens`);

  await tap("media");
  await scrollTo("gallery-view", "gallery-" + shot(PICTURES));
  await nap(600);
  const oldest = await find("gallery-" + shot(PICTURES));
  await picture("gallery-scrolled-to-the-oldest");
  await tap("gallery-query-" + threadId + "-0");
  await input({ type: "type", text: "shot-007", every: 0 });
  await gone("gallery-" + shot(PICTURES));
  await wait({ key: "gallery-" + shot(7) });
  await nap(600);
  await picture("gallery-search");
  await tap("gallery-query-" + threadId + "-0-clear");
  await wait({ key: "gallery-" + shot(PICTURES) });
  await nap(400);
  assert.deepEqual((await find("gallery-" + shot(PICTURES))).rect, oldest.rect);
  await picture("gallery-search-cleared");
  passed("The Gallery finds a picture by its name and comes back to its place");

  await tap("gallery-" + shot(PICTURES));
  await zoomsIn("gallery-picture");
  await tap("gallery-back");
  await wait({ key: "gallery-view" });
  passed("A picture in the Gallery zooms in place");

  await tap("gallery-" + results);
  await scrollsPage("html-page-gallery-", "gallery-page", (link) =>
    input({ type: "down", ...link }, { type: "up", ...link }),
  );
  await tap("gallery-back");
  await wait({ key: "gallery-view" });
  passed("An HTML file in the Gallery is drawn, and a link in it leads to its end");

  await tap("panel-new");
  await wait({ key: "surface-folder" });
  await tap("surface-folder");
  await wait({ key: "entry-wide" });
  await tap("entry-wide");
  const last = `entry-wide/part-${WIDE - 1}.txt`;
  await wait({ key: "entry-wide/part-0000.txt" });
  await scrollTo("files-view", last);
  await nap(400);
  await picture("files-end-of-a-wide-folder");
  await wait({ key: "entry-uploads.log" });
  passed(`A folder of ${WIDE} files shows its last one, and what comes after it`);

  await tap("entry-uploads.log");
  await wait({ key: "line-number-1" });
  await nap(400);
  await picture("files-long-file-start");
  await scrollTo("code-view", LAST_LINE, (e) => e.key === `line-number-${lines.length + 1}`);
  await nap(400);
  await wait({ text: LAST_LINE });
  await picture("files-long-file-end");
  passed("A log of several MiB reads on to its last line");

  await tap("panel-tab-files");
  await tap("entry-tall.png");
  await zoomsIn("files-picture");
  passed("A picture in Files zooms in place");

  await tap("panel-tab-files");
  await tap("entry-bundle.min.js");
  await wait({ key: "line-number-1" });
  await scrollTo("code-view", "the end of its line", (e) => e.text?.endsWith("theEnd()"));
  await nap(400);
  await picture("files-long-line-end");
  passed("A file of one very long line reads on to its end");

  await tap("panel-tab-files");
  await tap("entry-report.html");
  await scrollsPage("html-page-code-html-", "files-page", (at) =>
    input({ type: "wheel", ...at, dx: 0, dy: -4000, precise: true }),
  );
  writeFileSync(results, report("#e11d48"));
  await tap("code-reload");
  await nap(1000);
  await drawnPage("html-page-code-html-");
  await picture("files-page-changed");
  await tap("code-preview");
  await wait({ key: "line-number-1" });
  passed("An HTML file in the Files panel is drawn, scrolls, reloads and shows its source");
  return { threadId };
}
