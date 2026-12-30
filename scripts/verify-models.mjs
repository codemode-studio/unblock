import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A corner of a box with no two sides alike, so that every turn shows. */
const corner = (at) => [at & 1 ? 1 : -1, at & 2 ? 0.7 : -0.7, at & 4 ? 0.3 : -0.3];
const faces = [
  [0, 4, 6, 2],
  [1, 3, 7, 5],
  [0, 1, 5, 4],
  [2, 6, 7, 3],
  [0, 2, 3, 1],
  [4, 5, 7, 6],
];
const triangles = faces.flatMap(([a, b, c, d]) => [
  [a, b, c],
  [a, c, d],
]);

/** A box as a glTF whose geometry is in a file beside it. */
function gltf(geometry) {
  const positions = Float32Array.from(triangles.flat().flatMap(corner));
  writeFileSync(geometry, Buffer.from(positions.buffer));
  const count = positions.length / 3;
  return JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.9, 0.2, 0.05, 1] } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: "VEC3", min: corner(0), max: corner(7) },
    ],
    bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
    buffers: [{ uri: "crate%20one.bin", byteLength: positions.byteLength }],
  });
}

const stl = () =>
  `solid crate\n${triangles
    .map(
      (of) =>
        `facet normal 0 0 0\nouter loop\n${of
          .map((at) => `vertex ${corner(at).join(" ")}`)
          .join("\n")}\nendloop\nendfacet`,
    )
    .join("\n")}\nendsolid crate\n`;

const obj = () =>
  [
    "mtllib crate.mtl",
    ...Array.from({ length: 8 }, (_, at) => `v ${corner(at).join(" ")}`),
    "usemtl green",
    ...triangles.map((of) => `f ${of.map((at) => at + 1).join(" ")}`),
  ].join("\n");

const key = (name) => [
  { type: "key", name },
  { type: "key-up", name },
];

const middle = ([x, y, width, height]) => ({ x: x + width / 2, y: y + height / 2 });

/** How much of the picture `one` isn't what `other` has there. */
const differing = (one, other) => {
  let count = 0;
  for (let index = 0; index < one.length; index += 3)
    if (Math.abs(one[index] - other(index)) + Math.abs(one[index + 1] - other(index + 1)) > 60)
      count++;
  return (count * 3) / one.length;
};
const drawnIn = (image) => differing(image, (index) => image[index % 3]);
const changed = (before, after) => differing(before, (index) => after[index]);

