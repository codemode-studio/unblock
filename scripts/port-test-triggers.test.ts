import { describe, expect, it } from "vite-plus/test";

import { portTestsDecision, TEST_SETUP_FILES } from "./port-test-triggers.ts";

const ported = new Set([
  "packages/orchestration/src/vcs/GitVcsDriver.ts",
  "packages/orchestration/src/background/BackgroundPolicy.ts",
]);

const unrelated = ["extensions/threads/src/index.ts", "AGENTS.md", "apps/cli/test/threads.test.ts"];

describe("port-only tests decision", () => {
  it.each([
    ["a port manifest", "packages/orchestration/port.json"],
    ["a recorded patch", "packages/orchestration/patches/src/vcs/GitVcsDriver.ts.patch"],
    ["a ported file", "packages/orchestration/src/vcs/GitVcsDriver.ts"],
    ["a stand-in", "packages/orchestration/src/background/BackgroundPolicy.ts"],
    ["the lockfile", "pnpm-lock.yaml"],
    ["the workspace file", "pnpm-workspace.yaml"],
    ["the root package.json", "package.json"],
    ["a package's package.json", "packages/provider-core/package.json"],
    ["the Vitest config", "vite.config.ts"],
    ["the decision script", "scripts/port-tests.ts"],
    ["the decision's triggers", "scripts/port-test-triggers.ts"],
    ["the port tool", "scripts/port.ts"],
    ["the tests' Git isolation", "scripts/git-isolation.ts"],
    ...TEST_SETUP_FILES.map((file) => [`the setup file ${file}`, file]),
  ])("runs when %s changed", (_kind, file) => {
    expect(portTestsDecision([...unrelated, file], ported)).toEqual({
      run: true,
      why: `${file} changed`,
    });
  });

  it("skips when nothing they depend on changed", () => {
    expect(portTestsDecision(unrelated, ported).run).toBe(false);
  });
});
