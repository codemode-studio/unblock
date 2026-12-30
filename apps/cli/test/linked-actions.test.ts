import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as KernelClient from "@unblock/client";
import type { Caller, LinkOrigin } from "@unblock/contracts/caller";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { signInGh } from "./fake-gh.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import { connect } from "./http-mcp.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  scripted,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { computer, link, set, SLOW } from "./sync-kernels.ts";

const over = <A>(command: string, input: object) =>
  invoke<{ output: A }>("machines.call", { machine: "studio", command, input });

it(
  "switches and creates branches, groups a thread and asks for a new title on a linked machine, as far as the link reaches",
  SLOW,
  async () => {
    const [here, limited, studio] = await Promise.all([
      computer("macbook"),
      computer("limited"),
      computer("studio"),
    ]);
    await link(here, studio, "studio", "full-access");
    await link(limited, studio, "studio", "auto-accept-edits");
    const folder = repository(NodePath.join(studio.home, "monodrive"));
    const { threadId } = await studio.run(
      invoke<{ threadId: string }>("threads.create", {
        folder,
        workspace: { type: "folder" },
        modelSelection: scripted,
        accessMode: "full-access",
      }),
    );
    const refs = async () => {
      const { output } = await here.run(
        over<{ refs: ReadonlyArray<{ name: string; current: boolean }> }>("git.refs", { folder }),
      );
      return Object.fromEntries(output.refs.map(({ name, current }) => [name, current]));
    };

    const [main = ""] = Object.keys(await refs());
    await here.run(over("git.createBranch", { folder, name: "offline-queue", switch: true }));
    expect(await refs()).toEqual({ [main]: false, "offline-queue": true });
    await here.run(over("git.switch", { folder, name: main }));
    expect(await refs()).toEqual({ [main]: true, "offline-queue": false });

    const { output } = await here.run(
      over<{ group: { id: string; name: string } }>("threads.group", {
        threadId,
        group: { name: "Sync" },
      }),
    );
    expect(output.group.name).toBe("Sync");
    const left = await here.run(over("threads.group", { threadId, group: null }));
    expect(left.output).toEqual({ group: null });

    await here.run(over("threads.rename", { threadId, regenerate: true }));
    const switching = over("git.switch", { folder, name: "offline-queue" });
    expect(await limited.run(why(switching))).toContain("git.switch");
    expect(await refs()).toMatchObject({ [main]: true });
  },
);

it(
  "watches a pull request for a thread started over a full-access link, as the account that link already reads it with",
  SLOW,
  async () => {
    const github = await makeFakeGitHub();
    try {
      const token = "gho_linkedWatchToken";
      github.account("donnes-personal", token);
      const pull = github.pull(github.repository("donnes-personal", "monodrive"), {
        title: "Retry uploads",
        head: "retry-uploads",
        author: "donnes-personal",
      });
      const [here, studio] = await Promise.all([computer("macbook"), computer("studio")]);
      signInGh(studio.home, [{ login: "donnes-personal", token, active: true }]);
      await studio.run(invoke("settings.set", { id: "github.apiUrl", value: github.url }));
      await link(here, studio, "studio", "full-access");
      const folder = repository(NodePath.join(studio.home, "monodrive"));
      gitIn(folder, "remote", "add", "origin", "https://github.com/donnes-personal/monodrive.git");
      const tokensOf = async <A>(work: Promise<A>) => {
        const from = github.requests.length;
        const answer = await work;
        return { answer, tokens: new Set(github.requests.slice(from).map((each) => each.token)) };
      };

      const started = await here.run(
        over<{ threadId: string }>("threads.create", {
          folder,
          workspace: { type: "folder" },
          modelSelection: scripted,
          accessMode: "full-access",
        }),
      );
      const { threadId } = started.output;
      const read = await tokensOf(
        here.run(over<{ title: string }>("source-control.read", { folder, number: pull.number })),
      );
      expect(read.answer.output.title).toBe("Retry uploads");
      expect(read.tokens).toEqual(new Set([token]));

      await here.run(over("threads.send", { threadId, text: "Look at the pull request" }));
      const turn = await studio.run(
        invoke<{ turn: number; mcp: { url: string; authorization: string } }>(
          "scripted.next-turn",
          { threadId },
        ),
      );
      const agent = await connect(turn.mcp.url, turn.mcp.authorization);
      const byAgent = await agent.call("source-control_read", { folder, number: pull.number });
      expect(byAgent.text).toContain("Retry uploads");
      await studio.run(invoke("scripted.complete", { turn: turn.turn }));

      const watch = await tokensOf(
        here.run(
          over<{ watching: boolean }>("threads.watchPullRequest", {
            threadId,
            pullRequest: String(pull.number),
          }),
        ),
      );
      expect(watch.answer.output).toMatchObject({ watching: true, wasWatching: false });
      expect(watch.tokens).toEqual(new Set([token]));
    } finally {
      await github.close();
    }
  },
);

