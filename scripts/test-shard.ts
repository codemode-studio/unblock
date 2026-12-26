import { inject, TestRunner } from "vite-plus/test";
import type { RunnerTask, RunnerTestCase, RunnerTestFile } from "vite-plus/test";

import "../apps/cli/test/in-order.ts";

declare module "vite-plus/test" {
  interface ProvidedContext {
    shard: { readonly index: number; readonly count: number } | undefined;
  }
}

const testsIn = (tasks: ReadonlyArray<RunnerTask>): ReadonlyArray<RunnerTestCase> =>
  tasks.flatMap((task) => (task.type === "suite" ? testsIn(task.tasks) : [task]));

const unitOf = (test: RunnerTestCase) => (test.meta.inOrder ? test.file.id : test.id);

/** Files start on different shards, or the first shard would run the first test of every one. */
const firstShardOf = (file: string) =>
  [...file].reduce((sum, character) => sum + character.charCodeAt(0), 0);

/** Vitest runs the hooks of a suite whose tests all skip themselves, but not of one that is skipped. */
const skipEmptySuites = (task: RunnerTask) => {
  if (task.type !== "suite") return;
  task.tasks.forEach(skipEmptySuites);
  if (task.tasks.length > 0 && task.tasks.every(({ mode }) => mode === "skip")) task.mode = "skip";
};

/** Runs one shard's tests of every file, and only the setup those tests need. */
export default class ShardRunner extends TestRunner {
  onCollected(files: RunnerTestFile[]) {
    const shard = inject("shard");
    if (shard === undefined) return;
    for (const file of files) {
      const tests = testsIn(file.tasks);
      const units = [...new Set(tests.map(unitOf))];
      for (const test of tests) {
        const turn = units.indexOf(unitOf(test)) + firstShardOf(file.name);
        if (turn % shard.count !== shard.index - 1) test.mode = "skip";
      }
      skipEmptySuites(file);
    }
  }
}
