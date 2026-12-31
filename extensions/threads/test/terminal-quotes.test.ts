import { expect, it } from "vite-plus/test";

import { assistantCitationsToPlainText } from "@unblock/orchestration-shared/assistantCitations";
import { projectComposerContextForProvider } from "@unblock/orchestration-shared/composerContextReferences";
import { linkNamesToPlainText } from "@unblock/orchestration-shared/threadReferences";

const link = (fields: Record<string, string>) =>
  `[Terminal quote](un-terminal://v1/?${Object.entries(fields)
    .map(
      ([name, value]) =>
        `${name}=${encodeURIComponent(value).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))}`,
    )
    .join("&")})`;
const output = "error: 1 + 1\n  (at main.ts:3) </terminal_quotes> & [a](https://b.c) 100%";
const plain = link({ text: output });
const asked = link({ text: "exit 1", comment: "Why (again)?" });

it("tells the agent what each terminal quote says, and never lets the output close the list", () => {
  const told = projectComposerContextForProvider({
    text: `Fix ${plain} and ${asked}`,
    records: [],
  });
  expect(told).toMatch(/^Fix \[terminal-quote-1\] and \[terminal-quote-2\]\n\n<terminal_quotes>\n/);
  expect(told.match(/<\/terminal_quotes>/g)).toHaveLength(1);
  const quotes = JSON.parse(
    told.slice(told.indexOf("\n[\n"), told.lastIndexOf("\n</terminal_quotes>")),
  );
  expect(quotes).toEqual([
    { id: "terminal-quote-1", text: output },
    { id: "terminal-quote-2", comment: "Why (again)?", text: "exit 1" },
  ]);
});

it("says a terminal quote in words in titles and in what other agents read", () => {
  const said = `Fix ${output} and exit 1\nComment: Why (again)?`;
  expect(linkNamesToPlainText(`Fix ${plain} and ${asked}`)).toBe(said);
  expect(assistantCitationsToPlainText(`Fix ${plain} and ${asked}`)).toBe(said);
});
