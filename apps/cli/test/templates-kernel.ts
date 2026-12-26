import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import type { FakeCheck, FakePull, FakeReview } from "./fake-github.ts";
import {
  bareAt,
  commitOnly,
  git,
  github,
  invoke,
  refusal,
  startKernel,
} from "./source-control-kernel.ts";

export const LOGIN = "donnes-personal";
export const MODEL = { instanceId: "scripted", model: "scripted-model" };
const OTHER = { instanceId: "scripted-other", model: "scripted-model" };

/** The fake GitHub's main is protected: it takes nothing no one approved. */
export const APPROVED: FakeReview = {
  id: "R_approved",
  author: "donnes-work",
  state: "APPROVED",
  body: "",
};

export interface Turn {
  readonly turn: number;
  readonly threadId: string;
  readonly text: string;
  readonly accessMode: string;
  readonly instanceId: string;
  readonly cwd: string;
}

export interface Readable {
  readonly run: { readonly status: string; readonly title: string; readonly at?: string };
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly status: string;
    readonly text: string | null;
  }>;
  readonly questions: ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly text: string | null;
  }>;
}

interface Added {
  readonly workflow: string;
  readonly title: string;
  readonly change: string;
  readonly automationId?: string;
}

const agent = ({ threadId }: Turn): Caller => ({ who: "agent", level: "auto", thread: threadId });

const settled = (status: string) => !["running", "waiting"].includes(status);

