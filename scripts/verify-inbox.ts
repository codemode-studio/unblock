import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

import * as S from "effect/Schema";

import { makeFakeGitHub } from "../apps/cli/test/fake-github.ts";
import { signInGh } from "../apps/cli/test/gh-accounts.ts";
import { overMcp } from "../apps/cli/test/stdio-mcp.ts";
import { GIT_ENV, SCRATCH } from "./git-isolation.ts";

const root = path.dirname(import.meta.dirname);
const name = "in-" + randomUUID().slice(0, 8);
const folder = path.join(SCRATCH, "tmp", name);
const home = path.join(folder, "home");
const repo = path.join(folder, "repo");
const evidence = path.join(SCRATCH, "proof", name + ".json");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const revision = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain") !== "";
const steps: Array<{ action: string; result: unknown }> = [];
const checks: string[] = [];
const passed = (check: string) => {
  checks.push(check);
  console.log("PASS", check);
};

for (const key of Object.keys(process.env)) {
  if (/^(UNBLOCK_|GIT_|GH_|GITHUB_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, GIT_ENV, {
  GIT_ALLOW_PROTOCOL: "file",
  HOME: folder,
  XDG_CONFIG_HOME: path.join(folder, ".config"),
  UNBLOCK_HOME: home,
});

const execute = async (file: string, args: string[]) => {
  const { stdout } = await promisify(execFile)(process.execPath, [file, ...args], {
    cwd: root,
    timeout: 60_000,
  });
  return stdout.trim();
};
const scratch = (...args: string[]) => execute("scripts/scratch.ts", args);
const un = async (...args: string[]) => {
  const output = await execute("apps/cli/src/main.ts", args);
  const result: unknown = output.startsWith("{") ? JSON.parse(output) : output;
  steps.push({ action: "un " + args.join(" "), result });
  return result;
};
const run = (id: string, input: object = {}) => un("run", id, "--input", JSON.stringify(input));

const status = async () => {
  const state = S.decodeUnknownSync(
    S.Struct({
      pid: S.Number,
      extensions: S.Struct({ active: S.Array(S.String) }),
    }),
  )(await un("status", "--json"));
  for (const id of ["projects", "threads", "scripted", "source-control", "github", "inbox"]) {
    assert.ok(state.extensions.active.includes(id), id + " failed to load");
  }
  return state.pid;
};

const Environment = S.Struct({ env: S.Record(S.String, S.String) });
const started = S.decodeUnknownSync(
  S.Struct({ threadId: S.NonEmptyString, linkError: S.NullOr(S.String) }),
);
const inbox = async (expectedUnread: number) => {
  const page = S.decodeUnknownSync(
    S.Struct({
      unread: S.Int,
      items: S.Array(
        S.Struct({
          id: S.String,
          url: S.String,
          threadId: S.optional(S.String),
          seenAt: S.NullOr(S.String),
          doneAt: S.NullOr(S.String),
          snoozedUntil: S.NullOr(S.String),
        }),
      ),
    }),
  )(await run("inbox.list"));
  assert.equal(page.unread, expectedUnread);
  return page.items;
};
const emptyThread = async (threadId: string, url: string) => {
  const detail = S.decodeUnknownSync(
    S.Struct({
      agentFolder: S.String,
      projection: S.Struct({
        messages: S.Array(S.Unknown),
        runs: S.Array(S.Unknown),
        thread: S.Struct({
          id: S.String,
          projectId: S.String,
          issues: S.optional(S.Array(S.Struct({ url: S.String }))),
          pullRequests: S.optional(S.Array(S.Struct({ url: S.String }))),
          worktreePath: S.NullOr(S.String),
        }),
      }),
    }),
  )(await run("threads.get", { threadId }));
  const { thread, messages, runs } = detail.projection;
  assert.equal(thread.id, threadId);
  assert.deepEqual(messages, []);
  assert.deepEqual(runs, []);
  const links = [...(thread.issues ?? []), ...(thread.pullRequests ?? [])];
  assert.deepEqual(
    links.map((link) => link.url),
    [url],
  );
  return detail;
};

const verify = async () => {
  const first = await status();
  const login = "donnes-personal";
  const token = "gho_inboxVerificationLocalFixtureOnly";
  signInGh(home, [{ login, token, active: true }]);
  github.account(login, token);
  const repository = github.repository(login, "monodrive");
  const issue = github.issue(repository, { title: "Handle a full disk", author: login });
  const pull = github.pull(repository, {
    title: "Sync folders in parallel",
    head: "sync",
    author: login,
  });
  const removed = github.issue(repository, { title: "Recover my edits", author: login });
  const url = "https://github.com/" + login + "/monodrive";
  await run("settings.set", { id: "github.apiUrl", value: github.url });
  await run("settings.set", { id: "git.fetchInterval", value: 0 });
  await run("settings.set", { id: "inbox.pollInterval", value: 0 });
  await scratch("git", name, "--", "remote", "add", "origin", url + ".git");
  const { project } = S.decodeUnknownSync(S.Struct({ project: S.Struct({ id: S.String }) }))(
    await run("projects.add", { folder: repo }),
  );
  await run("inbox.refresh");
  const [firstItem] = await inbox(3);
  assert.ok(firstItem);
  await run("inbox.markSeen", { ids: [firstItem.id] });
  const items = await inbox(2);
  assert.ok(items.some((item) => item.seenAt !== null));
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => item.threadId === undefined));
  const itemAt = (suffix: string) => {
    const item = items.find((i) => i.url === url + suffix);
    assert.ok(item, "Missing " + suffix);
    return item;
  };
  const bug = itemAt("/issues/" + issue.number);
  const review = itemAt("/pull/" + pull.number);
  const missing = itemAt("/issues/" + removed.number);
  passed("Fresh kernel read the two issues and pull request from loopback GitHub");

  const input = {
    modelSelection: { instanceId: "scripted", model: "scripted-model" },
    accessMode: "auto",
  };
  const created = started(await run("inbox.startThread", { id: bug.id, ...input }));
  assert.equal(created.linkError, null);
  const detail = await emptyThread(created.threadId, bug.url);
  assert.equal(detail.projection.thread.projectId, project.id);
  assert.equal(detail.projection.thread.worktreePath, detail.agentFolder);
  assert.notEqual(detail.agentFolder, repo);
  const worktrees = await scratch("git", name, "--", "worktree", "list", "--porcelain");
  steps.push({ action: "git worktree list --porcelain", result: worktrees });
  assert.ok(worktrees.split("\n").includes("worktree " + detail.agentFolder));
  assert.equal(
    fs.readFileSync(path.join(detail.agentFolder, "README.md"), "utf8"),
    fs.readFileSync(path.join(repo, "README.md"), "utf8"),
  );
  passed("CLI created an empty issue thread in a real Git worktree");

  const linked = await overMcp(
    home,
    async (request) => {
      const call = async (accessMode: string) => {
        const params = {
          name: "inbox_startThread",
          arguments: { ...input, id: review.id, workspace: "folder", accessMode },
        };
        const result = await request("tools/call", params);
        steps.push({ action: "un mcp --level auto " + JSON.stringify(params), result });
        const reply = S.decodeUnknownSync(
          S.Struct({
            isError: S.optional(S.Boolean),
            content: S.Array(S.Struct({ text: S.String })),
          }),
        )(result);
        const [part] = reply.content;
        assert.ok(part);
        return { error: reply.isError, text: part.text };
      };
      const denied = await call("full-access");
      assert.ok(denied.error);
      assert.match(denied.text, /needs the full-access level/);
      const list = S.decodeUnknownSync(S.Struct({ total: S.Number }))(await run("threads.list"));
      assert.equal(list.total, 1);
      passed("MCP refused a higher access mode without creating a thread");
      const ok = await call("auto");
      assert.ok(!ok.error, ok.text);
      return started(JSON.parse(ok.text));
    },
    "auto",
  );
  assert.equal(linked.linkError, null);
  assert.equal((await emptyThread(linked.threadId, review.url)).agentFolder, fs.realpathSync(repo));
  passed("MCP linked the pull request in the existing checkout without a message");

  assert.equal(repository.issues.pop(), removed);
  const partial = started(
    await run("inbox.startThread", { ...input, id: missing.id, workspace: "folder" }),
  );
  assert.match(partial.linkError ?? "", /could not find/i);
  assert.equal((await inbox(2)).find((item) => item.id === missing.id)?.threadId, undefined);
  repository.issues.push(removed);
  await run("threads.linkIssue", { threadId: partial.threadId, issue: missing.url });
  const expected = new Map([
    [bug.id, created.threadId],
    [review.id, linked.threadId],
    [missing.id, partial.threadId],
  ]);
  assert.equal(new Set(expected.values()).size, 3);
  const checkLinks = async () => {
    assert.deepEqual(
      await inbox(2),
      items.map((item) => Object.assign({}, item, { threadId: expected.get(item.id) })),
    );
    assert.equal(
      S.decodeUnknownSync(S.Struct({ total: S.Number }))(await run("threads.list")).total,
      3,
    );
  };
  await checkLinks();
  passed(
    "A vanished issue returned an error and a usable thread ID. Relinking preserved all marks and created no duplicate",
  );
  await un("stop");
  await disconnect();
  steps.push({
    action: "Close the GitHub fixture before restart",
    result: { requests: github.requests.length },
  });
  await un("serve", "--detach");
  assert.notEqual(await status(), first);
  await checkLinks();
  await emptyThread(partial.threadId, missing.url);
  passed(
    "A new kernel process returned the same three links and two unread items while GitHub was offline",
  );

  const threadId = created.threadId;
  const text = "Check the linked issue.";
  const answer = "I can continue in this checkout.";
  const { runId } = S.decodeUnknownSync(S.Struct({ runId: S.String }))(
    await run("threads.send", { threadId, text }),
  );
  const turn = S.decodeUnknownSync(
    S.Struct({ turn: S.Number, runId: S.String, text: S.String, cwd: S.String }),
  )(
    JSON.parse(
      await execute("apps/cli/src/main.ts", [
        "run",
        "scripted.next-turn",
        "--input",
        JSON.stringify({ threadId }),
      ]),
    ),
  );
  steps.push({ action: "scripted.next-turn (selected fields)", result: turn });
  assert.equal(turn.runId, runId);
  assert.equal(turn.text, text);
  assert.equal(turn.cwd, detail.agentFolder);
  await run("scripted.text", { turn: turn.turn, itemId: "reply", text: answer, completed: true });
  await run("scripted.complete", { turn: turn.turn });
  assert.partialDeepStrictEqual(
    await run("threads.wait", { threadId, runId, timeoutSeconds: 30 }),
    { timedOut: false, runId, status: "completed" },
  );
  assert.partialDeepStrictEqual(await run("threads.get", { threadId }), {
    projection: {
      messages: [
        { role: "user", text },
        { role: "assistant", text: answer },
      ],
    },
  });
  passed("An explicit send after restart produced one scripted reply in the issue worktree");
};

fs.mkdirSync(path.dirname(evidence), { recursive: true });
assert.ok(!fs.existsSync(folder));
const github = await makeFakeGitHub();
let closed: ReturnType<typeof github.close> | undefined;
const disconnect = () => (closed ??= github.close());
let complete = false;
try {
  const launch = S.decodeUnknownSync(Environment)(
    JSON.parse(await scratch("up", name, "--scripted", "--fake-agents", "--repo")),
  );
  assert.equal(launch.env.UNBLOCK_HOME, home);
  Object.assign(process.env, launch.env);
  await verify();
  complete = true;
} finally {
  await disconnect();
  try {
    if (fs.existsSync(path.join(folder, "scratch.json"))) await scratch("down", name);
    assert.ok(!fs.existsSync(folder));
    passed("Scratch kernel and checkout removed");
  } finally {
    const requests = github.requests.map(({ method, path: endpoint, operations }) => ({
      method,
      path: endpoint,
      operations,
    }));
    const report = {
      revision,
      dirty,
      at: new Date().toISOString(),
      node: process.version,
      complete: complete && !fs.existsSync(folder),
      checks,
      steps,
      requests,
    };
    fs.writeFileSync(evidence, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    console.log("Evidence", evidence);
  }
}
