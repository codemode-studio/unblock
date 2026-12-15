import * as Schema from "effect/Schema";

export { DEFAULT_SPACE, homeFolder, isSpaceId, selectedSpace, SPACE_ENV } from "./home-pure.ts";

export class InvalidSpaceId extends Schema.TaggedError<InvalidSpaceId>()("InvalidSpaceId", {
  space: Schema.String,
}) {
  override get message() {
    return `Space "${this.space}" is not a valid space id. Use lowercase letters, digits and hyphens, starting with a letter (such as work or personal).`;
  }
}
