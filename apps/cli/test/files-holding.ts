import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** The files under `folder` with `value` in them, without following links out of it. */
export const filesHolding = (folder: string, value: string): Array<string> =>
  NodeFS.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(folder, entry.name);
    try {
      if (entry.isDirectory()) return filesHolding(path, value);
      if (!entry.isFile()) return [];
      return NodeFS.readFileSync(path, "latin1").includes(value) ? [path] : [];
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  });
