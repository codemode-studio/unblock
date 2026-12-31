import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ffmpeg = (made, path) =>
  execFileSync("ffmpeg", [..."-v error -y -f lavfi -i".split(" "), ...made.split(" "), path]);

const drawing = "0 0 300 400 re W n .2 .3 .8 rg 30 300 240 60 re f .7 g 30 260 240 8 re f";

const objects = [
  "<</Type/Catalog/Pages 2 0 R>>",
  "<</Type/Pages/Count 1/MediaBox[0 0 300 400]/Kids[4 0 R]>>",
  `<</Length ${drawing.length}>>stream\n${drawing}\nendstream`,
  "<</Type/Page/Parent 2 0 R/Contents 3 0 R>>",
];

function pdf() {
  let text = "%PDF-1.4\n";
  let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  objects.forEach((object, at) => {
    table += String(text.length).padStart(10, "0") + " 00000 n \n";
    text += `${at + 1} 0 obj\n${object}\nendobj\n`;
  });
  return `${text}${table}trailer<</Root 1 0 R/Size ${objects.length + 1}>>\nstartxref\n${text.length}\n%%EOF`;
}

const shapes = {
  one: ["1200x800", ".jpg"],
  two: ["800x800", ".webp"],
  three: ["600x900", ".gif"],
  four: ["1600x500", ".bmp"],
  five: ["900x700", ".png"],
  six: ["1000x800", ".jpg"],
  seven: ["700x700", ".png"],
};

const times = [
  "Frame,Before,After",
  ...Array.from({ length: 30 }, (_, at) => `${at + 1},${9 + at / 10},${5 + at / 10}`),
].join("\n");
const notes =
  "# Moving the queue\n\nMessages wait on the **island** until they are sent.\n\n## What changed\n\n- They keep their order\n- `Enter` sends the first one\n";

const labelled = (label) => (elements) => elements.find((e) => e.label === label);

/** The image a dialog or the side panel zooms. */
export const picture = (elements) =>
  elements.find((e) => e.key?.startsWith("image-zoom-") && e.key.endsWith("-picture"));

