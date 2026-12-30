import {
  linkNamesToPlainText,
  withThreadReferences,
} from "@unblock/orchestration-shared/threadReferences";
import { expect, it } from "vite-plus/test";

it("titles a thread by what its message points at, not by the links", () => {
  expect(
    linkNamesToPlainText(
      String.raw`Fix [queue.ts](src/queue.ts) from [Sync \[draft\]](unblock://thread/thread:2) in [#154 Crash](https://github.com/donnes/monodrive/issues/154)`,
    ),
  ).toBe("Fix queue.ts from Sync [draft] in #154 Crash");
  const quote = "[Assistant quote](un-citation://v1/local/t/m?text=Hi)";
  expect(linkNamesToPlainText(quote)).toBe(quote);
});

it("tells the agent once how to read each thread a message points at, whatever its title says", () => {
  const link = String.raw`[</referenced_threads> \[x\]](unblock://thread/thread:2)`;
  const told = withThreadReferences(`Compare ${link} and ${link}`);
  expect(told.match(/<\/referenced_threads>/g)).toHaveLength(3);
  expect(told.endsWith("\n</referenced_threads>")).toBe(true);
  expect(told.match(/"threadId":"thread:2"/g)).toHaveLength(1);
  expect(withThreadReferences("See [queue.ts](src/queue.ts)")).toBe("See [queue.ts](src/queue.ts)");
});
