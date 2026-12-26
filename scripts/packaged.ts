import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { notify, openSwitchedWindow } from "./desktop.ts";
import { switchVersion, unOf } from "./switch.ts";

/** The version the package manager put here, which older kernels may still run without. */
const TREE = path.join(import.meta.dirname, "..");
const HOME = path.resolve(process.env.UNBLOCK_HOME || path.join(os.homedir(), ".un"));

const { values } = parseArgs({
  allowPositionals: true,
  options: { window: { type: "boolean" }, space: { type: "string" } },
});

const wentBack = await switchVersion({
  home: HOME,
  space: values.space,
  un: unOf(TREE, HOME),
  point: () => {},
}).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
if (wentBack) {
  // A window would start the same kernel, which can change the data so the version before refuses it.
  const problem = `${wentBack.reason} Unblock is stopped. Install the package you had before to go back.`;
  console.error(problem);
  if (values.window) notify("Unblock didn’t start after its update", problem);
  process.exitCode = 1;
} else if (values.window) {
  await openSwitchedWindow(
    {
      binary: path.join(TREE, "bin/unblock"),
      home: HOME,
      log: path.join(HOME, "logs", "desktop.log"),
    },
    values.space,
  );
}
