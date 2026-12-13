import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import type { Caller } from "@unblock/contracts/caller";
import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  failClaudePrints,
  holdClaudePrint,
  lastPrint,
  lastPrompt,
  replyFromClaude,
} from "./fake-claude.ts";
import { signInGh } from "./fake-gh.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import { gitIn, invoke, invokeAs, scripted, start } from "./scripted-kernel.ts";

const SLOW = { timeout: 120_000 };
const TOKEN = "gho_writingTestTokenThatMustNeverLeak01";
const CLAUDE = "claudeAgent";

let kernel: Awaited<ReturnType<typeof start>>;
let github: Awaited<ReturnType<typeof makeFakeGitHub>>;

const activeAll = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.scan(
        (): ReadonlyMap<string, ExtensionStatus> => new Map(),
        (current, event) => {
          if (event._tag === "Snapshot") {
            return new Map(event.extensions.map((status) => [status.id, status]));
          }
          const next = new Map(current);
          if (event._tag === "Removed") next.delete(event.id);
          else next.set(event.status.id, event.status);
          return next;
        },
      ),
      Stream.filter((all) => ids.every((id) => all.get(id)?.state === "active")),
      Stream.runHead,
    );
  });

const person = (level: Caller["level"]): Caller => ({ who: "person", level });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const setWriter = (value: { agent: string; model?: string } | null) =>
  invoke("settings.set", { id: "threads.writer", value });

/** A repository whose history and files are all this file's, with its own scratch folder. */
const repositoryIn = (name: string) => {
  const work = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(kernel.home, `${name}-`)));
  gitIn(work, "init", "-q", "-b", "main");
  NodeFS.writeFileSync(NodePath.join(work, ".gitignore"), "secret.env\n");
  NodeFS.writeFileSync(NodePath.join(work, "README.md"), "# fsearch\n");
  gitIn(work, "add", ".");
  gitIn(work, "commit", "-q", "-m", "feat: start fsearch");
  return work;
};

interface Written {
  readonly message: string;
  readonly writtenBy: { readonly agent: string; readonly name: string; readonly model?: string };
}

const writeCommitMessage = (folder: string, extra: object = {}) =>
  invoke<Written>("git.writeCommitMessage", { folder, ...extra });

const promptSection = (prompt: string, heading: string) =>
  prompt.slice(prompt.indexOf(`${heading}\n`) + heading.length + 1);

beforeAll(async () => {
  github = await makeFakeGitHub();
  github.account("donnes-personal", TOKEN);
  kernel = await start("writing-");
  signInGh(kernel.home, [{ login: "donnes-personal", token: TOKEN, active: true }]);
  await kernel.run(
    Effect.gen(function* () {
      yield* activeAll(["git", "source-control", "github", "agent-claude"]);
      yield* invoke("settings.set", { id: "git.fetchInterval", value: 0 });
      yield* invoke("settings.set", { id: "github.apiUrl", value: github.url });
      yield* invoke("agent-claude.refresh", {});
    }),
  );
}, SLOW.timeout);

afterAll(async () => {
  kernel?.kill();
  await kernel?.stop();
  await github?.close();
});