/** A kernel with the scripted agents, where a workflow's run is followed from start to end. */
export const templatesKernel = async (called: string) => {
  let kernel = await startKernel(`templates-${called}`);
  const call = <A>(id: string, input: object, caller?: Caller) =>
    kernel.run(invoke(id, input, caller)) as Promise<A>;
  await call("scripted.offer-other", {});

  /** A project cloned from a bare repository that the fake GitHub knows too. */
  const project = async (repo: string, files: Record<string, string> = {}, folder = repo) => {
    const bare = bareAt(kernel.home, LOGIN, repo);
    NodeFS.mkdirSync(bare, { recursive: true });
    git(bare, "init", "--bare", "-b", "main");
    const root = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(kernel.home), "repo-"));
    const path = NodePath.join(root, folder);
    NodeFS.mkdirSync(path);
    git(path, "init", "-b", "main");
    git(path, "remote", "add", "origin", bare);
    const commit = (message: string, more: Record<string, string> = {}) => {
      for (const [file, text] of Object.entries(more)) {
        NodeFS.writeFileSync(NodePath.join(path, file), text);
      }
      git(path, "add", ".");
      git(path, "commit", "--allow-empty", "-m", message);
      git(path, "push", bare, "HEAD:main");
      return git(path, "rev-parse", "HEAD");
    };
    const first = commit("Start", { "README.md": `${repo}\n`, ...files });
    git(path, "remote", "set-url", "origin", `git@github.com:${LOGIN}/${repo}.git`);
    const repository = github.repository(LOGIN, repo);
    repository.bare = bare;
    const { project: added } = await call<{ project: { id: string } }>("projects.add", {
      folder: path,
      title: folder,
    });
    /** Pushes `head` on top of `from` and opens its pull request into `base`. */
    const pull = (head: string, base = "main", from = "main", more: Partial<FakePull> = {}) => {
      git(path, "push", bare, `refs/remotes/bare/${from}:refs/heads/${head}`);
      const at = NodeFS.mkdtempSync(NodePath.join(root, "work-"));
      git(at, "clone", "--branch", head, bare, ".");
      NodeFS.writeFileSync(NodePath.join(at, `${head}.md`), head);
      git(at, "add", ".");
      git(at, "commit", "-m", `Add ${head}`);
      const headSha = git(at, "rev-parse", "HEAD");
      const made = github.pull(repository, {
        title: `Add ${head}`,
        head,
        base,
        author: LOGIN,
        headSha,
        reviews: [APPROVED],
        files: [{ filename: `${head}.md`, status: "added", patch: `@@ -0,0 +1 @@\n+${head}` }],
        ...more,
      });
      git(at, "push", "origin", `HEAD:refs/heads/${head}`, `HEAD:refs/pull/${made.number}/head`);
      git(path, "fetch", bare, "+refs/heads/*:refs/remotes/bare/*");
      return made;
    };
    git(path, "fetch", bare, "+refs/heads/*:refs/remotes/bare/*");
    return { id: added.id, path, bare, repository, commit, first, pull };
  };

  const add = (template: string, input: object, caller?: Caller) =>
    call<Added>("workflows.add", { template, models: modelsOf(template), ...input }, caller);
  const read = (runId: string) => call<Readable>("workflows.get", { runId, readable: true });

  /** Waits, on the workflows' own stream, until `runId` is where `predicate` wants it. */
  const until = (
    runId: string,
    predicate: (run: { status: string }, asked: string | undefined) => boolean,
  ) =>
    kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(
          Stream.filter(({ item }) => {
            // `workflows.all` declares this item's Schema.
            const change = item as {
              runs?: ReadonlyArray<{ runId: string; status: string }>;
              run?: { runId: string; status: string };
              questions: ReadonlyArray<{ runId: string; name: string }>;
            };
            const run = [...(change.runs ?? []), ...(change.run ? [change.run] : [])].find(
              (each) => each.runId === runId,
            );
            const asked = change.questions.find((each) => each.runId === runId);
            return run !== undefined && predicate(run, asked?.name);
          }),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      }),
    );
  /** The first run that `workflow` starts, whatever other workflows start meanwhile. */
  const firstRun = (workflow: string) =>
    kernel.run(
      Effect.gen(function* () {
        const client = yield* KernelClient.KernelClient;
        return yield* client["stream.subscribe"]({ id: "workflows.all", input: {} }).pipe(
          Stream.flatMap(({ item }) => {
            // `workflows.all` declares this item's Schema.
            const { runs = [], run } = item as {
              runs?: ReadonlyArray<{ runId: string; workflow: string }>;
              run?: { runId: string; workflow: string };
            };
            return Stream.fromIterable(run === undefined ? runs : [run]);
          }),
          Stream.filter((run) => run.workflow === workflow),
          Stream.runHead,
          Effect.map((run) => Option.getOrThrow(run).runId),
        );
      }),
    );
  /** What the run is like once it stops by itself, which must be as `status` says. */
  const ended = async (runId: string, status: string) => {
    await until(runId, (run) => settled(run.status));
    const found = await read(runId);
    expect(found.run).toMatchObject({ status });
    return found;
  };
  const asked = async (runId: string, question: string) => {
    await until(runId, (run, name) => name === question || settled(run.status));
    const found = await read(runId);
    expect([found.run.at, ...found.questions.map((each) => each.name)]).toContain(question);
    return found.questions.find((each) => each.name === question)!;
  };
  const complete = ({ turn }: Turn) => call("scripted.complete", { turn });

  const crash = async () => {
    await kernel.kill();
    kernel = await startKernel(`templates-${called}`, kernel.home);
    await call("scripted.offer-other", {});
  };

  return {
    call,
    crash,
    refused: (id: string, input: object, caller?: Caller) => kernel.run(refusal(id, input, caller)),
    project,
    add,
    read,
    firstRun,
    ended,
    asked,
    home: () => kernel.home,
    logged: (text: string, from: number) => kernel.logged(text, from),
    log: () => kernel.log,
    start: async (workflow: string, input: object = {}) =>
      (await call<{ runId: string }>("workflows.start", { workflow, input })).runId,
    turn: (runId: string) => call<Turn>("scripted.next-turn", { workflowRunId: runId }),
    /** The agent of `turn` ends it with `answer`: text, or the data it was asked for. */
    say: async (turn: Turn, answer: string | object) => {
      if (typeof answer === "string") {
        await call("scripted.text", {
          turn: turn.turn,
          itemId: `answer-${turn.turn}`,
          text: answer,
          completed: true,
        });
      } else {
        await call("threads.submitOutput", { json: JSON.stringify(answer) }, agent(turn));
      }
      await complete(turn);
    },
    /** The agent of `turn` commits, pushes its branch and opens a pull request from it. */
    openPull: async (turn: Turn, bare: string, title: string) => {
      commitOnly(turn.cwd, title);
      git(turn.cwd, "push", bare, "HEAD");
      const { pullRequest } = await call<{ pullRequest: { number: number } }>(
        "source-control.create",
        { folder: turn.cwd, title, body: "What changed" },
        agent(turn),
      );
      return pullRequest.number;
    },
    answer: (runId: string, question: string, choice: string) =>
      call("workflows.answer", { runId, name: question, choice }),
    resume: (runId: string) => call("workflows.resume", { runId }),
    /** Kills the kernel once GitHub did what `text` asks and before it could say so. */
    crashAfter: async (text: string, act: () => Promise<unknown>) => {
      const done = github.loseReplyTo(text);
      await act();
      await done;
      await crash();
    },
  };
};
export type TemplatesKernel = Awaited<ReturnType<typeof templatesKernel>>;

const modelsOf = (template: string) =>
  template === "land-stack" ? [] : template === "second-opinion" ? [MODEL, OTHER] : [MODEL];

export const check = (name: string, conclusion: FakeCheck["conclusion"], job = 1): FakeCheck => ({
  name,
  status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
  conclusion,
  job,
});