interface Linked {
  readonly number: number;
  readonly title: string | null;
}

/** The thread's pull requests once `enough` of them are there, read as its stream reports changes. */
const pullRequestsWhen = (threadId: string, enough: (linked: ReadonlyArray<Linked>) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    const found = yield* client["stream.subscribe"]({
      id: "threads.thread",
      input: { threadId },
    }).pipe(
      Stream.mapEffect(() =>
        invoke<{ pullRequests: ReadonlyArray<Linked> }>("threads.pullRequests", { threadId }),
      ),
      Stream.map(({ pullRequests }) =>
        pullRequests.map(({ number, title }) => ({ number, title })),
      ),
      Stream.filter(enough),
      Stream.runHead,
    );
    return found._tag === "Some" ? found.value : yield* Effect.die("The thread's stream ended.");
  });

const create = (folder: string, accessMode: string) => ({
  folder,
  modelSelection: scripted,
  accessMode,
});

const finish = (threadId: string) =>
  Effect.gen(function* () {
    const { turn } = yield* invoke<{ turn: number }>("scripted.next-turn", { threadId });
    yield* invoke("scripted.complete", { turn });
  });

const LOCAL = { level: "full-access" } as const satisfies Caller;

const streamed = (
  caller: Caller,
  id: string,
  { through = 0, ...input }: { through?: number; after?: number; input: object },
) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id, caller, ...input }).pipe(
      Stream.takeUntil(({ sequence }) => sequence >= through),
      Stream.runCollect,
    );
  });

/** The outputs a limited link may read that name `of`'s pull requests or issue to `caller`. */
const outputsNaming = (
  caller: Caller,
  of: {
    readonly threadId: string;
    readonly slug: string;
    readonly pull: number;
    readonly issue: number;
    readonly titles: ReadonlyArray<string>;
    /** Where a client that saw the thread before it had any of them resumes. */
    readonly after: number;
  },
) =>
  Effect.gen(function* () {
    const { threadId, slug } = of;
    const input = { threadId };
    const ask = (id: string, asked: object) => invokeAs<unknown>(caller, id, asked);
    const now = yield* streamed(LOCAL, "threads.thread", { input });
    const cursor = Buffer.from(
      JSON.stringify({ settledAt: "2100-01-01T00:00:00.000Z", threadId }),
    ).toString("base64url");
    const read = {
      "threads.pullRequests": yield* ask("threads.pullRequests", input),
      "threads.read": yield* ask("threads.read", input),
      "threads.get": yield* ask("threads.get", input),
      "threads.list": yield* ask("threads.list", { settled: true }),
      "threads.list by pull request": yield* ask("threads.list", {
        pullRequest: { host: "github.com", repository: slug, number: of.pull },
      }),
      "threads.list by issue": yield* ask("threads.list", {
        issue: {
          tracker: "github",
          host: "github.com",
          scope: slug,
          key: String(of.issue),
        },
      }),
      "threads.olderSettled": yield* ask("threads.olderSettled", { cursor }),
      "threads.search by pull request": yield* ask("threads.search", { query: `#${of.pull}` }),
      "threads.search by issue": yield* ask("threads.search", { query: `#${of.issue}` }),
      "threads.shell": yield* streamed(caller, "threads.shell", { input: {} }),
      "threads.sidebar": yield* streamed(caller, "threads.sidebar", { input: {} }),
      "threads.thread": yield* streamed(caller, "threads.thread", { input }),
      "threads.thread resumed": yield* streamed(caller, "threads.thread", {
        input,
        after: of.after,
        through: now[0]!.sequence,
      }),
    };
    const names = [`${slug}/pull/`, `${slug}/issues/`, ...of.titles];
    return Object.entries(read).flatMap(([output, value]) => {
      const text = JSON.stringify(value);
      return names.some((name) => text.includes(name)) ? [output] : [];
    });
  });

