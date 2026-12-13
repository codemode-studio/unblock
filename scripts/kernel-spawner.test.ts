import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";

const root = path.join(import.meta.dirname, "..");

const KERNEL_RUN = [/^extensions\/[^/]+\/src\//, /^packages\/orchestration\/src\/host\//];

const TEST = /\.(test|tear)\.ts$/;

const OUTSIDE_A_KERNEL = new Set(["packages/orchestration/src/host/testing/live-claude.ts"]);

it("builds no NodeServices of its own in code a kernel runs, so its processes get the kernel's spawner", () => {
  const files = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\0")
    .filter(
      (file) =>
        file.endsWith(".ts") &&
        KERNEL_RUN.some((pattern) => pattern.test(file)) &&
        !TEST.test(file) &&
        !OUTSIDE_A_KERNEL.has(file) &&
        fs.existsSync(path.join(root, file)),
    );

  expect(
    files.filter((file) => fs.readFileSync(path.join(root, file), "utf8").includes("NodeServices")),
  ).toEqual([]);
});
