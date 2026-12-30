import * as NodeFS from "node:fs";

import { WORKSPACE_IMAGE_PREVIEW_EXTENSIONS } from "@unblock/orchestration-shared/mediaPreview";
import { VIDEO_FILE_EXTENSIONS } from "@unblock/orchestration-shared/video";
import { expect, it } from "vite-plus/test";

import { kindOf } from "../src/media.ts";

const source = new URL("../../../apps/app/views/file-kinds.js", import.meta.url);
const module: { exports?: { kinds: ReadonlyMap<string, string> } } = {};
new Function("module", NodeFS.readFileSync(source, "utf8"))(module);
const { kinds } = module.exports!;

const kernelKinds: Record<string, string> = { page: "html", pdf: "file" };

it("shows a file as the same kind in the app as in the kernel", () => {
  for (const [extension, kind] of kinds) {
    expect([extension, kindOf("shown." + extension)]).toEqual([
      extension,
      kernelKinds[kind] ?? kind,
    ]);
  }
  for (const extension of WORKSPACE_IMAGE_PREVIEW_EXTENSIONS)
    expect([extension, kinds.get(extension.slice(1))]).toEqual([extension, "image"]);
  for (const extension of VIDEO_FILE_EXTENSIONS)
    expect([extension, kinds.get(extension)]).toEqual([extension, "video"]);
});
