import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { bunzip2 } from "../src/bunzip2.ts";
import * as Decoder from "../src/decoder.ts";

let home: string;
beforeEach(() => {
  home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "un-decoder-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  NodeFS.rmSync(home, { recursive: true, force: true });
});

describe("Cisco's decoder", () => {
  it("unpacks what bzip2 packed, runs and all", () => {
    const packed =
      "QlpoOTFBWSZTWTQrpAsAAAjRgEAQRAA7abbAIAAxTCaaA0xCtNGh6hoHqMymOXuKIgARYO699ontBEmHxdyRThQkDQrpAsA=";
    expect(bunzip2(Buffer.from(packed, "base64")).toString()).toBe(
      `${"a".repeat(40)} the quick brown fox aaaa bbbb\n`,
    );
  });

  it("keeps nothing but the exact file from Cisco, and says why it has none", async () => {
    const decoder = Decoder.make(home);
    vi.stubGlobal("fetch", async () => new Response(NodeCrypto.randomBytes(64)));
    await expect(decoder.get()).rejects.toThrow("isn't the decoder Unblock was built with");
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(decoder.get()).rejects.toThrow("ciscobinary.openh264.org can't be reached");
    expect(NodeFS.readdirSync(home)).toEqual([]);
    NodeFS.mkdirSync(NodePath.join(home, "cache"));
    NodeFS.writeFileSync(NodePath.join(home, "cache", "libopenh264.so"), "something else");
    expect(decoder.isThere()).toBe(false);
  });
});