/** Shows 3D models in a thread as its agent, then turns, moves and opens them as a person does. */
export async function checkModels(tools) {
  const { call, run, nextTurn, finish, passed, modelSelection, repo } = tools;
  const { wait, gone, tap, input, capture, type } = tools;
  const folder = join(repo, "models");
  mkdirSync(folder, { recursive: true });
  const at = (name) => join(folder, name);
  writeFileSync(at("crate.gltf"), gltf(at("crate one.bin")));
  writeFileSync(at("crate.stl"), stl());
  writeFileSync(at("crate.obj"), obj());
  writeFileSync(at("crate.mtl"), "newmtl green\nKd 0.05 0.7 0.1\n");
  writeFileSync(at("lost.gltf"), gltf(at("gone.bin")).replace("crate%20one", "gone"));
  rmSync(at("gone.bin"));

  const { threadId } = await run("threads.create", {
    folder: repo,
    title: "Model the crate",
    modelSelection,
    accessMode: "auto-accept-edits",
  });
  await nap(1000);
  await tap(threadId);
  await wait({ key: "composer-" + threadId });
  const answer = async (question, itemId, text) => {
    await type(threadId, question);
    await tap("send");
    await finish(await nextTurn(threadId), itemId, text);
  };
  const shown = async () => (await call("tree")).tree.elements.filter((e) => !e.exiting);
  const until = async (what, holds) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const held = await holds();
      if (held) return held;
      assert.ok(Date.now() < deadline, what);
      await nap(100);
    }
  };
  const frameOf = async (id) =>
    (await shown()).find((e) => e.key?.startsWith("html-page-frame-") && e.key.includes(id));

  /** The pixels a model's place has, as red, green and blue. */
  const pixels = async (rect) => {
    const path = at("window.png");
    rmSync(path, { force: true });
    await call("clock", { mode: "virtual", advance: 1 / 30 });
    await call("snap", { path });
    await call("clock", { mode: "wall" });
    const { scale } = (await call("tree")).tree;
    const [x, y, width, height] = rect.map((side) => Math.round(side * scale));
    const crop = `-vf crop=${width - 60}:${height - 60}:${x + 30}:${y + 30}`;
    return execFileSync(
      "ffmpeg",
      ["-v", "error", "-i", path, ...crop.split(" "), ..."-f rawvideo -pix_fmt rgb24 -".split(" ")],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  };
  const drawn = (id) => {
    let last;
    return until(`${id} never drew itself`, async () => {
      const frame = await frameOf(id);
      if (!frame) return null;
      const image = await pixels(frame.rect);
      const settled = last?.equals(image);
      last = image;
      return settled && drawnIn(image) > 0.08 && { rect: frame.rect, image };
    });
  };

  await answer("Show me the crate", "alone", `Here it is:\n\n![The crate](${at("crate.gltf")})`);
  const alone = await drawn("alone");
  await capture("models-one");
  const from = middle(alone.rect);
  const drag = async (button, by) => {
    await input({ type: "move", ...from });
    await nap(200);
    await input(
      { type: "down", button, ...from },
      ...[0.25, 0.5, 0.75, 1].map((part) => ({ type: "move", x: from.x + by * part, y: from.y })),
      { type: "up", button, x: from.x + by, y: from.y },
    );
  };
  const seen = async () => {
    await nap(900);
    return pixels(alone.rect);
  };
  await drag("primary", 120);
  const turned = await seen();
  assert.ok(changed(alone.image, turned) > 0.02, "Dragging the model never turned it");
  await drag("secondary", 160);
  const moved = await seen();
  assert.ok(changed(turned, moved) > 0.05, "Dragging with the right button never moved it");
  await input({ type: "magnify", ...from, delta: 0.5 });
  const nearer = await seen();
  assert.ok(drawnIn(nearer) > drawnIn(moved) * 1.2, "A pinch never brought it nearer");
  await capture("models-turned");
  passed("A model draws itself in the thread, and turns, moves and comes nearer");

  await answer(
    "And the other formats",
    "both",
    `![As STL](${at("crate.stl")})\n![As OBJ](${at("crate.obj")})\n![Lost](${at("lost.gltf")})`,
  );
  const [first, second] = [await drawn("both-0"), await drawn("both-1")];
  assert.equal(first.rect[1], second.rect[1], "Two models aren't beside each other");
  const greys = Array(16).fill(0);
  for (let index = 0; index < first.image.length; index += 3) greys[first.image[index] >> 4]++;
  const sides = greys.filter((count) => count * 3 > first.image.length * 0.03);
  assert.ok(sides.length > 2, "The STL's sides all have one shade");
  const green = second.image.filter((_, index) => index % 3 === 1);
  assert.ok(
    green.some((value) => value > 120),
    "The OBJ lost its material",
  );
  await wait({ text: "lost.gltf needs gone.bin, which isn't there." });
  await nap(600);
  await capture("models-beside");
  passed("Two models stand beside each other, and one with a part missing says which");

  const over = middle(first.rect);
  await input({ type: "move", ...over });
  await input({ type: "wheel", ...over, dx: 0, dy: 200 });
  await until("The wheel over a model never scrolled the thread", async () => {
    const now = await frameOf("both-0");
    return !now || now.rect[1] > first.rect[1] + 60;
  });
  await input({ type: "wheel", ...over, dx: 0, dy: -2000 });
  await nap(600);

  const { rect: place } = await frameOf("both-0");
  await input({ type: "move", ...middle(place) });
  const open = await until("The model has no button for full screen", async () =>
    (await shown()).find(
      (e) => e.label === "Open full screen" && e.key.includes("both-0") && e.opacity > 0,
    ),
  );
  const press = middle(open.rect);
  await input({ type: "move", ...press }, { type: "down", ...press }, { type: "up", ...press });
  await wait({ key: "file-preview" });
  const large = await drawn("crate.stl");
  await nap(500);
  const whole = await pixels(large.rect);
  await capture("models-larger");
  const inside = middle(large.rect);
  await input({ type: "move", ...inside }, { type: "wheel", ...inside, dx: 0, dy: 300 });
  await nap(900);
  assert.ok(
    drawnIn(await pixels(large.rect)) > drawnIn(whole) * 1.2,
    "The wheel never brought the larger model nearer",
  );
  await input(...key("Right"));
  await drawn("crate.obj");
  await input(...key("Escape"));
  await gone("file-preview");
  passed("The wheel scrolls the thread over a model, and brings one opened larger nearer");
  return { threadId };
}
