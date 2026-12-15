import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Schema from "effect/Schema";

export const DEFAULT_SPACE = "default";
export const SPACE_ENV = "UNBLOCK_SPACE";
const SPACE_ID_PATTERN = /^[a-z](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export const isSpaceId = (value: string) => SPACE_ID_PATTERN.test(value);

export class InvalidSpaceId extends Schema.TaggedError<InvalidSpaceId>()("InvalidSpaceId", {
  space: Schema.String,
}) {
  override get message() {
    return `Space "${this.space}" is not a valid space id. Use lowercase letters, digits and hyphens, starting with a letter (such as work or personal).`;
  }
}

/** Where this kernel keeps its state. `UNBLOCK_HOME` keeps a dev build apart from an installed one. */
export const homeFolder = () => process.env.UNBLOCK_HOME ?? NodePath.join(NodeOS.homedir(), ".un");

/** Which space this invocation targets: explicit flag, `UNBLOCK_SPACE`, or `default`. */
export const selectedSpace = (override?: string) => {
  const raw = override ?? process.env[SPACE_ENV];
  return raw === undefined || raw === "" ? DEFAULT_SPACE : raw;
};
