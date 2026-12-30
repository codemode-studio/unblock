import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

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
const SECOND_WRITER = NodeURL.fileURLToPath(new URL("./fixtures/second-writer", import.meta.url));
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

const gone = (id: string) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    yield* client["extension.watch"]().pipe(
      Stream.filter((event) =>
        event._tag === "Snapshot"
          ? event.extensions.every((status) => status.id !== id)
          : event._tag === "Removed" && event.id === id,
      ),
      Stream.runHead,
    );
  });

const modelArgument = (args: ReadonlyArray<string>) => args[args.indexOf("--model") + 1];

const person = (level: Caller["level"]): Caller => ({ who: "person", level });

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) =>
    "reason" in error && typeof error.reason === "string" ? error.reason : error.message,
  );

const setWriter = (value: { agent: string; model?: string } | null) =>
  value === null
    ? invoke("settings.reset", { id: "threads.writer" })
    : invoke("settings.set", { id: "threads.writer", value });

/** The empty folder every writer runs in, which no repository is. */
const writerFolder = () =>
  NodePath.join(kernel.home, "spaces", "default", "data", "threads", "writer");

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
      expect(lastPrint().cwd).toBe(writerFolder());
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
      expect(lastPrint().cwd).toBe(writerFolder());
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
      expect(lastPrint().cwd).toBe(writerFolder());
      expect(branch).toBe("feat/add-search-for-files-lock");
    },
  );

  it(
    "writes with Claude Code unless threads.writer names another agent and model, never sends code to an agent that may run commands, and lists who can write when the named one cannot",
    SLOW,
    async () => {
      const work = repositoryIn("choice");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      replyFromClaude({ subject: "Add search", body: "" });
      const result = await kernel.run(
        Effect.gen(function* () {
          const listed = yield* invoke<
            ReadonlyArray<{ id: string; models?: ReadonlyArray<{ slug: string }> }>
          >("threads.providers", {});
          const model = listed.find((agent) => agent.id === CLAUDE)?.models?.at(-1)?.slug ?? "";
          yield* setWriter(null);
          const unset = yield* writeCommitMessage(work);
          const smallModel = lastPrint().args;
          yield* setWriter({ agent: CLAUDE, model });
          const chosen = yield* writeCommitMessage(work);
          const chosenModel = lastPrint().args;
          yield* setWriter({ agent: "scripted" });
          const space = yield* writeCommitMessage(work);
          yield* invoke("scripted.offer-again", { unavailable: "It is being rebuilt." });
          const off = yield* why(writeCommitMessage(work)).pipe(
            Effect.ensuring(Effect.orDie(invoke("scripted.offer-again", {}))),
          );
          yield* setWriter({ agent: "codex" });
          const codex = yield* why(writeCommitMessage(work));
          yield* setWriter({ agent: "scripted-other" });
          yield* invoke("scripted.offer-other", {});
          const cannot = yield* why(writeCommitMessage(work));
          yield* setWriter({ agent: CLAUDE, model: "no-such-model" });
          const noModel = yield* why(writeCommitMessage(work));
          return {
            model,
            unset,
            smallModel,
            chosen,
            chosenModel,
            space,
            off,
            codex,
            cannot,
            noModel,
          };
        }),
      );
      expect(result.unset.writtenBy).toEqual({ agent: CLAUDE, name: "Claude Code" });
      expect(result.chosen.writtenBy).toEqual({
        agent: CLAUDE,
        name: "Claude Code",
        model: result.model,
      });
      expect(modelArgument(result.chosenModel)).not.toBe(modelArgument(result.smallModel));
      expect(result.space).toEqual({
        message: "Scripted commit\n\nWritten by the scripted agent.",
        writtenBy: { agent: "scripted", name: "Scripted agent" },
      });
      expect(result.off).toBe(
        "Scripted agent, which threads.writer names, cannot write now: It is being rebuilt.. These can: Claude Code (claudeAgent).",
      );
      expect(result.codex).toBe(
        "Codex, which threads.writer names, writes only thread titles: it does not declare that it writes without running commands, so Unblock sends it no code. Set threads.writer to another agent. These can: Claude Code (claudeAgent), Scripted agent (scripted).",
      );
      expect(result.cannot).toBe(
        "Other scripted agent, which threads.writer names, cannot write text. Set threads.writer to another agent. These can: Claude Code (claudeAgent), Scripted agent (scripted).",
      );
      expect(result.noModel).toBe(
        "Claude Code has no model no-such-model. Set threads.writer's model to one threads.providers lists for it, or leave it out.",
      );
    },
  );

  it("sends only the files named, and refuses an ignored one", SLOW, async () => {
    const work = repositoryIn("files");
    NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const searchNamed = 1;\n");
    NodeFS.writeFileSync(NodePath.join(work, "other.ts"), "export const otherUnnamed = 2;\n");
    NodeFS.writeFileSync(NodePath.join(work, "secret.env"), "TOKEN=never-sent-to-a-model\n");
    replyFromClaude({ subject: "Add search", body: "" });
    const result = await kernel.run(
      Effect.gen(function* () {
        yield* setWriter({ agent: CLAUDE });
        yield* writeCommitMessage(work, { files: ["search.ts"] });
        const named = lastPrompt();
        const ignored = yield* why(writeCommitMessage(work, { files: ["secret.env"] }));
        return { named, ignored, after: lastPrompt() };
      }),
    );

    expect(result.named).toContain("searchNamed");
    expect(result.named).not.toContain("otherUnnamed");
    expect(result.ignored).toBe("Git command exited with a non-zero status.");
    expect(result.after).toBe(result.named);
  });

  it(
    "names files while a merge waits for its commit, and leaves the merge waiting",
    SLOW,
    async () => {
      const work = repositoryIn("merging");
      const write = (name: string, text: string) =>
        NodeFS.writeFileSync(NodePath.join(work, name), text);
      gitIn(work, "switch", "-q", "-c", "topic");
      write("README.md", "# topic\n");
      gitIn(work, "commit", "-q", "-am", "topic");
      gitIn(work, "switch", "-q", "main");
      write("README.md", "# main\n");
      gitIn(work, "commit", "-q", "-am", "main");
      expect(() => gitIn(work, "merge", "-q", "topic")).toThrow();
      write("README.md", "# resolvedMarker\n");
      write("later.ts", "export const laterMarker = 1;\n");
      replyFromClaude({ subject: "Merge topic", body: "" });
      const prompt = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          yield* writeCommitMessage(work, { files: ["README.md"] });
          return lastPrompt();
        }),
      );

      expect(prompt).toContain("resolvedMarker");
      expect(prompt).not.toContain("laterMarker");
      expect(NodeFS.existsSync(NodePath.join(work, ".git", "MERGE_HEAD"))).toBe(true);
    },
  );

  it("sends a repository's AGENTS.md only when it is a small regular file", SLOW, async () => {
    const work = repositoryIn("instructions");
    NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
    replyFromClaude({ subject: "Add search", body: "" });
    const agents = NodePath.join(work, "AGENTS.md");
    const sentWith = (write: () => void) =>
      Effect.gen(function* () {
        NodeFS.rmSync(agents, { force: true });
        write();
        yield* writeCommitMessage(work);
        return lastPrompt();
      });
    const prompts = await kernel.run(
      Effect.gen(function* () {
        yield* setWriter({ agent: CLAUDE });
        const small = yield* sentWith(() => NodeFS.writeFileSync(agents, "small-rules-marker\n"));
        const linked = yield* sentWith(() => {
          NodeFS.writeFileSync(NodePath.join(work, "rules.txt"), "linked-rules-marker\n");
          NodeFS.symlinkSync("rules.txt", agents);
        });
        const large = yield* sentWith(() =>
          NodeFS.writeFileSync(agents, `large-rules-marker\n${"x".repeat(20_001)}`),
        );
        return { small, linked, large };
      }),
    );

    expect(prompts.small).toContain("Local AGENTS.md:\nsmall-rules-marker");
    expect(prompts.linked).not.toContain("Local AGENTS.md:");
    expect(prompts.large).not.toContain("Local AGENTS.md:");
  });

  it(
    "refuses an empty pull request title or branch name instead of a placeholder",
    SLOW,
    async () => {
      const work = repositoryIn("empty");
      gitIn(
        work,
        "remote",
        "add",
        "origin",
        "https://github.com/donnes-personal/fsearch-empty.git",
      );
      github.repository("donnes-personal", "fsearch-empty");
      gitIn(work, "switch", "-q", "-c", "search");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      gitIn(work, "add", "search.ts");
      gitIn(work, "commit", "-q", "-m", "feat: search files by name");
      const reasons = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          replyFromClaude({ title: "  ", body: "Body." });
          const title = yield* why(
            invoke("source-control.writePullRequest", { folder: work, base: "main" }),
          );
          const { threadId } = yield* invoke<{ threadId: string }>("threads.create", {
            folder: work,
            modelSelection: scripted,
            accessMode: "full-access",
          });
          yield* invoke("threads.send", { threadId, text: "Let people search files by name." });
          replyFromClaude({ branch: "  " });
          const branch = yield* why(invoke("threads.writeBranchName", { threadId }));
          return { title, branch };
        }),
      );

      expect(reasons).toEqual({
        title: "Claude Code could not write a pull request: The model returned an empty title.",
        branch:
          "Claude Code could not write a branch name: The model returned an empty branch name.",
      });
    },
  );

  it(
    "refuses a second extension that offers to write from code, naming both, and sends it nothing",
    SLOW,
    async () => {
      const work = repositoryIn("second");
      NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
      const target = NodePath.join(kernel.home, "spaces", "default", "extensions", "second-writer");
      NodeFS.cpSync(NodePath.join(SECOND_WRITER, "src"), NodePath.join(target, "src"), {
        recursive: true,
      });
      NodeFS.copyFileSync(
        NodePath.join(SECOND_WRITER, "extension.json"),
        NodePath.join(target, "extension.json"),
      );
      try {
        const reason = await kernel.run(
          Effect.gen(function* () {
            yield* activeAll(["second-writer"]);
            yield* setWriter({ agent: CLAUDE });
            return yield* why(writeCommitMessage(work));
          }),
        );
        expect(reason).toBe(
          "More than one extension writes text from code: threads, second-writer. None of them is sent your changes until one is left. Turn all but one off.",
        );
      } finally {
        NodeFS.rmSync(target, { recursive: true, force: true });
        await kernel.run(gone("second-writer"));
      }
    },
  );

  it("runs at most four writers at once and refuses a fifth", SLOW, async () => {
    const work = repositoryIn("busy");
    NodeFS.writeFileSync(NodePath.join(work, "search.ts"), "export const search = () => [];\n");
    await kernel.run(
      Effect.gen(function* () {
        yield* setWriter({ agent: "scripted" });
        yield* invoke("scripted.hold-titles", { held: true });
      }),
    );
    const writing = Array.from({ length: 4 }, () => kernel.fork(writeCommitMessage(work)));
    try {
      const fifth = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("scripted.held-writes", { count: 4 });
          return yield* why(writeCommitMessage(work));
        }),
      );
      expect(fifth).toBe(
        "4 texts are being written already, the most at once. Try again once one is done.",
      );
    } finally {
      await kernel.run(invoke("scripted.hold-titles", { held: false }));
    }
    const written = await Promise.all(writing.map((each) => Effect.runPromise(Fiber.join(each))));
    expect(written.map((each) => each.message)).toEqual(
      Array.from({ length: 4 }, () => "Scripted commit\n\nWritten by the scripted agent."),
    );
  });

  it("stops reading changes that never finish at the command's limit", SLOW, async () => {
    const work = repositoryIn("filter");
    const fifo = NodePath.join(work, "..", `${NodePath.basename(work)}-filter`);
    NodeChildProcess.execFileSync("mkfifo", [fifo]);
    NodeFS.writeFileSync(NodePath.join(work, ".gitattributes"), "*.txt filter=held\n");
    gitIn(work, "config", "filter.held.clean", `read _ < '${fifo}'; cat`);
    NodeFS.writeFileSync(NodePath.join(work, "notes.txt"), "held by its filter\n");
    try {
      const reason = await kernel.run(
        Effect.gen(function* () {
          yield* setWriter({ agent: CLAUDE });
          return yield* why(writeCommitMessage(work, { timeoutSeconds: 1 }));
        }),
      );
      expect(reason).toBe(
        "Unblock stopped writing a commit message after 1 seconds: reading what to send and Claude Code's writing took longer. Try again, allow longer with timeoutSeconds (up to 170), or set threads.writer to another agent.",
      );
    } finally {
      const unheld = NodeFS.openSync(fifo, "r+");
      NodeFS.writeSync(unheld, "go\n".repeat(8));
      NodeFS.closeSync(unheld);
      NodeFS.rmSync(fifo, { force: true });
    }
  });

  it(
    "fails when the agent fails or writes nothing, and stops one that never answers, with what it started, at the limit and when its caller leaves",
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
      const atLimit = holdClaudePrint({ child: true });
      try {
        const reason = await kernel.run(why(writeCommitMessage(work, { timeoutSeconds: 1 })));
        expect(reason).toBe(
          "Unblock stopped writing a commit message after 1 seconds: reading what to send and Claude Code's writing took longer. Try again, allow longer with timeoutSeconds (up to 170), or set threads.writer to another agent.",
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