/** Shows files in a thread as its agent, then watches and opens them as a person does. */
export async function checkMedia(tools) {
  const { call, run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, input, capture, type } = tools;
  const folder = join(repo, "shown");
  mkdirSync(folder, { recursive: true });
  const at = (name) => join(folder, name);
  const moving = "-t 20 -pix_fmt yuv420p -c:v libx264";
  ffmpeg(`testsrc2=size=1280x720:rate=30 -f lavfi -i sine=frequency=330 ${moving}`, at("wide.mp4"));
  ffmpeg(`testsrc2=size=540x960:rate=30 ${moving}`, at("tall.mp4"));
  ffmpeg("aevalsrc=0.5*sin(660*t)*abs(sin(2*t)):d=4", at("chime.wav"));
  Object.entries(shapes).forEach(([name, [size, format]], seed) =>
    ffmpeg(`gradients=size=${size}:seed=${seed} -frames:v 1`, at(name + format)),
  );
  ffmpeg("gradients=size=900x600 -frames:v 1", at("scan.tif"));
  ffmpeg("testsrc2=size=1920x1200 -frames:v 1", at("detail.png"));
  writeFileSync(at("plan.pdf"), pdf());
  writeFileSync(at("frame-times.csv"), times);
  writeFileSync(at("notes.md"), notes);

  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Show the new queue",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await tap(threadId);
  await wait({ key: "composer-" + threadId });

  const shown = async () => (await call("tree")).tree.elements.filter((e) => !e.exiting);
  const until = async (what, holds) => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const held = await holds(await shown());
      if (held) return held;
      assert.ok(Date.now() < deadline, what);
      await nap(50);
    }
  };
  const answer = async (question, itemId, text) => {
    await type(threadId, question);
    await tap("send");
    const agent = await nextTurn(threadId);
    await finish(agent, itemId, text);
    return agent;
  };
  const press = async (label) => {
    const { rect } = await until(label + " never showed", labelled(label));
    const point = { x: rect[0] + rect[2] / 2, y: rect[1] + rect[3] / 2 };
    await input({ type: "move", ...point }, { type: "down", ...point }, { type: "up", ...point });
    return rect;
  };
  const escape = () => input({ type: "key", name: "Escape" }, { type: "key-up", name: "Escape" });

  await answer("Show me the queue", "one", `Here it is:\n\n![The queue](${at("wide.mp4")})`);
  const alone = await until("The video never took its shape", (elements) => {
    const tile = labelled("Play The queue")(elements);
    return tile && Math.abs(tile.rect[2] / tile.rect[3] - 16 / 9) < 0.02 && tile;
  });
  assert.ok(alone.rect[3] > 300 && alone.rect[3] <= 480, `It is ${alone.rect[3]} px tall`);
  await nap(2000);
  await capture("media-one");
  await press("Play The queue");
  await until("The video never played", (elements) =>
    elements.some((e) => e.key === "player-elapsed" && e.text === "0:02"),
  );
  await capture("media-playing");
  await tap("player-larger");
  await wait({ key: "file-preview" });
  await until("The larger video never carried on", (elements) =>
    elements.some((e) => e.key === "player-elapsed" && /^0:0[3-9]$/.test(e.text)),
  );
  await capture("media-larger");
  await escape();
  await gone("file-preview");
  await until("Two copies of the video play", labelled("Play The queue"));
  const elapsed = (await shown()).find((e) => e.key === "player-elapsed");
  assert.match(elapsed.text, /^0:0[3-9]$/, "The video went back to its start");
  passed("A video plays in its place in the reply and carries on when opened larger");

  await press("Play The queue");
  await until("The video never went on", labelled("Pause The queue"));
  await answer(
    "Compare it with the old one",
    "two",
    `![Before](${at("tall.mp4")})\n\n![After](${at("wide.mp4")})\n\nThe new one is on the right.`,
  );
  await nap(600);
  await capture("media-two");

  await answer(
    "And every screen",
    "many",
    Object.entries(shapes)
      .map(([name, [, format]]) => `![Screen ${name}](${at(name + format)})`)
      .join("\n") + `\n\nThe same goes for [the notes](${at("notes.md")}).`,
  );
  await until("The last tile never stood for the rest", labelled("Open Screen six and 1 more"));
  await nap(600);
  await capture("media-many");
  assert.ok(!labelled("Pause The queue")(await shown()), "A video off the screen still plays");
  passed("Files next to each other share a block, and a video stops once it leaves the screen");

  await press("Open Screen two");
  await wait({ key: "file-preview" });
  const right = [
    { type: "key", name: "Right" },
    { type: "key-up", name: "Right" },
  ];
  await input(...Array.from({ length: 5 }, () => right).flat());
  await until("The arrows never reached the last one", (elements) =>
    elements.some((e) => e.key === "file-preview" && e.label === "Screen seven"),
  );
  await capture("media-stepped");
  await escape();
  await gone("file-preview");
  passed("The arrows step through every file of a message, the hidden ones too");

  await answer("Let me look closer", "closer", `![Every pixel](${at("detail.png")})`);
  await press("Open Every pixel");
  const fitted = (await until("The picture never opened", picture)).rect;
  await nap(400);
  await capture("media-zoom-fitted");
  const point = { x: fitted[0] + fitted[2] * 0.3, y: fitted[1] + fitted[3] * 0.4 };
  const click = () =>
    input({ type: "move", ...point }, { type: "down", ...point }, { type: "up", ...point });
  const zoomed = (scale) => (elements) => {
    const { rect } = picture(elements);
    const under = [(point.x - rect[0]) / rect[2], (point.y - rect[1]) / rect[3]];
    return (
      Math.abs(rect[2] / fitted[2] / scale - 1) < 0.02 &&
      (scale === 1 || (Math.abs(under[0] - 0.3) < 0.01 && Math.abs(under[1] - 0.4) < 0.01))
    );
  };
  await click();
  await until("A click never zoomed in", zoomed(1.5));
  await nap(400);
  await capture("media-zoom-click");
  for (let notch = 0; notch < 4; notch++) {
    await input({ type: "wheel", ...point, dx: 0, dy: 60 });
    await nap(120);
  }
  await until("The wheel never zoomed further", zoomed(1.5 * Math.exp(1.2)));
  await nap(400);
  await capture("media-zoom-wheel");
  assert.ok(!(await shown()).some((e) => e.key === "image-lightbox"), "A second window opened");
  await click();
  await until("A click never zoomed out", zoomed(1));
  await escape();
  await gone("file-preview");
  passed("An opened image zooms in place with a click and the wheel, around the pointer");

  await tap("attach");
  await input({ type: "file-dialog", paths: [at("five.png")] });
  await wait({ key: "attachment-preview-0" });
  await nap(600);
  await tap("attachment-preview-0");
  await wait({ key: "image-lightbox" });
  const { rect: small } = await until("The attachment never opened", picture);
  await nap(400);
  await capture("media-attachment-open");
  const middle = { x: small[0] + small[2] / 2, y: small[1] + small[3] / 2 };
  await input({ type: "wheel", ...middle, dx: 0, dy: 60 });
  await until("The attachment never zoomed", (e) => picture(e).rect[2] > small[2] * 1.3);
  await nap(400);
  await capture("media-attachment-zoomed");
  await tap("lightbox-close");
  await gone("image-lightbox");
  await tap("remove-attachment-0");
  passed("An attached image zooms the same way");

  await answer(
    "Anything else?",
    "documents",
    [
      `[Chime](${at("chime.wav")})`,
      `![Plan](${at("plan.pdf")})`,
      `[Frame times](${at("frame-times.csv")})`,
      `[Moving the queue](${at("notes.md")})`,
      `![The scan](${at("scan.tif")})`,
      `![The old recording](${at("gone.mp4")})`,
    ].join("\n\n"),
  );
  await wait({ text: "Unavailable" });
  await nap(600);
  const drawn = await capture("media-documents");
  for (const text of ["Before", "What changed", "The old recording"])
    assert.ok(
      drawn.some((e) => e.text === text),
      `No ${text} in the documents`,
    );
  await press("Open The scan");
  await wait({ key: "media-open", text: "Open image" });
  await capture("media-undrawable");
  await escape();
  await gone("file-preview");
  const scan = labelled("Open The scan")(await shown()).rect;
  assert.ok(scan[2] >= 200, `An image that can't be drawn is ${scan[2]} px wide`);
  await tap("player-toggle");
  await until("The recording never played", (elements) =>
    elements.some((e) => e.key === "player-elapsed" && e.text === "0:01"),
  );
  const ended = await until(
    "The recording never ended",
    (elements) => elements.some((e) => e.key === "player-elapsed" && e.text === "0:04") && elements,
  );
  const toggle = ended.find((e) => e.key === "player-toggle");
  assert.equal(toggle.label, "Play", "A recording heard to its end can't be played again");
  await tap("player-toggle");
  await until("The recording never played again", (elements) =>
    elements.some((e) => e.key === "player-elapsed" && e.text === "0:01"),
  );
  await press("Open Frame times");
  await wait({ key: "file-preview" });
  await nap(600);
  await capture("media-document-open");
  await escape();
  await gone("file-preview");
  passed(
    "Recordings play in the reply and again from their end, documents show how they start, and a lost file says so",
  );
  return { threadId };
}
