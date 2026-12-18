#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { tryFastRun } from "./fast-run.ts";
import { tryFastServe } from "./fast-serve.ts";
import { homeFolder, isSpaceId, SPACE_ENV } from "./home-pure.ts";

if (process.env.UNBLOCK_HOME === "") {
  process.stderr.write(
    "UNBLOCK_HOME is set but empty. Give it a folder, or unset it to use ~/.un.\n",
  );
  process.exit(1);
}

if (
  process.argv[2] === "serve" &&
  process.env.UNBLOCK_TEST_KERNEL === "1" &&
  !process.env.UNBLOCK_HOME
) {
  process.stderr.write("Set UNBLOCK_HOME to an isolated folder for a test kernel.\n");
  process.exit(1);
}

if (process.env[SPACE_ENV] !== undefined) {
  if (process.env[SPACE_ENV] === "") {
    process.stderr.write(
      `${SPACE_ENV} is set but empty. Give it a space id, or unset it to use default.\n`,
    );
    process.exit(1);
  }
  if (!isSpaceId(process.env[SPACE_ENV])) {
    process.stderr.write(
      `${SPACE_ENV}="${process.env[SPACE_ENV]}" is not a valid space id. Use lowercase letters, digits and hyphens, starting with a letter.\n`,
    );
    process.exit(1);
  }
}

if (process.env.NODE_COMPILE_CACHE === undefined) {
  const cache = NodePath.join(homeFolder(), "cache", "compile");
  NodeFS.mkdirSync(cache, { recursive: true, mode: 0o700 });
  NodeModule.enableCompileCache(cache);
}

const args = process.argv.slice(2);
if (!(await tryFastRun(args)) && !(await tryFastServe(args))) {
  await import("./cli.ts");
}
