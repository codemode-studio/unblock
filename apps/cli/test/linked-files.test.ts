import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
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
