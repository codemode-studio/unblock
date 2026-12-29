import { describe, expect, it } from "vite-plus/test";

import { highlightsOf, notesOf, readHighlights, releaseBefore } from "./generate-release-notes.ts";
import { readNotes } from "./release-notes.ts";
import { releases } from "./release-tags.ts";

const commit = (subject: string, author = "Ada") => ({ subject, author, body: "" });
const answer = (commits: ReadonlyArray<number>) =>
  JSON.stringify({ highlights: [{ label: "Drafts", detail: "They stay.", commits }] });

describe("a release's notes", () => {
  it("read in the app as they were written, without the folded changelog", () => {
    const commits = [
      commit("feat(threads): open long threads at once"),
      commit("fix(web): keep drafts (#2)", "Grace"),
      commit("perf: read less (#3)", "renovate[bot]"),
      commit("docs: say more"),
    ];
    const body = notesOf("v0.2.0", "v0.1.0", commits, highlightsOf(commits));
    expect(readNotes(body)).toEqual({
      stats: "4 changes from 2 contributors",
      items: [{ label: "Threads", text: "Open long threads at once." }],
      footer: "Plus 2 more bug fixes and performance improvements.",
    });
  });

  it("say how many fixes there are when nothing is worth a bullet", () => {
    const commits = [commit("fix: one"), commit("fix: two")];
    expect(readNotes(notesOf("v0.2.0", "v0.1.0", commits, []))).toEqual({
      stats: "2 changes from 1 contributor",
      items: [],
      footer: "2 bug fixes.",
    });
  });

  it("take GitHub's own list when nothing better was written", () => {
    const body = "## What's Changed\n* fix: keep [drafts](https://x.y) by @someone in `web`\n";
    expect(readNotes(body)).toEqual({
      items: [{ text: "fix: keep drafts by @someone in web" }],
    });
  });

  it("refuse a model's highlight about a commit that isn't in the release", () => {
    expect(readHighlights(answer([2]), 2)).toHaveLength(1);
    expect(readHighlights(answer([3]), 2)).toBeUndefined();
    expect(readHighlights("Here you go:", 2)).toBeUndefined();
  });

  it("cover everything since the last release the same track offered", () => {
    const list = releases(
      ["v0.1.0", "v0.2.0-nightly.1", "v0.2.0-nightly.2"].map((tag) => ({ tag, commit: "" })),
    );
    expect(releaseBefore(list, "v0.2.0-nightly.2")?.tag).toBe("v0.2.0-nightly.1");
    expect(releaseBefore(list, "v0.2.0")?.tag).toBe("v0.1.0");
  });
});
