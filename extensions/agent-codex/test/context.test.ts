import { expect, it } from "vite-plus/test";

import { partsOf } from "../src/context.ts";

const FOLDER = "/home/ada/vorea";
const words = (count: number) => "word ".repeat(count);

const item = (payload: object) => ({ type: "response_item", payload });
const said = (role: string, text: string, kind: string) =>
  item({
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] },
  });
const ran = (id: string, cmd: string, output: string) => [
  item({ type: "custom_tool_call", call_id: id, name: "exec", input: `run({ cmd: "${cmd}" })` }),
  item({
    type: "custom_tool_call_output",
    call_id: id,
    output: [{ type: "input_text", text: output }],
  }),
];

it("names what a Codex rollout still sends, from its last compaction and without the turns rolled back", () => {
  const entries = [
    said("user", words(9_000), "user.text"),
    {
      type: "compacted",
      payload: {
        replacement_history: [
          said(
            "user",
            `# AGENTS.md instructions for ${FOLDER}/AGENTS.md\n${words(300)}`,
            "agents_md.project",
          ).payload,
          { type: "compaction", encrypted_content: words(200) },
        ],
      },
    },
    said("user", words(60), "user.text"),
    ...ran("c1", "sed -n 1,200p /skills/verify/SKILL.md", words(500)),
    ...ran("c2", "git status", words(100)),
    { type: "token_usage_record", payload: { usage: { reasoning_output_tokens: 400 } } },
    said("assistant", words(50), ""),
    said("user", words(7_000), "user.text"),
    { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
  ];
  const parts = partsOf(entries, FOLDER, 3_000);
  const byName = new Map(parts.map((part) => [part.name, part]));

  expect(Math.abs(parts.reduce((sum, { tokens }) => sum + tokens, 0) - 3_000)).toBeLessThan(
    parts.length,
  );
  expect(byName.get("Memory files")?.items).toMatchObject([{ name: "AGENTS.md" }]);
  expect(byName.get("Skills")?.items).toEqual([
    { name: "verify", path: "/skills/verify/SKILL.md", tokens: expect.any(Number) },
  ]);
  expect(byName.get("exec")).toMatchObject({ group: "tools" });
  expect(byName.get("Summary")).toMatchObject({ group: "conversation" });
  expect(byName.get("Thinking")?.tokens).toBeGreaterThanOrEqual(400);
  expect(byName.get("Your messages")?.tokens).toBeLessThan(200);
});
