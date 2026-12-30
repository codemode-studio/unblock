import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it } from "vite-plus/test";

import { signInGh } from "./fake-gh.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import { connect } from "./http-mcp.ts";
import {
  gitIn,
  invoke,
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

      const linkByHand = async (threadId: string, hosted: typeof moved.hosted) => {
        const number = pullOf(hosted, "by-hand", "By hand");
        await studio.run(
          invoke("threads.linkPullRequest", { threadId, pullRequest: String(number) }),
        );
        return number;
      };
      const byHand = await linkByHand(fencedId, moved.hosted);
      await linkByHand(trustedId, trusted.hosted);
      await studio.run(pullRequestsWhen(trustedId, titled(2)));
      expect(await linkedOver(limited, fencedId)).toEqual([{ number: byHand, title: null }]);

      await studio.run(invoke("threads.adopt", { threadId: fencedId }));
      expect(await studio.run(pullRequestsWhen(fencedId, titled(2)))).toEqual([
        { number: byHand, title: "By hand" },
        { number: sync, title: "Sync" },
      ]);
    } finally {
      await github.close();
    }
  },
);
