/** What agents and `SKILL_MENTION_PATTERN` take for the sign that opens a skill's name. */
const SKILL_SIGN = /\p{Sc}(?=[a-zA-Z0-9:_-]*[a-zA-Z])/gu;

const escaped = (text: string) =>
  Array.from(
    { length: text.length },
    (_, at) => `\\u${text.charCodeAt(at).toString(16).padStart(4, "0")}`,
  ).join("");

/** A skill's name needs a space or a line's end on both sides, and JSON writes line ends as `\n`. */
const withSkillsApart = (comment: string) =>
  comment.search(SKILL_SIGN) < 0 ? comment : ` ${comment.replace(/[^\S ]+/g, " $& ")}`;

/**
 * What a message quotes, as JSON for the agent. It can't close the tag around it, and only a
 * `comment`, which the user wrote, can call a skill.
 */
export const quotedJson = (quotes: ReadonlyArray<object>) =>
  JSON.stringify(
    quotes,
    (key, value: unknown) =>
      key === "comment" && typeof value === "string" ? withSkillsApart(value) : value,
    2,
  )
    .replace(/[<>&]/g, escaped)
    .split("\n")
    .map((line) => (/^ *"comment": /.test(line) ? line : line.replace(SKILL_SIGN, escaped)))
    .join("\n");
