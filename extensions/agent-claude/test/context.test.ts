import { expect, it } from "vite-plus/test";

import { partsOf } from "../src/context.ts";

const FOLDER = "/home/ada/vorea";
const words = (count: number) => "word ".repeat(count);

let last: string | null = null;
let count = 0;
const entry = (type: string, rest: object, parentUuid = last) => {
  const uuid = `e${++count}`;
  last = uuid;
  return { uuid, parentUuid, type, ...rest };
};
const attached = (attachment: object) => entry("attachment", { attachment });
const said = (content: unknown, rest: object = {}) =>
  entry("user", { message: { content }, ...rest });
const answered = (id: string, content: ReadonlyArray<object>, thinking = 0) =>
  entry("assistant", {
    message: { id, content, usage: { output_tokens_details: { thinking_tokens: thinking } } },
  });

it("names what Claude's transcript still sends, without the branch it left, and adds up to what was measured", () => {
  const start = attached({
    type: "instructions",
    files: [
      { path: `${FOLDER}/AGENTS.md`, content: words(400) },
      { path: "/srv/team/CLAUDE.md", content: words(100) },
    ],
  });
  const left = said(words(9_000));
  const entries = [
    start,
    left,
    entry("user", { message: { content: words(80) } }, start.uuid),
    answered(
      "m1",
      [
        { type: "text", text: words(40) },
        { type: "tool_use", id: "t1", name: "Skill", input: { skill: "verify" } },
        { type: "tool_use", id: "t2", name: "Read", input: { file_path: `${FOLDER}/src/main.ts` } },
        { type: "tool_use", id: "t3", name: "mcp__linear__get_issue", input: { id: "VOR-1" } },
      ],
      500,
    ),
    said([{ type: "tool_result", tool_use_id: "t2", content: words(800) }]),
    said([
      { type: "tool_result", tool_use_id: "t3", content: [{ type: "text", text: words(60) }] },
    ]),
    said([{ type: "text", text: `Base directory for this skill: /skills/verify\n${words(600)}` }], {
      isMeta: true,
      sourceToolUseID: "t1",
    }),
  ];
  const parts = partsOf(entries, FOLDER, 4_000);
  const byName = new Map(parts.map((part) => [part.name, part]));

  expect(Math.abs(parts.reduce((sum, { tokens }) => sum + tokens, 0) - 4_000)).toBeLessThan(
    parts.length,
  );
  expect(byName.get("Memory files")?.items).toMatchObject([
    { name: "AGENTS.md", path: `${FOLDER}/AGENTS.md` },
    { name: "/srv/team/CLAUDE.md" },
  ]);
  expect(byName.get("Skills")).toMatchObject({
    group: "setup",
    items: [{ name: "verify", path: "/skills/verify/SKILL.md" }],
  });
  expect(byName.get("Read")).toMatchObject({ group: "tools", items: [{ name: "src/main.ts" }] });
  expect(byName.get("linear")).toMatchObject({ group: "tools", items: [{ name: "get_issue" }] });
  expect(byName.get("Thinking")?.tokens).toBeGreaterThanOrEqual(500);
  expect(byName.get("Your messages")?.tokens).toBeLessThan(200);
});
