import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { afterAll, describe, expect, it } from "vite-plus/test";

import * as Bundle from "../src/bundle.ts";

const file = (path: string, text: string | Uint8Array = "x"): Bundle.File => ({
  path,
  isProgram: false,
  bytes: Buffer.from(text),
});
const SCRATCH = NodePath.resolve(import.meta.dirname, "../../../.scratch/tmp");
const folders: Array<string> = [];
afterAll(async () => {
  for (const folder of folders) await NodeFS.rm(folder, { recursive: true });
});

// Made here, so that no scanner takes this file for a leak.
const made = (start: string, length: number) => start + "aB3".repeat(20).slice(0, length);

describe("the files of an extension on their way to another computer", () => {
  it("are the same text in any order, and come out as they went in", async () => {
    const files = [
      file("src/index.ts", new Uint8Array([0, 255, 10])),
      { ...file("bin/tool"), isProgram: true },
    ];
    await NodeFS.mkdir(SCRATCH, { recursive: true });
    const folder = await NodeFS.mkdtemp(NodePath.join(SCRATCH, "bundle-"));
    folders.push(folder);
    await Bundle.writeInto(folder, Bundle.unpack(Bundle.pack(files))!);

    expect(Bundle.pack(files.toReversed())).toEqual(Bundle.pack(files));
    expect(Bundle.pack(await Bundle.readFrom(folder))).toEqual(Bundle.pack(files));
  });

  it("stay when they take more than 8 MB", () => {
    const [half, more] = [new Uint8Array(4 * 1024 * 1024), new Uint8Array(4 * 1024 * 1024 + 1)];
    expect(Bundle.problemWith([file("a", half), file("b", half)])).toBeUndefined();
    expect(Bundle.problemWith([file("a", half), file("b", more)])).toContain("more than 8 MB");
  });

  it.each([
    made("ghp_", 36),
    made("github_pat_", 60),
    made("glpat-", 20),
    made("npm_", 36),
    made("sk-ant-", 40),
    made("sk-", 48),
    made("xoxb-", 30),
    `AKIA${"A1".repeat(8)}`,
    made("AIza", 35),
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
  ])("stay when one of them has a token such as %s", (token) => {
    const files = [file("a.ts"), file("src/b.ts", `const key = "${token}";`)];
    expect(Bundle.problemWith(files)).toContain("src/b.ts has a secret in it");
  });

  it("go when they only look a little like they had one", () => {
    const text = `sk-button-in-the-toolbar-of-the-page risk-assessment-of-long-names-in-the-source ghp_ AKIA desk-${"a".repeat(40)}`;
    expect(Bundle.problemWith([file("a.ts", text)])).toBeUndefined();
  });

  it.each([
    "../outside",
    "/etc/hosts",
    "src/../../up",
    "src//double",
    "./here",
    "",
    ".git/hooks/pre-commit",
    "src/.GIT/config",
    "src\\windows",
    "C:file",
    "nul\0byte",
  ])("are refused as a whole when one is called %j", (path) => {
    expect(Bundle.unpack(Bundle.pack([file("ok"), file(path)]))).toBeUndefined();
  });

  it("are refused when two are one file on this disk", async () => {
    const folder = await NodeFS.mkdtemp(NodePath.join(SCRATCH, "bundle-"));
    folders.push(folder);
    await expect(Bundle.writeInto(folder, [file("a"), file("a")])).rejects.toThrow("EEXIST");
  });

  it("are dropped oldest first past 200 MB, but never those that wait, which leaves no room", () => {
    const MB = 1024 * 1024;
    const all = Array.from({ length: 5 }, (_, at) => ({ name: `v${at}`, size: 60 * MB, at }));
    expect(Bundle.tidy(all, new Set(["v0"]))).toEqual({ drop: ["v2", "v1"], room: 140 * MB });
    const waiting = new Set(["v0", "v1", "v2", "v3"]);
    const { drop, room } = Bundle.tidy(all, waiting);
    expect(drop).toEqual(["v4"]);
    expect(room).toBeLessThan(0);
  });
});
