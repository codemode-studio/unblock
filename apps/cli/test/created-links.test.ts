import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { signInGh } from "./fake-gh.ts";
import { type FakeIssue, type FakePull, type FakeRepository } from "./fake-github.ts";
import { connect } from "./http-mcp.ts";
import { gitIn, type ScriptedKernel, repository as repositoryIn } from "./scripted-kernel.ts";
import {
  MAIN,
  SIGNED_IN,
  checkout,
  github,
  invoke,
  startKernel,
  stopKernel,
} from "./source-control-kernel.ts";
import { computer, link, set, SLOW } from "./sync-kernels.ts";

let kernel: Awaited<ReturnType<typeof startKernel>>;
beforeAll(async () => {
  kernel = await startKernel("created-links");
});
afterAll(() => stopKernel(kernel.home));

const AUTHOR = "donnes-personal";
const pullUrl = ({ owner, name }: FakeRepository, { number }: FakePull) =>
  `https://github.com/${owner}/${name}/pull/${number}`;
const issueUrl = ({ owner, name }: FakeRepository, { number }: FakeIssue) =>
  `https://github.com/${owner}/${name}/issues/${number}`;

interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly cwd: string;
  readonly mcp: { readonly url: string; readonly authorization: string };
  readonly environment: Readonly<Record<string, string>>;
}
interface Row {
  readonly threadId: string;
  readonly pullRequest?: { readonly number: number };
  readonly issues?: ReadonlyArray<{ readonly key: string }>;
}
interface Links {
  readonly pullRequests: ReadonlyArray<number>;
  readonly issues: ReadonlyArray<number>;
}

const hasPullRequest = ({ pullRequests }: Links) => pullRequests.length > 0;

const linksOf = (threadId: string) =>
  Effect.gen(function* () {
    const { pullRequests } = (yield* invoke("threads.pullRequests", { threadId })) as {
      pullRequests: ReadonlyArray<{ number: number }>;
    };
    const { thread } = (yield* invoke("threads.read", { threadId })) as {
      thread: { issues?: ReadonlyArray<{ key: string }> };
    };
    return {
      pullRequests: pullRequests.map(({ number }) => number),
      issues: (thread.issues ?? []).map(({ key }) => Number(key)),
    } satisfies Links;
  });

/** The thread's links once `enough` of them are there, read as its stream reports changes. */
const linksWhen = (threadId: string, enough: (links: Links) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({
      id: "threads.thread",
      input: { threadId },
    }).pipe(
      Stream.mapEffect(() => linksOf(threadId)),
      Stream.filter(enough),
      Stream.runHead,
    );
    return found._tag === "Some" ? found.value : yield* Effect.die("The thread's stream ended.");
  });

/** The thread's row once the sidebar shows `count` issues on it. */
const rowWithIssues = (threadId: string, count: number) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({ id: "threads.sidebar", input: {} }).pipe(
      Stream.flatMap(({ item }) => {
        const { row, rows } = item as { row?: Row; rows?: ReadonlyArray<Row> };
        return Stream.fromIterable([...(rows ?? []), ...(row === undefined ? [] : [row])]);
      }),
      Stream.filter((row) => row.threadId === threadId && row.issues?.length === count),
      Stream.runHead,
    );
    return found._tag === "Some" ? found.value : yield* Effect.die("The sidebar's stream ended.");
  });

const startTurn = (folder: string) =>
  Effect.gen(function* () {
    const { threadId } = (yield* invoke("threads.create", {
      folder,
      modelSelection: { instanceId: "scripted", model: "scripted-model" },
      accessMode: "full-access",
    })) as { threadId: string };
    yield* invoke("threads.send", { threadId, text: "Open it." });
    return (yield* invoke("scripted.next-turn", { threadId })) as Turn;
  });

const ran = ({ turn }: Turn, itemId: string, command: string, output: string) =>
  invoke("scripted.items", { turn, items: [{ kind: "command", itemId, command, output }] });

const inAgentShell = ({ environment, cwd }: Turn, command: string, input: unknown) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      process.execPath,
      [MAIN, "run", command, "--input", JSON.stringify(input)],
      { cwd, env: { ...process.env, UNBLOCK_HOME: kernel.home, ...environment }, encoding: "utf8" },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout),
    );
  });

const repositoryAt = async (name: string) => {
  const repository = github.repository(AUTHOR, name);
  return { repository, work: await checkout(kernel, AUTHOR, name) };
};

