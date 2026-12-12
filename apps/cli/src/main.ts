#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { homeFolder } from "./home.ts";

if (process.env.UNBLOCK_HOME === "") {
  process.stderr.write(
    "UNBLOCK_HOME is set but empty. Give it a folder, or unset it to use ~/.un.\n",
  );
  process.exit(1);
}

if (process.env.NODE_COMPILE_CACHE === undefined) {
  const cache = NodePath.join(homeFolder(), "cache", "compile");
  NodeFS.mkdirSync(cache, { recursive: true, mode: 0o700 });
  NodeModule.enableCompileCache(cache);
}

await import("./cli.ts");
