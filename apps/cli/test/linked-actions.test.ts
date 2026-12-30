import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { signInGh } from "./fake-gh.ts";
import { makeFakeGitHub } from "./fake-github.ts";
import { connect } from "./http-mcp.ts";
import { gitIn, invoke, repository, scripted, why } from "./scripted-kernel.ts";
import { computer, link, SLOW } from "./sync-kernels.ts";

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