describe("what an agent opens", () => {
  it("links what gh opened to the thread, and nothing it only printed", async () => {
    const { repository, work } = await repositoryAt("fsearch-shell");
    const old = github.pull(repository, {
      title: "Old",
      head: "old",
      author: AUTHOR,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const links = await kernel.run(
      Effect.gen(function* () {
        const turn = yield* startTurn(work);
        const mentioned = github.issue(repository, { title: "Mentioned", author: AUTHOR });
        yield* ran(
          turn,
          "view",
          "gh issue view 1 --json url --jq .url",
          issueUrl(repository, mentioned),
        );
        yield* ran(turn, "failed", "gh pr create --fill; cat link.txt", pullUrl(repository, old));
        const issue = github.issue(repository, { title: "Quiet hours", author: AUTHOR });
        yield* ran(
          turn,
          "issue",
          "gh issue create -t 'Quiet hours' -b ''",
          issueUrl(repository, issue),
        );
        const pull = github.pull(repository, { title: "Sync", head: "sync", author: AUTHOR });
        const asked = github.issue(repository, { title: "By tool", author: AUTHOR });
        yield* invoke("scripted.items", {
          turn: turn.turn,
          items: [
            {
              kind: "tool",
              itemId: "mcp",
              toolName: "mcp__github__create_issue",
              input: { title: "By tool" },
              output: [
                { type: "text", text: JSON.stringify({ url: issueUrl(repository, asked) }) },
              ],
            },
          ],
        });
        yield* ran(
          turn,
          "pull",
          "git push && gh pr create --fill",
          `${pullUrl(repository, pull)}\n`,
        );
        const linked = yield* linksWhen(turn.threadId, hasPullRequest);
        const row = yield* rowWithIssues(turn.threadId, 2);
        return {
          linked,
          row: row.pullRequest?.number,
          expected: { pullRequests: [pull.number], issues: [issue.number, asked.number] },
        };
      }),
    );
    expect(links.linked).toEqual(links.expected);
    expect(links.row).toBe(links.expected.pullRequests[0]);
  });

  it("links a branch's pull request gh names instead of a second one, but never one the person unlinked", async () => {
    const { repository, work } = await repositoryAt("fsearch-unlinked");
    const pull = github.pull(repository, {
      title: "Sync",
      head: "sync",
      author: AUTHOR,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const exists = `a pull request for branch "sync" into branch "main" already exists:\n${pullUrl(repository, pull)}`;
    const links = await kernel.run(
      Effect.gen(function* () {
        const turn = yield* startTurn(work);
        const { threadId } = turn;
        yield* ran(turn, "exists", "gh pr create --fill", exists);
        const first = yield* linksWhen(threadId, hasPullRequest);
        const issue = github.issue(repository, { title: "Quiet hours", author: AUTHOR });
        const opened = ["issue", "gh issue create -t A -b a", issueUrl(repository, issue)] as const;
        yield* ran(turn, ...opened);
        yield* linksWhen(threadId, ({ issues }) => issues.length > 0);
        yield* invoke("threads.unlinkPullRequest", { threadId, pullRequest: String(pull.number) });
        yield* invoke("threads.unlinkIssue", { threadId, issue: String(issue.number) });
        yield* ran(turn, "exists-again", "gh pr create --fill", exists);
        yield* ran(turn, ...opened);
        const last = github.issue(repository, { title: "Last", author: AUTHOR });
        yield* ran(turn, "last", "gh issue create -t B -b b", issueUrl(repository, last));
        const after = yield* linksWhen(threadId, ({ issues }) => issues.includes(last.number));
        return { first, after, last: last.number };
      }),
    );
    expect(links.first).toEqual({ pullRequests: [pull.number], issues: [] });
    expect(links.after).toEqual({ pullRequests: [], issues: [links.last] });
  });

  it("links what Unblock's own commands opened, over MCP and from the agent's shell", async () => {
    const { repository, work } = await repositoryAt("fsearch-commands");
    const result = await kernel.run(
      Effect.gen(function* () {
        const turn = yield* startTurn(work);
        const agent = yield* Effect.promise(() => connect(turn.mcp.url, turn.mcp.authorization));
        const folder = turn.cwd;
        yield* Effect.promise(async () => {
          await agent.call("source-control_create", { folder, title: "Sync" });
          await agent.call("source-control_createIssue", { folder, title: "By MCP" });
          await inAgentShell(turn, "source-control.createIssue", { folder, title: "By un" });
        });
        yield* invoke("source-control.createIssue", { folder: work, title: "By a person" });
        return yield* linksOf(turn.threadId);
      }),
    );
    expect(repository.issues.map(({ title }) => title)).toEqual(["By MCP", "By un", "By a person"]);
    expect(result).toEqual({
      pullRequests: repository.pulls.map(({ number }) => number),
      issues: repository.issues.slice(0, 2).map(({ number }) => number),
    });
  });

  it("links what a delegated task opened to the task and the thread it works for", async () => {
    const { repository, work } = await repositoryAt("fsearch-task");
    const result = await kernel.run(
      Effect.gen(function* () {
        const parent = yield* startTurn(work);
        const agent = yield* Effect.promise(() =>
          connect(parent.mcp.url, parent.mcp.authorization),
        );
        yield* Effect.promise(() =>
          agent.call("threads_delegate", { task: "Open the pull request" }),
        );
        const task = (yield* invoke("scripted.next-turn", {
          parentThreadId: parent.threadId,
        })) as Turn;
        const pull = github.pull(repository, { title: "Sync", head: "sync", author: AUTHOR });
        yield* ran(task, "task-pull", "gh pr create --fill", pullUrl(repository, pull));
        return {
          task: yield* linksWhen(task.threadId, hasPullRequest),
          parent: yield* linksWhen(parent.threadId, hasPullRequest),
          expected: { pullRequests: [pull.number], issues: [] },
        };
      }),
    );
    expect(result.task).toEqual(result.expected);
    expect(result.parent).toEqual(result.expected);
  });

  it(
    "looks up and links nothing for a thread a limited link started, and links a full-access link's",
    SLOW,
    async () => {
      const [limited, full, studio] = await Promise.all([
        computer("limited"),
        computer("macbook"),
        computer("studio"),
      ]);
      signInGh(studio.home, SIGNED_IN);
      await link(limited, studio, "studio", "auto-accept-edits");
      await link(full, studio, "studio", "full-access");
      await set(studio, "github.apiUrl", github.url);
      await set(studio, "threads.linkFolders", [studio.home]);

      const started = async (from: ScriptedKernel, name: string, accessMode: string) => {
        const repository = github.repository(AUTHOR, name, { members: [AUTHOR] });
        const folder = repositoryIn(NodePath.join(studio.home, name));
        gitIn(folder, "remote", "add", "origin", `https://github.com/${AUTHOR}/${name}.git`);
        const over = (command: string, input: object) =>
          from.run(invoke("machines.call", { machine: "studio", command, input }));
        const { output } = (await over("threads.create", {
          folder,
          modelSelection: { instanceId: "scripted", model: "scripted-model" },
          accessMode,
        })) as { output: { threadId: string } };
        await over("threads.send", { threadId: output.threadId, text: "Open it." });
        const turn = (await studio.run(invoke("scripted.next-turn", output))) as Turn;
        return { repository, turn, threadId: output.threadId };
      };
      const fenced = await started(limited, "fsearch-limited", "auto-accept-edits");
      const trusted = await started(full, "fsearch-full", "full-access");
      const open = ({ repository, turn }: typeof fenced) =>
        Effect.gen(function* () {
          const pull = github.pull(repository, { title: "Sync", head: "sync", author: AUTHOR });
          const issue = github.issue(repository, { title: "Quiet hours", author: AUTHOR });
          const exists = `a pull request for branch "sync" into branch "main" already exists:\n${pullUrl(repository, pull)}`;
          yield* ran(turn, "issue", "gh issue create -t A -b a", issueUrl(repository, issue));
          yield* ran(turn, "pull", "gh pr create --fill", exists);
          return { pullRequests: [pull.number], issues: [issue.number] };
        });

      const asked = github.requests.length;
      const result = await studio.run(
        Effect.gen(function* () {
          yield* open(fenced);
          const expected = yield* open(trusted);
          const trustedLinks = yield* linksWhen(trusted.threadId, hasPullRequest);
          return { expected, trustedLinks, fencedLinks: yield* linksOf(fenced.threadId) };
        }),
      );
      const lookedUp = (name: string) =>
        github.requests
          .slice(asked)
          .filter(({ variables }) => variables?.name === name && variables.number !== undefined);
      expect(lookedUp("fsearch-limited")).toEqual([]);
      expect(result.fencedLinks).toEqual({ pullRequests: [], issues: [] });
      expect(lookedUp("fsearch-full")).not.toEqual([]);
      expect(result.trustedLinks).toEqual(result.expected);
    },
  );
});