describe("writing text with an agent", () => {
  it(
    "writes a commit message from staged and unstaged changes, sends the cut diff without ignored or binary files, and commits nothing",
    SLOW,
    async () => {
      const work = repositoryIn("commit");
      NodeFS.writeFileSync(NodePath.join(work, "README.md"), "# fsearch\n\nSearch files fast.\n");
      gitIn(work, "add", "README.md");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      NodeFS.writeFileSync(NodePath.join(work, "secret.env"), "TOKEN=never-sent-to-a-model\n");
      NodeFS.writeFileSync(
        NodePath.join(work, "logo.bin"),
        Buffer.from([0, 1, 2, 0, ...Buffer.from("binary-bytes-never-sent")]),
      );
      NodeFS.writeFileSync(
        NodePath.join(work, "big.txt"),
        Array.from({ length: 4_000 }, (_, n) => `line ${n} of a long file\n`).join(""),
      );
      const head = gitIn(work, "rev-parse", "HEAD");
      const staged = gitIn(work, "diff", "--cached", "--name-only");
      replyFromClaude({ subject: "Describe fsearch and add search", body: "- add search()" });

      const written = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          return yield* writeCommitMessage(work);
        }),
      );

      expect(written).toEqual({
        message: "Describe fsearch and add search\n\n- add search()",
        writtenBy: { agent: CLAUDE, name: "Claude Code" },
      });
      const prompt = lastPrompt();
      expect(lastPrint().cwd).toBe(work);
      expect(prompt).toContain("Search files fast.");
      expect(prompt).toContain("A\tsearch.ts");
      expect(prompt).toContain("Recent commit subjects from this repository:\nfeat: start fsearch");
      expect(prompt).not.toContain("secret.env");
      expect(prompt).not.toContain("never-sent-to-a-model");
      expect(prompt).not.toContain("binary-bytes-never-sent");
      const patch = promptSection(prompt, "Staged patch:");
      expect(patch.endsWith("[truncated]")).toBe(true);
      expect(patch.length).toBeLessThanOrEqual(40_000 + "\n\n[truncated]".length);
      expect(gitIn(work, "rev-parse", "HEAD")).toBe(head);
      expect(gitIn(work, "diff", "--cached", "--name-only")).toBe(staged);
    },
  );

  it(
    "writes a pull request's title and body from its branch's commits, diff and template, and opens nothing",
    SLOW,
    async () => {
      const work = repositoryIn("pull");
      gitIn(work, "remote", "add", "origin", "https://github.com/donnes-personal/fsearch.git");
      github.repository("donnes-personal", "fsearch");
      NodeFS.mkdirSync(NodePath.join(work, ".github"));
      NodeFS.writeFileSync(
        NodePath.join(work, ".github", "pull_request_template.md"),
        "## Why\n\n## Checked\n",
      );
      gitIn(work, "add", ".github");
      gitIn(work, "commit", "-q", "-m", "chore: add a pull request template");
      gitIn(work, "switch", "-q", "-c", "search");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      gitIn(work, "add", "search.ts");
      gitIn(work, "commit", "-q", "-m", "feat: search files by name");
      replyFromClaude({ title: "feat: search files by name", body: "## Why\n\nTo find files." });
      const before = github.requests.length;

      const written = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          return yield* invoke("source-control.writePullRequest", { folder: work, base: "main" });
        }),
      );

      expect(written).toEqual({
        title: "feat: search files by name",
        body: "## Why\n\nTo find files.",
        baseBranch: "main",
        headBranch: "search",
        writtenBy: { agent: CLAUDE, name: "Claude Code" },
      });
      const prompt = lastPrompt();
      expect(prompt).toContain("Base branch: main\nHead branch: search");
      expect(promptSection(prompt, "Commits:")).toMatch(/^[0-9a-f]+ feat: search files by name/);
      expect(prompt).toContain("+export const search");
      expect(prompt).toContain("Repository change request template:\n## Why\n\n## Checked");
      expect(github.requests.slice(before).filter((each) => each.method !== "GET")).toEqual([]);
      expect(github.repository("donnes-personal", "fsearch").pulls).toEqual([]);
    },
  );

  it(
    "names a branch after a thread's first message with a valid Git ref whatever the agent returns",
    SLOW,
    async () => {
      const work = repositoryIn("branch");
      replyFromClaude({ branch: "  Feat//Add ~Search^: for *files*.lock/ " });
      const { branch } = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: work,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* invoke("threads.send", { threadId, text: "Let people search files by name." });
          return yield* invoke<{ branch: string }>("threads.writeBranchName", { threadId });
        }),
      );

      expect(lastPrompt()).toContain("Let people search files by name.");
      expect(branch).toBe("feat/add-search-for-files-lock");
      expect(
        NodeChildProcess.execFileSync("git", ["check-ref-format", "--branch", branch], {
          encoding: "utf8",
        }).trim(),
      ).toBe(branch);
    },
  );

  it(
    "writes with the agent and model threads.writer names, the first signed-in writer when it names none, and says what to set when that agent cannot write",
    SLOW,
    async () => {
      const work = repositoryIn("choice");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      replyFromClaude({ subject: "Add search", body: "" });
      const result = await kernel.run(
        Effect.gen(function* () {
          const listed = yield* invoke<
            ReadonlyArray<{
              id: string;
              available: boolean;
              textGeneration?: boolean;
              models?: ReadonlyArray<{ slug: string }>;
            }>
          >("threads.providers", {});
          const claude = listed.find((agent) => agent.id === CLAUDE);
          const model = claude?.models?.at(-1)?.slug ?? "";
          yield* setWriter({ agent: CLAUDE });
          yield* writeCommitMessage(work);
          const smallModel = lastPrint().args;
          yield* setWriter({ agent: CLAUDE, model });
          const chosen = yield* writeCommitMessage(work);
          const chosenModel = lastPrint().args;
          yield* setWriter(null);
          const first = yield* writeCommitMessage(work);
          yield* setWriter({ agent: "scripted-other" });
          yield* invoke("scripted.offer-other", {});
          const cannot = yield* why(writeCommitMessage(work));
          yield* setWriter({ agent: CLAUDE, model: "no-such-model" });
          const noModel = yield* why(writeCommitMessage(work));
          return {
            model,
            chosen,
            modelArgument: (args: ReadonlyArray<string>) => args[args.indexOf("--model") + 1],
            smallModel,
            chosenModel,
            first,
            firstExpected: listed.find((agent) => agent.available && agent.textGeneration)?.id,
            cannot,
            noModel,
          };
        }),
      );

      expect(result.chosen.writtenBy).toEqual({
        agent: CLAUDE,
        name: "Claude Code",
        model: result.model,
      });
      expect(result.modelArgument(result.chosenModel)).not.toBe(
        result.modelArgument(result.smallModel),
      );
      expect(result.first.writtenBy.agent).toBe(result.firstExpected);
      expect(result.cannot).toBe(
        "Other scripted agent, which threads.writer names, cannot write text. Set threads.writer to another agent. These can: Scripted agent (scripted), Claude Code (claudeAgent), Codex (codex).",
      );
      expect(result.noModel).toBe(
        "Claude Code has no model no-such-model. Set threads.writer's model to one threads.providers lists for it, or leave it out.",
      );
    },
  );

  it(
    "fails when the agent fails or writes nothing, and stops one that never answers at the limit and when its caller leaves",
    SLOW,
    async () => {
      const work = repositoryIn("failing");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      await kernel.run(setWriter({ agent: CLAUDE }));

      failClaudePrints("the model is overloaded");
      const failed = await kernel
        .run(why(writeCommitMessage(work)))
        .finally(() => failClaudePrints(undefined));
      expect(failed).toBe(
        "Claude Code could not write a commit message: Claude CLI command failed: the model is overloaded",
      );

      replyFromClaude({ subject: "  ", body: "" });
      expect(await kernel.run(why(writeCommitMessage(work)))).toBe(
        "Claude Code could not write a commit message: The model returned an empty subject.",
      );

      replyFromClaude({ subject: "Add search", body: "" });
      const atLimit = holdClaudePrint();
      try {
        const reason = await kernel.run(why(writeCommitMessage(work, { timeoutSeconds: 1 })));
        expect(reason).toBe(
          "Claude Code did not write a commit message within 1 seconds, so Unblock stopped it. Try again, allow longer with timeoutSeconds, or set threads.writer to another agent.",
        );
        await atLimit.ended;
      } finally {
        atLimit.release();
      }

      const left = holdClaudePrint();
      try {
        const call = kernel.fork(writeCommitMessage(work));
        await left.pid;
        await Effect.runPromise(Fiber.interrupt(call));
        await left.ended;
      } finally {
        left.release();
      }
    },
  );

  it(
    "lets a person who may change files ask, and refuses read-only people and threads' agents",
    SLOW,
    async () => {
      const work = repositoryIn("callers");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      replyFromClaude({ subject: "Add search", body: "" });
      const agent: Caller = { who: "agent", level: "full-access" };
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: work,
            modelSelection: scripted,
            accessMode: "full-access",
            workspace: { type: "folder" },
          });
          yield* invoke("threads.send", { threadId, text: "Add search." });
          const commands = [
            ["git.writeCommitMessage", { folder: work }],
            ["source-control.writePullRequest", { folder: work, base: "main" }],
            ["threads.writeBranchName", { threadId }],
          ] as const;
          const allowed = yield* invokeAs<Written>(
            person("auto-accept-edits"),
            "git.writeCommitMessage",
            { folder: work },
          );
          const refused = yield* Effect.forEach(commands, ([id, input]) =>
            Effect.all([
              why(invokeAs(person("read-only"), id, input)),
              why(invokeAs({ ...agent, thread: threadId }, id, input)),
            ]),
          );
          return { allowed, refused };
        }),
      );

      expect(result.allowed.message).toBe("Add search");
      expect(result.refused).toEqual(
        [
          "git.writeCommitMessage",
          "source-control.writePullRequest",
          "threads.writeBranchName",
        ].map((id) => [
          `${id} needs the auto-accept-edits level; this caller has read-only.`,
          `${id} is not available to agents.`,
        ]),
      );
    },
  );
});
