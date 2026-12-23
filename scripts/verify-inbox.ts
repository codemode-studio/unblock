import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import * as S from "effect/Schema";

import { makeFakeGitHub } from "../apps/cli/test/fake-github.ts";
import { signInGh } from "../apps/cli/test/gh-accounts.ts";
import { overMcp } from "../apps/cli/test/stdio-mcp.ts";
import { verification } from "./verification.ts";

const { verify, name, home, repo, env, scratch, status, run, un, nextTurn, steps, passed } =
  verification("in");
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

const checkInbox = async () => {
  const first = await status("source-control", "github", "inbox");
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

  const onGitHub = { source: "source-control", account: "github.com" };
  const choices = S.decodeUnknownSync(
    S.Struct({
      sorts: S.Array(S.Struct({ id: S.String })),
      filters: S.Array(S.Struct({ id: S.String })),
    }),
  )(await run("inbox.filters", onGitHub));
  assert.ok(choices.sorts.some((sort) => sort.id === "readiness"));
  assert.ok(choices.filters.some((filter) => filter.id === "author"));
  const narrowed = { ...onGitHub, sort: "readiness", filters: { author: login, kind: "issue" } };
  const issues = S.decodeUnknownSync(S.Struct({ items: S.Array(S.Struct({ id: S.String })) }));
  assert.deepEqual(
    issues(await run("inbox.list", narrowed))
      .items.map((item) => item.id)
      .toSorted(),
    [bug.id, missing.id].toSorted(),
  );
  const mcpListed = await overMcp(
    home,
    async (request) => {
      const params = { name: "inbox_list", arguments: narrowed };
      const result = await request("tools/call", params);
      steps.push({ action: "un mcp --level auto " + JSON.stringify(params), result });
      const reply = S.decodeUnknownSync(
        S.Struct({ content: S.Array(S.Struct({ text: S.String })) }),
      )(result);
      return issues(JSON.parse(reply.content[0]?.text ?? "{}"));
    },
    "auto",
    env,
  );
  assert.equal(mcpListed.items.length, 2);
  passed("CLI and MCP sorted and filtered by the code host's own sorts and filters");

  const marked = S.decodeUnknownSync(
    S.Struct({
      items: S.Array(
        S.Struct({
          id: S.String,
          doneAt: S.NullOr(S.String),
          snoozedUntil: S.NullOr(S.String),
        }),
      ),
    }),
  );
  const until = new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString();
  const ids = [missing.id];
  await run("inbox.snooze", { ids, until });
  await run("inbox.markDone", { ids });
  const undone = await overMcp(
    home,
    async (request) => {
      const params = { name: "inbox_reopen", arguments: { ids } };
      const result = await request("tools/call", params);
      steps.push({ action: "un mcp --level auto " + JSON.stringify(params), result });
      const reply = S.decodeUnknownSync(
        S.Struct({ content: S.Array(S.Struct({ text: S.String })) }),
      )(result);
      return marked(JSON.parse(reply.content[0]?.text ?? "{}"));
    },
    "auto",
    env,
  );
  assert.deepEqual(undone.items, [{ id: missing.id, doneAt: null, snoozedUntil: until }]);
  await run("inbox.markDone", { ids });
  assert.deepEqual(marked(await run("inbox.reopen", { ids })), undone);
  assert.deepEqual(marked(await run("inbox.reopen", { ids })).items, [
    { id: missing.id, doneAt: null, snoozedUntil: null },
  ]);
  passed("Undoing Done over MCP and the CLI put a snoozed issue back until the same time");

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
    env,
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
  assert.notEqual(await status("source-control", "github", "inbox"), first);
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
  const turn = await nextTurn(threadId);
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

const github = await makeFakeGitHub();
let closed: ReturnType<typeof github.close> | undefined;
const disconnect = () => (closed ??= github.close());
try {
  await verify(checkInbox, () => ({
    requests: github.requests.map(({ method, path: endpoint, operations }) => ({
      method,
      path: endpoint,
      operations,
    })),
  }));
} finally {
  await disconnect();
}
