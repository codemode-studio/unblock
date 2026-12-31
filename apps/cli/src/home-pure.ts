import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const DEFAULT_SPACE = "default";
export const SPACE_ENV = "UNBLOCK_SPACE";
/** Where a space keeps its databases, in its folder. */
export const SPACE_DATABASES = [
  "data.db",
  "data/threads/userdata/statev2.sqlite",
  "data/workflows/workflows.sqlite",
] as const;
const SPACE_ID_PATTERN = /^[a-z](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export const isSpaceId = (value: string) => SPACE_ID_PATTERN.test(value);

/** Where this kernel keeps its state. `UNBLOCK_HOME` keeps a dev build apart from an installed one. */
export const homeFolder = () => process.env.UNBLOCK_HOME ?? NodePath.join(NodeOS.homedir(), ".un");

/** Where Node keeps what it compiled of Unblock. A switch to another version empties it. */
export const compileCache = (home: string) => NodePath.join(home, "cache", "compile");

/** Which space this invocation targets: explicit flag, `UNBLOCK_SPACE`, or `default`. */
export const selectedSpace = (override?: string) => {
  const raw = override ?? process.env[SPACE_ENV];
  return raw === undefined || raw === "" ? DEFAULT_SPACE : raw;
};
