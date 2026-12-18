// Cases for the nightly gate and the stable promotion follow T3 Code
// (https://github.com/pingdotgg/t3code), .github/scripts/check-nightly-release.test.cjs at
// commit c3c0c17bf48d490379badcf65b8960048fc29136.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration-shared/LICENSE-T3CODE.

import { describe, expect, it } from "vite-plus/test";

import { newest, nextNightly, promote, releases, versionOf } from "./release-tags.ts";

const tagged = releases([
  { tag: "v0.1.0", commit: "a" },
  { tag: "v0.1.1-nightly.1", commit: "b" },
  { tag: "v0.1.1-nightly.2", commit: "c" },
  { tag: "v0.1.1-nightly.10", commit: "d" },
  { tag: "v0.1.1-rc.1", commit: "x" },
  { tag: "nightly", commit: "y" },
]);

const history = ["a", "b", "c", "d", "e"];
const isAncestor = (ancestor: string, descendant: string) =>
  history.includes(ancestor) &&
  history.includes(descendant) &&
  history.indexOf(ancestor) <= history.indexOf(descendant);

describe("a track's newest release", () => {
  it("is the highest stable tag on stable and the highest of any tag on nightly", () => {
    expect(newest(tagged, "stable")?.tag).toBe("v0.1.0");
    expect(newest(tagged, "nightly")?.tag).toBe("v0.1.1-nightly.10");
  });

  it("is the release itself on nightly once a nightly's version ships", () => {
    const shipped = [...tagged, ...releases([{ tag: "v0.1.1", commit: "d" }])];
    expect(newest(shipped, "nightly")?.tag).toBe("v0.1.1");
    expect(versionOf(shipped, "d")?.tag).toBe("v0.1.1");
  });

  it("is missing when no tag is a release", () => {
    expect(newest(releases([{ tag: "nightly", commit: "y" }]), "nightly")).toBeUndefined();
  });
});

describe("the next nightly", () => {
  it("previews the version after the newest stable release, numbered after the last nightly", () => {
    expect(nextNightly(tagged, "e", isAncestor)).toEqual({ tag: "v0.1.1-nightly.11", commit: "e" });
  });

  it("starts at 0.0.1-nightly.1 with no tags, and at .1 again after a stable release", () => {
    expect(nextNightly([], "a", isAncestor)).toEqual({ tag: "v0.0.1-nightly.1", commit: "a" });
    const shipped = [...tagged, ...releases([{ tag: "v0.1.1", commit: "d" }])];
    expect(nextNightly(shipped, "e", isAncestor)).toEqual({ tag: "v0.1.2-nightly.1", commit: "e" });
  });

  it("skips a commit that is not ahead of the last nightly", () => {
    for (const candidate of ["d", "c", "z"]) {
      expect(nextNightly(tagged, candidate, isAncestor)).toEqual({
        skip: `${candidate} is not ahead of v0.1.1-nightly.10.`,
      });
    }
  });
});

describe("a stable release", () => {
  it("promotes the latest nightly's commit as the version it previewed, or as the one asked for", () => {
    expect(promote(tagged)).toEqual({ tag: "v0.1.1", commit: "d", from: "v0.1.1-nightly.10" });
    expect(promote(tagged, "v0.2.0")).toEqual({
      tag: "v0.2.0",
      commit: "d",
      from: "v0.1.1-nightly.10",
    });
  });

  it("refuses with no nightly, a version that is not one, an old version and a commit already shipped", () => {
    expect(() => promote(releases([{ tag: "v0.1.0", commit: "a" }]))).toThrow("no nightly yet");
    expect(() => promote(tagged, "0.2")).toThrow("0.2 is not a version such as 1.2.3.");
    expect(() => promote(tagged, "0.1.0")).toThrow("0.1.0 is not newer than v0.1.0.");
    const shipped = [...tagged, ...releases([{ tag: "v0.1.1", commit: "d" }])];
    expect(() => promote(shipped, "0.1.2")).toThrow("v0.1.1-nightly.10 already shipped as v0.1.1.");
  });
});
