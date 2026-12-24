import { beforeEach, inject } from "vite-plus/test";
import type { RunnerTask, RunnerTestCase } from "vite-plus/test";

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

const shard = inject("shard");
if (shard !== undefined) {
  beforeEach(({ task, skip }) => {
    const units = [...new Set(testsIn(task.file.tasks).map(unitOf))];
    const turn = units.indexOf(unitOf(task)) + firstShardOf(task.file.name);
    if (turn % shard.count !== shard.index - 1) skip();
  });
}
