import { assert, it } from "@effect/vitest";
import { deriveThreadTitleSeed } from "@unblock/orchestration-client-runtime/operations/threadTitle";

const seed = (text: string) => deriveThreadTitleSeed({ text, attachments: [] });

it("a first message seeds the title as one trimmed line cut at 50 characters", () => {
  assert.strictEqual(seed("  Say hi  "), "Say hi");
  assert.strictEqual(
    seed("Fix the flaky sync test\n\nIt fails on Linux when the clock jumps backwards"),
    "Fix the flaky sync test It fails on Linux when the...",
  );
});
