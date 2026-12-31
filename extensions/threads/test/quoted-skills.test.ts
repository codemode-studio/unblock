import { expect, it } from "vite-plus/test";

import { projectComposerContextForProvider } from "@unblock/orchestration-shared/composerContextReferences";
import { SKILL_MENTION_PATTERN } from "@unblock/orchestration-shared/composerInlineTokens";

const said = "run $review now, $HOME and $ ls for $20";
const asked = "use $fix here";
const query = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("&");

it.each([
  [
    "terminal_quotes",
    `[Terminal quote](un-terminal://v1/?${query({ text: said, comment: asked })})`,
  ],
  [
    "page_notes",
    `[Page note](un-page://v1/k?${query({ url: "http://localhost/", name: said, comment: asked })})`,
  ],
  [
    "assistant_citations",
    `[Assistant quote](un-citation://v1/here/t/m?${query({ text: said, start: "0", end: String(said.length), prefix: "a $review ", suffix: " $review b", comment: asked })})`,
  ],
])("calls a skill the comment in %s names, and none of those the quote does", (tag, link) => {
  const told = projectComposerContextForProvider({ text: `Look at ${link}`, records: [] });
  expect(Array.from(told.matchAll(SKILL_MENTION_PATTERN), ([, , name]) => name)).toEqual(["fix"]);
  const listed = told.slice(told.indexOf("\n[\n"), told.lastIndexOf(`\n</${tag}>`));
  expect(listed).toContain("$ ls for $20");
  expect(JSON.stringify(JSON.parse(listed))).toContain(said);
});
