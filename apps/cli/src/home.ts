import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** Where this kernel keeps its state. `UNBLOCK_HOME` keeps a dev build apart from an installed one. */
export const homeFolder = () => process.env.UNBLOCK_HOME ?? NodePath.join(NodeOS.homedir(), ".un");
