import { describe, expect, it } from "vite-plus/test";

import { signInGh } from "./fake-gh.ts";
import { overMcp } from "./stdio-mcp.ts";
import {
  SIGNED_IN,
  checkout,
  github,
  invoke,
  refusal,
  startKernel,
  stopKernel,
} from "./source-control-kernel.ts";

const SLOW = { timeout: 90_000 };
const LOGIN = "donnes-personal";

type Kernel = Awaited<ReturnType<typeof startKernel>>;

interface Run {
  readonly cause?: string;
}

const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString();

const causes = async (on: Kernel, automationId: string) => {
  const { runs } = (await on.run(invoke("automations.runs", { automationId }))) as {
    runs: ReadonlyArray<Run>;
  };
  return runs.map(({ cause }) => cause).toSorted();
};

const checks = (conclusion: "FAILURE" | "SUCCESS" | null) => [
  {
    name: "test",
    status: conclusion === null ? ("IN_PROGRESS" as const) : ("COMPLETED" as const),
    conclusion,
    job: 1,
  },
];

/** Automations on one repository, each read at once because a new trigger is never kept waiting. */
const watching = (repository: string, projectId: string) => {
  const watch = async (kernel: Kernel, kind: string, fields: object = {}) => {
    const from = kernel.log.length;
    const { automation } = (await kernel.run(
      invoke("automations.create", {
        name: `Watch ${kind}`,
        triggers: [{ kind, repository, ...fields }],
        projectId,
        accessMode: "approval-required",
        action: { kind: "command", command: "scripted.echo", input: {}, dataField: "event" },
      }),
    )) as { automation: { id: string } };
    await kernel.logged(`Read ${repository} for automations`, from);
    return automation.id;
  };
  return { watch, reread: (kernel: Kernel) => watch(kernel, "github.releasePublished") };
};

const project = async (kernel: Kernel, name: string) => {
  const folder = await checkout(kernel, LOGIN, name);
  const { project: added } = (await kernel.run(
    invoke("projects.add", { folder, title: name }),
  )) as { project: { id: string } };
  return added.id;
};

