import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";

import {
  invoke,
  invokeAs,
  repository,
  scripted,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { computer, link, SLOW } from "./sync-kernels.ts";

interface Place {
  readonly without?: ReadonlyArray<string>;
  readonly path: string;
  readonly sizeBytes: number;
  readonly head?: string;
  readonly held?: true;
}

it(
  "copies a file a linked machine's thread shows here whole, again only once it changed, and only as far as the link reaches",
  SLOW,
  async () => {
    const [here, studio] = await Promise.all([computer("macbook"), computer("studio")]);
    await link(here, studio, "studio", "full-access");
    const folder = repository(NodePath.join(studio.home, "monodrive"));
    const shot = NodePath.join(studio.home, "scratchpad", "shot.png");
    NodeFS.mkdirSync(NodePath.dirname(shot));
    const large = NodeCrypto.randomBytes(7_000_000);
    NodeFS.writeFileSync(shot, large);
    const { threadId } = await studio.run(
      invoke<{ threadId: string }>("threads.create", {
        folder,
        workspace: { type: "folder" },
        modelSelection: scripted,
        accessMode: "full-access",
      }),
    );
    const file = (path: string) =>
      invoke<Place>("threads.file", { threadId, path, machine: "studio" });

    const first = await here.run(file(shot));
    expect(first.path.startsWith(here.home)).toBe(true);
    expect(NodePath.basename(first.path)).toBe("shot.png");
    expect(NodeFS.readFileSync(first.path).equals(large)).toBe(true);
    const copiedAt = NodeFS.statSync(first.path).mtimeMs;
    expect((await here.run(file(shot))).path).toBe(first.path);
    expect(NodeFS.statSync(first.path).mtimeMs).toBe(copiedAt);

    NodeFS.writeFileSync(shot, "changed");
    const changed = await here.run(file(shot));
    expect(NodeFS.readFileSync(changed.path, "utf8")).toBe("changed");

    const clip = NodePath.join(studio.home, "scratchpad", "clip.mp4");
    NodeFS.writeFileSync(clip, "clip");
    const video = await here.run(file(clip));
    expect(NodePath.dirname(video.path)).not.toBe(NodePath.dirname(changed.path));
    expect(NodeFS.readFileSync(video.path, "utf8")).toBe("clip");

    const times = NodePath.join(studio.home, "scratchpad", "times.csv");
    NodeFS.writeFileSync(times, "é".repeat(2000));
    expect((await here.run(file(times))).head).toBe("é".repeat(1024));
    NodeFS.truncateSync(clip, 65 * 1024 * 1024);
    const glance = { threadId, path: clip, machine: "studio", glance: true };
    expect(await here.run(invoke<Place>("threads.file", glance))).toMatchObject({
      path: clip,
      held: true,
    });

    const missing = NodePath.join(studio.home, "scratchpad", "none.png");
    expect(await here.run(why(file(missing)))).toContain("There is no file to show at");

    await studio.run(
      Effect.gen(function* () {
        const text = `![Shot](${shot})`;
        const { sequence } = yield* invoke<{ sequence: number }>("threads.send", {
          threadId,
          text: "Show me",
        });
        const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
        yield* invoke("scripted.text", { turn, itemId: "shot", text, completed: true });
        yield* invoke("scripted.complete", { turn });
        yield* invoke("threads.wait", { threadId, afterSequence: sequence, timeoutSeconds: 60 });
      }),
    );
    const listed = (from: ScriptedKernel) =>
      from
        .run(
          invoke<{ output: { media: ReadonlyArray<{ sizeBytes: number | null }> } }>(
            "machines.call",
            { machine: "studio", command: "threads.media", input: { threadId } },
          ),
        )
        .then(({ output }) => output.media.map(({ sizeBytes }) => sizeBytes));
    expect(await listed(here)).toEqual(["changed".length]);

    const limited = await computer("limited");
    await link(limited, studio, "studio", "auto-accept-edits");
    expect(await listed(limited)).not.toContain("changed".length);
    expect(await limited.run(why(file(shot)))).toContain("There is no file to show at");
  },
);

it(
  "shows a page its thread's agent made, here and on a linked machine, and takes none it may not read or that has no height of its own",
  SLOW,
  async () => {
    // Without a browser a page is shown at the height its agent gave.
    vi.stubEnv("UNBLOCK_CHROMIUM", "/nonexistent/chromium");
    try {
      const [here, studio] = await Promise.all([computer("macbook"), computer("studio")]);
      await link(here, studio, "studio", "read-only");
      const folder = repository(NodePath.join(studio.home, "monodrive"));
      const { threadId } = await studio.run(
        invoke<{ threadId: string }>("threads.create", {
          folder,
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      );
      const show = (level: "read-only" | "full-access", page: object) =>
        invokeAs<{ htmlRender: { attachmentId: string; height: number } }>(
          { who: "agent", level, thread: threadId },
          "threads.renderHtml",
          { title: "Latency", height: 240, ...page },
        );
      const secret = NodePath.join(studio.home, "page.html");
      NodeFS.writeFileSync(secret, "<!doctype html><p>From a file</p>");
      const { htmlRender } = await studio.run(show("read-only", { html: "<p>98 ms</p>" }));
      expect(htmlRender.height).toBe(240);
      const page = { threadId, path: htmlRender.attachmentId, page: true };
      const own = await studio.run(invoke<Place>("threads.file", page));
      const copy = await here.run(invoke<Place>("threads.file", { ...page, machine: "studio" }));
      expect(NodeFS.readFileSync(own.path, "utf8")).toContain("<p>98 ms</p>");
      expect(copy.path.startsWith(here.home)).toBe(true);
      expect(NodeFS.readFileSync(copy.path)).toEqual(NodeFS.readFileSync(own.path));

      expect(await studio.run(why(show("read-only", { path: secret })))).toContain("full access");
      expect((await studio.run(show("full-access", { path: secret }))).htmlRender.height).toBe(240);
      const tall = { html: "<div style='height:100vh'></div>" };
      expect(await studio.run(why(show("read-only", tall)))).toContain("vh");
      const outside = { ...page, path: secret };
      expect(await studio.run(why(invoke("threads.file", outside)))).toContain("no file to show");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

const buffers = (uri: string) => JSON.stringify({ buffers: [{ uri }], images: [] });
const data = (type: string, text: string) =>
  `data:${type};base64,${Buffer.from(text).toString("base64")}`;

const glbChunk = (type: string, text: string, pad: string) => {
  const body = text.padEnd(Math.ceil(text.length / 4) * 4, pad);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return size.toString("latin1") + type + body;
};

const glb = (model: object, binary: string) => {
  const chunks = glbChunk("JSON", JSON.stringify(model), " ") + glbChunk("BIN\0", binary, "\0");
  const start = Buffer.from("glTF\u0002\0\0\0\0\0\0\0", "latin1");
  start.writeUInt32LE(12 + chunks.length, 8);
  return Buffer.concat([start, Buffer.from(chunks, "latin1")]);
};

it(
  "makes a 3D model one file with its parts inside, here and on a linked machine, takes no part from outside, and exports Blender's",
  SLOW,
  async () => {
    const tools = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-blender-"));
    const blender = NodePath.join(tools, "blender");
    const exporter = `#!/bin/sh
case "$*" in *broken.blend*) exit 1;; esac
for last; do :; done
folder=$(dirname "$4")
case "$last" in
*blend_paths*)
  to=$(printf %s "$last" | sed -n 's/^open("\\([^"]*\\)".*/\\1/p')
  printf '["%s/skin.png", "%s/gone.png", "%s/brushes.blend"]' "$folder" "$folder" "$folder" > "$to" ;;
*)
  to=$(printf %s "$last" | sed 's/.*filepath="\\([^"]*\\)".*/\\1/')
  { printf 'exported with '; cat "$folder/skin.png"; } > "$to" ;;
esac
`;
    NodeFS.writeFileSync(blender, exporter, { mode: 0o755 });
    vi.stubEnv("UNBLOCK_BLENDER", blender);
    try {
      const [here, studio] = await Promise.all([computer("macbook"), computer("studio")]);
      await link(here, studio, "studio", "full-access");
      const folder = repository(NodePath.join(studio.home, "monodrive"));
      const write = (name: string, text: string | Buffer) => {
        const path = NodePath.join(folder, name);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, text);
      };
      NodeFS.writeFileSync(NodePath.join(studio.home, "outside.bin"), "outside");
      write("the parts/crate.bin", "geometry");
      write("skin.png", "skin");
      write(
        "crate.gltf",
        JSON.stringify({
          buffers: [{ uri: "the%20parts/crate.bin" }],
          images: [{ uri: "skin.png" }, { uri: "gone.png" }, { bufferView: 0 }],
        }),
      );
      write("outside.gltf", buffers("../outside.bin"));
      write("secret.gltf", buffers("../.env"));
      write("crate.obj", "mtllib crate.mtl\nmtllib looks/wood.mtl\nv 0 0 0\n");
      write(
        "crate.mtl",
        "newmtl a\nmap_Kd -s 2 2 2 -clamp on C:\\art\\skin.png\nmap_Bump no.png\n",
      );
      write("looks/wood.mtl", "newmtl b\nmap_Kd images/wood.png\n");
      write("looks/images/wood.png", "wood");
      write(
        "crate.glb",
        glb({ buffers: [{ byteLength: 4 }, { uri: "the%20parts/crate.bin" }] }, "1234"),
      );
      write("alone.glb", glb({ buffers: [{ byteLength: 4 }] }, "1234"));
      write("crate.blend", "blend");
      write("broken.blend", "blend");
      const { threadId } = await studio.run(
        invoke<{ threadId: string }>("threads.create", {
          folder,
          workspace: { type: "folder" },
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      );
      const model = (path: string) => ({ threadId, path, model: true });
      const far = (path: string) =>
        invoke<Place>("threads.file", { ...model(path), machine: "studio" });

      const gltf = await here.run(far("crate.gltf"));
      expect(gltf.path.startsWith(here.home)).toBe(true);
      const whole = JSON.parse(NodeFS.readFileSync(gltf.path, "utf8"));
      expect(whole.buffers).toEqual([{ uri: data("application/octet-stream", "geometry") }]);
      expect(whole.images[0]).toEqual({ uri: data("image/png", "skin") });
      expect(whole.images[1].uri).toMatch(/^data:image\/png/);
      expect(whole.images[2]).toEqual({ bufferView: 0 });
      expect(gltf.without).toEqual(["gone.png"]);

      write("the parts/crate.bin", "other geometry");
      const again = await here.run(far("crate.gltf"));
      expect(NodeFS.readFileSync(again.path, "utf8")).toContain(
        data("application/octet-stream", "other geometry"),
      );

      const binary = await here.run(far("crate.glb"));
      expect(NodeFS.readFileSync(binary.path)).toEqual(
        glb(
          {
            buffers: [
              { byteLength: 4 },
              { uri: data("application/octet-stream", "other geometry") },
            ],
          },
          "1234",
        ),
      );
      expect((await studio.run(invoke<Place>("threads.file", model("alone.glb")))).path).toBe(
        NodePath.join(NodeFS.realpathSync(folder), "alone.glb"),
      );

      const crate = await here.run(far("crate.obj"));
      expect(crate.without).toEqual(["no.png"]);
      const obj = NodeFS.readFileSync(crate.path, "utf8");
      const [, library = ""] = obj.match(/^mtllib data:text\/plain;base64,(\S+)$/m) ?? [];
      expect(Buffer.from(library, "base64").toString()).toBe(
        `newmtl a\nmap_Kd -s 2 2 2 ${data("image/png", "skin")}\n\n\nnewmtl b\nmap_Kd ${data("image/png", "wood")}\n`,
      );

      const blend = await here.run(far("crate.blend"));
      expect(NodePath.basename(blend.path)).toBe("crate.glb");
      expect(NodeFS.readFileSync(blend.path, "utf8")).toBe("exported with skin");
      expect(blend.without).toEqual(["gone.png"]);
      write("skin.png", "new skin");
      const painted = await here.run(far("crate.blend"));
      expect(NodeFS.readFileSync(painted.path, "utf8")).toBe("exported with new skin");
      expect(await here.run(why(far("broken.blend")))).toBe(
        "threads.file failed: Blender couldn't export broken.blend.",
      );

      const limited = { who: "person", level: "read-only" } as const;
      expect(
        await studio.run(why(invokeAs(limited, "threads.file", model("outside.gltf")))),
      ).toContain("needs ../outside.bin, which isn't there");
      expect(await here.run(why(far("secret.gltf")))).toContain("needs ../.env");
      expect(
        await studio.run(why(invokeAs(limited, "threads.file", model("crate.blend")))),
      ).toContain("needs a link with full access");
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(tools, { recursive: true, force: true });
    }
  },
);
