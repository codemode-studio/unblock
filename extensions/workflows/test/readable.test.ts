import { describe, expect, it } from "vite-plus/test";

import * as Readable from "../src/readable.ts";

const titled = (name: string) => Readable.titleOf([], { name, kind: "step", status: "completed" });

describe("what a person reads of a result", () => {
  it.each([
    ["text as it is", "Nothing to release\n", "Nothing to release"],
    ["a list", ["One", "Two"], "- One\n- Two"],
    [
      "facts without ids",
      { tag: "v1", filesChanged: 3, pushed: true, runId: "r-1", id: 7, prUrl: "https://a.b/1" },
      "- Tag: v1\n- Files changed: 3\n- Pushed: Yes\n- PR URL: https://a.b/1",
    ],
    [
      "a list of things",
      [{ title: "Fix login", number: 12, threadId: "t" }, { name: "Docs" }],
      "- Fix login · Number: 12\n- Docs",
    ],
    ["the one field that says something", { notes: "- A\n- B", commitId: "x" }, "- A\n- B"],
    [
      "a log apart from the facts",
      { exitCode: 1, stdout: "473 passed\n1 failed" },
      "- Exit code: 1\n\n**Stdout**\n\n```text\n473 passed\n1 failed\n```",
    ],
    ["JSON an agent answered with as text", '{"merged": ["#1", "#2"]}', "- #1\n- #2"],
    ["JSON the journal cut short", '{"merged":["#1","#2…', "Too long to show here."],
    ["text the journal cut short", '"## Notes\\n\\n- One\\n- T\\u00…', "## Notes\n\n- One\n- T…"],
    ["JSON the journal cut short as text", '"{\\"merged\\":[\\"#1…', "Too long to show here."],
    ["a bracketed note", "[1] See the log", "[1] See the log"],
    ["nothing at all", { id: "x", detail: null }, null],
  ])("shows %s", (_, value, shown) => {
    expect(Readable.textOf(value)).toBe(shown);
  });

  it("closes a log it cuts", () => {
    const text = Readable.textOf({ exitCode: 0, stdout: "line\n".repeat(2_000) }) ?? "";
    expect(text.length).toBeLessThan(4_100);
    expect(text.match(/```/g)).toHaveLength(2);
  });
});

describe("a step's title", () => {
  it("comes from its name when the outline leaves it out", () => {
    expect(["run-checks", "mergePr-2", "ci_status", "land/9f86d081884c"].map(titled)).toEqual([
      "Run checks",
      "Merge PR 2",
      "CI status",
      "Land",
    ]);
  });

  it("does not say a step succeeded when it came back as failed", () => {
    const outline = [
      { name: "checks", kind: "step", title: "Run the checks", done: "Checks passed" },
    ] as const;
    const step = {
      name: "checks",
      kind: "step",
      status: "completed",
      attempts: 1,
      detail: null,
      threadId: null,
      environmentId: null,
      result: { outcome: "failed", reason: "1 failed" },
      said: null,
      startedAt: "",
      endedAt: "",
    } as const;
    expect(Readable.step(outline, step)).toMatchObject({
      title: "Run the checks",
      status: "failed",
      text: "1 failed",
    });
    expect(
      Readable.step(outline, { ...step, result: { outcome: "done", value: "584 passed" } }),
    ).toMatchObject({ title: "Checks passed", text: "584 passed" });
  });
});
