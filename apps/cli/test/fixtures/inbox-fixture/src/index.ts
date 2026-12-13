import * as Source from "@unblock/extension-inbox/source";
import { Command, Extension, ExtensionPoint } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ACCOUNT = "tracker.example/donnes";
const REPOSITORIES = ["donnes/unblock", "donnes/monodrive", "donnes/vorea", "donnes/fsearch"];
const TITLES = [
  "Keep a thread's worktree when its branch was pushed elsewhere",
  "Sync folders in parallel without starving the indexer",
  "Show the account each machine reads its code host as",
  "Bound the walk of a project's files at ten thousand folders",
];

const Set = Command.make("inbox-fixture.set", {
  title: "Set what the fixture source lists",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({ count: Schema.Int, error: Schema.optional(Schema.String) }),
  output: Schema.Struct({}),
});

/** `count` items, the same ones each time, as a busy week of pull requests and issues looks. */
const items = (count: number): ReadonlyArray<Source.Found> =>
  Array.from({ length: count }, (_, index) => {
    const repository = REPOSITORIES[index % REPOSITORIES.length]!;
    const issue = index % 3 === 2;
    const number = 100 + index;
    return {
      kind: issue ? "issue" : "pull_request",
      repository,
      number,
      title: TITLES[index % TITLES.length]!,
      url: `https://github.com/${repository}/${issue ? "issues" : "pull"}/${number}`,
      state: issue ? "open" : index % 5 === 0 ? "draft" : "open",
      reason: issue ? "assigned" : index % 2 === 0 ? "review_requested" : "authored",
      updatedAt: new Date(Date.UTC(2026, 11, 1, 9, index)).toISOString(),
      project: `project-${repository.split("/")[1]}`,
    };
  });

export default Extension.make({
  activate: Effect.gen(function* () {
    let answer: ReadonlyArray<Source.AccountRead> = [];
    yield* Command.handle(Set, ({ count, error }) =>
      Effect.sync(() => {
        answer = [
          error === undefined
            ? { account: ACCOUNT, items: items(count) }
            : { account: ACCOUNT, error },
        ];
        return {};
      }),
    );
    yield* ExtensionPoint.contribute(Source.point, {
      descriptor: { title: "Fixture tracker" },
      implementation: { read: () => Effect.sync(() => answer) },
    });
  }),
});
