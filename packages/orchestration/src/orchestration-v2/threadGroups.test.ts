// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/orchestration-v2/threadGroups.test.ts
// at commit 21ac11ad4208a8f314f0a03a0fb1349bc3569169.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

import { ThreadId } from "@unblock/orchestration-contracts";
import { assert, it } from "vite-plus/test";
import { newGroupFor } from "./threadGroups.ts";

it("keeps a Myanmar vowel sign with its letter when the name is cut", () => {
  const group = newGroupFor({
    title: `${"a".repeat(79)}ပါ`,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  });
  assert.equal(group?.name, "a".repeat(79));
});