describe("GitHub triggers", () => {
  it(
    "each fire once for what happens after they are made, in one read, across a restart",
    SLOW,
    async () => {
      const name = `${LOGIN}/monodrive`;
      const repository = github.repository(LOGIN, "monodrive");
      repository.tips.set("main", { oid: "a".repeat(40), committedDate: hourAgo() });
      const before = github.pull(repository, {
        title: "Opened before",
        head: "before",
        author: LOGIN,
        createdAt: hourAgo(),
      });
      github.label(before, "docs");
      const reported = github.issue(repository, {
        title: "Reported before",
        author: LOGIN,
        createdAt: hourAgo(),
      });
      let kernel = await startKernel("github-triggers");
      const { watch, reread } = watching(name, await project(kernel, "monodrive"));

      const opened = await watch(kernel, "github.pullRequestOpened");
      const labeled = await watch(kernel, "github.pullRequestLabeled", { label: "e2e" });
      const review = await watch(kernel, "github.reviewRequested");
      const issues = await watch(kernel, "github.issueOpened");
      const pushed = await watch(kernel, "github.pushed", { branch: "main" });
      const released = await watch(kernel, "github.releasePublished");
      const issueLabeled = await watch(kernel, "github.issueLabeled", { label: "e2e" });
      const all = [opened, labeled, review, issues, pushed, released, issueLabeled];

      const first = github.pull(repository, { title: "One", head: "one", author: "donnes-work" });
      const second = github.pull(repository, { title: "Two", head: "two", author: LOGIN });
      github.label(first, "docs");
      github.label(before, "E2E");
      github.requestReview(first, LOGIN);
      github.requestReview(second, "donnes-work");
      const issue = github.issue(repository, { title: "It crashes", author: "donnes-work" });
      github.label(reported, "docs");
      github.label(reported, "E2E");
      repository.tips.set("main", { oid: "b".repeat(40), committedDate: new Date().toISOString() });
      const now = new Date().toISOString();
      repository.releases.push(
        { id: "RE_1", tagName: "v1.0.0", author: LOGIN, publishedAt: now },
        { id: "RE_2", tagName: "v2.0.0", author: LOGIN, publishedAt: null, isDraft: true },
      );
      const asked = github.requests.length;
      await reread(kernel);
      const once = [
        [`#${first.number} opened`, `#${second.number} opened`],
        [`#${before.number} labeled E2E`],
        [`#${first.number} needs your review`],
        [`#${issue.number} opened`],
        ["bbbbbbb pushed to main"],
        ["v1.0.0 published"],
        [`#${reported.number} labeled E2E`],
      ];
      expect(await Promise.all(all.map((id) => causes(kernel, id)))).toEqual(once);
      expect(
        github.requests
          .slice(asked)
          .filter(({ operations }) => operations.includes("RepositoryEvents")),
      ).toHaveLength(1);
      expect(
        new Set(
          github.requests
            .filter(({ operations }) => operations.includes("RepositoryEvents"))
            .map(({ token }) => token),
        ).size,
      ).toBe(1);

      await stopKernel(kernel.home);
      const third = github.pull(repository, { title: "While off", head: "three", author: LOGIN });
      kernel = await startKernel("github-triggers", kernel.home);
      await reread(kernel);
      expect(await Promise.all(all.map((id) => causes(kernel, id)))).toEqual([
        [...once[0]!, `#${third.number} opened`].toSorted(),
        ...once.slice(1),
      ]);
    },
  );

  it(
    "fires for failing checks when they turn red, again only after they passed, and not for another account's",
    SLOW,
    async () => {
      const repository = github.repository(LOGIN, "fsearch");
      repository.tips.set("main", {
        oid: "a".repeat(40),
        committedDate: hourAgo(),
        checks: "FAILURE",
      });
      const mine = github.pull(repository, { title: "Mine", head: "mine", author: LOGIN });
      const theirs = github.pull(repository, { title: "Theirs", head: "x", author: "donnes-work" });
      const kernel = await startKernel("github-checks");
      const { watch, reread } = watching(`${LOGIN}/fsearch`, await project(kernel, "fsearch"));
      const own = await watch(kernel, "github.checkFailed");
      const any = await watch(kernel, "github.checkFailed", { where: "any" });
      const main = await watch(kernel, "github.checkFailed", { where: "default-branch" });

      const states: ReadonlyArray<["FAILURE" | "SUCCESS" | null, string]> = [
        ["FAILURE", "1"],
        [null, "2"],
        ["FAILURE", "2"],
        ["SUCCESS", "3"],
        ["FAILURE", "4"],
      ];
      for (const [conclusion, sha] of states) {
        Object.assign(mine, { checks: checks(conclusion), headSha: sha.repeat(40) });
        await reread(kernel);
      }
      theirs.checks = checks("FAILURE");
      await reread(kernel);

      const failed = `#${mine.number} checks failed`;
      expect(await causes(kernel, own)).toEqual([failed, failed]);
      expect(await causes(kernel, any)).toEqual([
        failed,
        failed,
        `#${theirs.number} checks failed`,
      ]);
      expect(await causes(kernel, main)).toEqual([]);

      await kernel.run(
        invoke("settings.set", {
          id: "source-control.accounts",
          value: { "github.com": "donnes-work" },
        }),
      );
      await reread(kernel);
      expect(await causes(kernel, own)).toEqual([failed, failed]);
    },
  );

  it("are offered and checked the same way to a person and over MCP", SLOW, async () => {
    const repository = github.repository(LOGIN, "vorea");
    repository.tips.set("main", { oid: "a".repeat(40), committedDate: hourAgo() });
    repository.labels.push("e2e");
    const kernel = await startKernel("github-kinds");
    const projectId = await project(kernel, "vorea");
    const refusedBecause = (trigger: object) =>
      kernel.run(
        refusal("automations.create", {
          name: "Refused",
          triggers: [trigger],
          projectId,
          accessMode: "approval-required",
          action: { kind: "command", command: "scripted.echo", input: {} },
        }),
      );
    expect(
      await refusedBecause({ kind: "github.issueOpened", repository: `${LOGIN}/voera` }),
    ).toContain(`${LOGIN} can't see ${LOGIN}/voera on GitHub.`);
    expect(
      await refusedBecause({
        kind: "github.pushed",
        repository: `${LOGIN}/vorea`,
        branch: "master",
      }),
    ).toContain(`${LOGIN}/vorea has no branch master.`);
    expect(
      await refusedBecause({ kind: "github.pullRequestLabeled", repository: `${LOGIN}/vorea` }),
    ).toContain("names its label");

    const { kinds, labels } = await overMcp(kernel.home, async (request) => {
      const call = async (name: string, input: object) => {
        const answer = (await request("tools/call", { name, arguments: input })) as {
          content: ReadonlyArray<{ text: string }>;
        };
        return JSON.parse(answer.content[0]!.text) as unknown;
      };
      return {
        kinds: await call("automations_triggers", {}),
        labels: await call("automations_triggerOptions", {
          kind: "github.pullRequestLabeled",
          field: "label",
          values: { repository: `${LOGIN}/vorea` },
        }),
      };
    });
    expect(kinds).toMatchObject({
      kinds: expect.arrayContaining([
        expect.objectContaining({
          kind: "github.pullRequestLabeled",
          source: expect.objectContaining({ id: "github" }),
          connected: true,
        }),
      ]),
    });
    expect(labels).toMatchObject({ options: [{ value: "e2e", label: "e2e" }] });
  });

  it("show GitHub connected as soon as an account signs in", SLOW, async () => {
    const kernel = await startKernel("github-connected");
    const connected = async () => {
      const { kinds } = (await kernel.run(invoke("automations.triggers", {}))) as {
        kinds: ReadonlyArray<{ kind: string; connected?: boolean }>;
      };
      return kinds.find(({ kind }) => kind === "github.issueOpened")?.connected;
    };
    signInGh(kernel.home, []);
    for (const login of ["donnes-work", null]) {
      await kernel.run(invoke("source-control.chooseAccount", { host: "github.com", login }));
    }
    await expect.poll(connected, { interval: 20, timeout: 10_000 }).toBe(false);

    signInGh(kernel.home, SIGNED_IN);

    expect(await connected()).toBe(true);
  });
});
