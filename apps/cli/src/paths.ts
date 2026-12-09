import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** Where this kernel keeps its state. `ADE_HOME` keeps a dev build apart from an installed one. */
export const resolvePaths = () => {
  const home = process.env.ADE_HOME ?? NodePath.join(NodeOS.homedir(), ".ade");
  return {
    home,
    runDirectory: NodePath.join(home, "run"),
    socket: NodePath.join(home, "run", "kernel.sock"),
    spaceExtensions: NodePath.join(home, "spaces", "default", "extensions"),
    builtinExtensions: NodeURL.fileURLToPath(new URL("../../../extensions", import.meta.url)),
  };
};
