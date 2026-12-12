import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Runs `body` with a new folder of its own, mode 700, in the user's runtime
 * folder (or /tmp, since tests' TMPDIR is under the checkout), removed after.
 * A socket under `.scratch` fits only from a short checkout path.
 */
export const withShortFolder = async <A>(body: (folder: string) => Promise<A>) => {
  const runtime = process.env.XDG_RUNTIME_DIR;
  const base = runtime !== undefined && runtime !== "" ? runtime : "/tmp";
  const folder = NodeFS.mkdtempSync(NodePath.join(base, "un-test-"));
  try {
    NodeFS.chmodSync(folder, 0o700);
    return await body(folder);
  } finally {
    NodeFS.rmSync(folder, { recursive: true, force: true });
  }
};
