import { expect, it } from "vite-plus/test";

import { projectComposerContextForProvider } from "@unblock/orchestration-shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@unblock/orchestration-shared/composerInlineTokens";

const said = "run $review now, $HOME and $ ls for $20";
const comments = [
  "use $fix here",
  "$fix this",
  "$fix",
  "**$fix**, please",
  "First\n$fix\nthen stop",
  "Run $fix.\n\nThen stop",
];
const query = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");

const quotes: Array<[string, (asked: string) => string]> = [
  [
    "terminal_quotes",
    (asked) => `[Terminal quote](un-terminal://v1/?${query({ text: said, comment: asked })})`,
  ],
  [
    "page_notes",
    (asked) =>
      `[Page note](un-page://v1/k?${query({ url: "http://localhost/", name: said, comment: asked })})`,
  ],
  [
    "assistant_citations",
    (asked) =>
      `[Assistant quote](un-citation://v1/here/t/m?${query({ text: said, start: "0", end: String(said.length), prefix: "a $review ", suffix: " $review b", comment: asked })})`,
  ],
];
const cases = quotes.flatMap(([tag, link]) => comments.map((asked) => [tag, asked, link] as const));

it.each(cases)(
  "in %s, the comment %j calls its skill and the quote calls none",
  (tag, asked, link) => {
    const told = projectComposerContextForProvider({ text: `Look at ${link(asked)}`, records: [] });
    expect(Array.from(told.matchAll(SKILL_MENTION_PATTERN), ([, , name]) => name)).toEqual(["fix"]);
    const listed = told.slice(told.indexOf("\n[\n"), told.lastIndexOf(`\n</${tag}>`));
    expect(listed).toContain("$ ls for $20");
    expect(JSON.stringify(JSON.parse(listed))).toContain(said);
  },
);
