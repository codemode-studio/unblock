import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { invoke, repository, scripted, why } from "./scripted-kernel.ts";
import { computer, link, SLOW } from "./sync-kernels.ts";

interface Image {
  readonly path: string;
  readonly sizeBytes: number;
}

it(
  "copies an image a linked machine's thread shows here whole, again only once it changed, and only as far as the link reaches",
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
    const image = (path: string) =>
      invoke<Image>("threads.image", { threadId, path, machine: "studio" });

    const first = await here.run(image(shot));
    expect(first.path.startsWith(here.home)).toBe(true);
    expect(NodeFS.readFileSync(first.path).equals(large)).toBe(true);
    const copiedAt = NodeFS.statSync(first.path).mtimeMs;
    expect((await here.run(image(shot))).path).toBe(first.path);
    expect(NodeFS.statSync(first.path).mtimeMs).toBe(copiedAt);

    NodeFS.writeFileSync(shot, "changed");
    const changed = await here.run(image(shot));
    expect(NodeFS.readFileSync(changed.path, "utf8")).toBe("changed");

    const missing = NodePath.join(studio.home, "scratchpad", "none.png");
    expect(await here.run(why(image(missing)))).toContain("There is no image you may read at");

    const limited = await computer("limited");
    await link(limited, studio, "studio", "auto-accept-edits");
    expect(await limited.run(why(image(shot)))).toContain("There is no image you may read at");
  },
);