const EVERY_OUTPUT = [
  "threads.pullRequests",
  "threads.read",
  "threads.get",
  "threads.list",
  "threads.list by pull request",
  "threads.list by issue",
  "threads.olderSettled",
  "threads.search by pull request",
  "threads.search by issue",
  "threads.shell",
  "threads.sidebar",
  "threads.thread",
  "threads.thread resumed",
];

/** Makes an adopted thread look as one that was read for before that waited for adoption. */
const forgetAdoption = (home: string, threadId: string) => {
  const database = new DatabaseSync(
    NodePath.join(home, "spaces/default/data/threads/userdata/statev2.sqlite"),
  );
  try {
    const run = (statement: string) => database.prepare(statement).run(threadId).changes;
    const unadopted = "SET payload_json = json_remove(payload_json, '$.linkOrigin.adopted')";
    expect([
      run(`UPDATE orchestration_v2_projection_threads ${unadopted} WHERE thread_id = ?`),
      run(
        "DELETE FROM orchestration_command_receipts WHERE command_id = 'command:handoff:' || ? || ':adopt'",
      ),
    ]).toEqual([1, 1]);
    run(`UPDATE orchestration_events ${unadopted} WHERE stream_id = ?`);
  } finally {
    database.close();
  }
};

it(
  "reads no pull request for a limited link's thread until a person adopts it, and reads a full-access link's",
  SLOW,
  async () => {
    const github = await makeFakeGitHub();
    try {
      const login = "donnes-personal";
      github.account(login, "gho_linkedBranchToken");
      const [limited, full, studio] = await Promise.all([
        computer("limited"),
        computer("macbook"),
        computer("studio"),
      ]);
      signInGh(studio.home, [{ login, token: "gho_linkedBranchToken", active: true }]);
      await set(studio, "github.apiUrl", github.url);
      await set(studio, "inbox.pollInterval", 0);
      await set(studio, "threads.linkFolders", [studio.home]);
      await link(limited, studio, "studio", "auto-accept-edits");
      await link(full, studio, "studio", "full-access");

      const checkouts = (name: string) => {
        const origin = `https://github.com/${login}/${name}.git`;
        const source = repository(NodePath.join(limited.home, name));
        const folder = NodePath.join(studio.home, name);
        gitIn(limited.home, "clone", "-q", source, folder);
        gitIn(source, "remote", "add", "origin", origin);
        gitIn(folder, "remote", "set-url", "origin", origin);
        return { source, folder, hosted: github.repository(login, name, { members: [login] }) };
      };
      const pullOf = (
        hosted: ReturnType<typeof checkouts>["hosted"],
        head: string,
        title: string,
      ) => github.pull(hosted, { title, head, author: login }).number;
      const branchOf = async (threadId: string) => {
        const { thread } = await studio.run(
          invoke<{ thread: { worktreePath: string } }>("threads.read", { threadId }),
        );
        return gitIn(thread.worktreePath, "branch", "--show-current");
      };
      const linkedOver = async (from: ScriptedKernel, threadId: string) => {
        const { output } = await from.run(
          over<{ pullRequests: ReadonlyArray<Linked> }>("threads.pullRequests", { threadId }),
        );
        return output.pullRequests.map(({ number, title }) => ({ number, title }));
      };

      const moved = checkouts("fsearch");
      const trusted = checkouts("vorea");
      const own = await limited.run(
        invoke<{ threadId: string }>("threads.create", create(moved.source, "full-access")),
      );
      const { handoff } = await limited.run(
        invoke<{ handoff: { threadId: string } }>("threads.handoff", {
          threadId: own.threadId,
          machine: "studio",
          timeoutSeconds: 60,
        }),
      );
      const fencedId = handoff.threadId;
      const sync = pullOf(moved.hosted, await branchOf(fencedId), "Sync");
      await studio.run(finish(fencedId));

      const started = await full.run(
        over<{ threadId: string }>("threads.create", create(trusted.folder, "full-access")),
      );
      const trustedId = started.output.threadId;
      await full.run(over("threads.send", { threadId: trustedId, text: "Speed it up." }));
      const speed = pullOf(trusted.hosted, await branchOf(trustedId), "Speed");
      await studio.run(finish(trustedId));
      const titled = (count: number) => (linked: ReadonlyArray<Linked>) =>
        linked.filter(({ title }) => title !== null).length === count;
      expect(await studio.run(pullRequestsWhen(trustedId, titled(1)))).toEqual([
        { number: speed, title: "Speed" },
      ]);
      expect(await linkedOver(limited, fencedId)).toEqual([]);
      expect(
        github.requests.filter((request) => JSON.stringify(request).includes("fsearch")),
      ).toEqual([]);

      const linkByHand = async (threadId: string, hosted: typeof moved.hosted, title: string) => {
        const number = pullOf(hosted, "by-hand", title);
        await studio.run(
          invoke("threads.linkPullRequest", { threadId, pullRequest: String(number) }),
        );
        return number;
      };
      const [seen] = await studio.run(
        streamed(LOCAL, "threads.thread", { input: { threadId: fencedId } }),
      );
      const byHand = await linkByHand(fencedId, moved.hosted, "By hand");
      await linkByHand(trustedId, trusted.hosted, "Trusted");
      await studio.run(pullRequestsWhen(trustedId, titled(2)));
      expect(await linkedOver(limited, fencedId)).toEqual([]);

      await studio.run(invoke("threads.adopt", { threadId: fencedId }));
      expect(await studio.run(pullRequestsWhen(fencedId, titled(2)))).toEqual([
        { number: byHand, title: "By hand" },
        { number: sync, title: "Sync" },
      ]);

      const issue = github.issue(moved.hosted, { title: "Slow cold scan", author: login }).number;
      await studio.run(invoke("threads.linkIssue", { threadId: fencedId, issue: String(issue) }));
      forgetAdoption(studio.home, fencedId);
      await studio.run(invoke("threads.settle", { threadId: fencedId }));
      const originOf = async (threadId: string) => {
        const { projection } = await studio.run(
          invoke<{
            projection: {
              thread: { linkOrigin: { sessionId: LinkOrigin["link"]; label: string } };
            };
          }>("threads.get", { threadId }),
        );
        const { sessionId, label } = projection.thread.linkOrigin;
        return { link: sessionId, label };
      };
      const overLimited = {
        level: "auto-accept-edits",
        origin: await originOf(fencedId),
      } as const satisfies Caller;
      const overFull = {
        level: "full-access",
        origin: await originOf(trustedId),
      } as const satisfies Caller;
      const naming = (caller: Caller) =>
        studio.run(
          outputsNaming(caller, {
            threadId: fencedId,
            slug: `${login}/fsearch`,
            pull: byHand,
            issue,
            titles: ["By hand", "Slow cold scan"],
            after: seen!.sequence,
          }),
        );
      expect(await naming(overLimited)).toEqual([]);
      expect(await linkedOver(limited, fencedId)).toEqual([]);
      expect(await naming(LOCAL)).toEqual(EVERY_OUTPUT);
      expect(await naming(overFull)).toEqual(EVERY_OUTPUT);
      expect(await linkedOver(full, fencedId)).toContainEqual({ number: byHand, title: "By hand" });

      await studio.run(invoke("threads.adopt", { threadId: fencedId }));
      expect(await naming(overLimited)).toEqual(EVERY_OUTPUT);
    } finally {
      await github.close();
    }
  },
);
