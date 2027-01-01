import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import type { Status } from "../../../extensions/sync/src/model.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { computer, isOn, link, set, SLOW, status, synced, until } from "./sync-kernels.ts";

interface Project {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly projectIcon?: unknown;
  readonly pinnedAt?: string | null;
  readonly defaultThreadEnvMode?: string | null;
  readonly scripts: ReadonlyArray<{ readonly command: string }>;
}

const REPOSITORY = "github.com/example/vorea";
const KEY = `projects/${REPOSITORY}`;
const SCRIPTS = `project-scripts/${REPOSITORY}`;
const ICON = { kind: "emoji", emoji: "🌿" };
const AGENT = { who: "agent", level: "full-access" } as const;

/** Git reaches github.com/example as the folder of a computer, never over the network. */
const served = (folder: string) => {
  const count = Number(process.env["GIT_CONFIG_COUNT"] ?? "0");
  return {
    PATH: `${NodePath.join(folder, "bin")}:${process.env["PATH"]}`,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: `url.${folder}/.insteadOf`,
    [`GIT_CONFIG_VALUE_${count}`]: "https://github.com/example/",
  };
};
const withServer = async <A>(use: (env: Record<string, string>) => Promise<A>) => {
  const tmp = NodePath.join(import.meta.dirname, "../../../.scratch/tmp");
  NodeFS.mkdirSync(tmp, { recursive: true });
  const folder = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(tmp, "served-")));
  const source = repository(NodePath.join(folder, "source"));
  gitIn(folder, "clone", "-q", "--bare", source, "vorea.git");
  gitIn(folder, "clone", "-q", "--bare", source, "caf%c3%a9.git");
  NodeFS.mkdirSync(NodePath.join(folder, "bin"));
  const ssh = "#!/bin/sh\necho hostname github.com\n";
  NodeFS.writeFileSync(NodePath.join(folder, "bin", "ssh"), ssh, { mode: 0o700 });
  try {
    return await use(served(folder));
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
};

const checkout = (
  kernel: ScriptedKernel,
  name: string,
  remote = "https://github.com/example/vorea.git",
) => {
  const folder = repository(NodePath.join(kernel.home, "work", name));
  gitIn(folder, "remote", "add", "origin", remote);
  return folder;
};
const add = async (kernel: ScriptedKernel, folder: string, input: object = {}) =>
  (await kernel.run(invoke<{ project: Project }>("projects.add", { folder, ...input }))).project;
const change = (kernel: ScriptedKernel, { id }: Project, changes: object) =>
  kernel.run(invoke("projects.update", { projectId: id, ...changes }));
const projects = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ projects: ReadonlyArray<Project> }>("projects.list", {}))).projects;
const titles = async (kernel: ScriptedKernel) => (await projects(kernel)).map(({ title }) => title);

const script = (command: string) => ({
  id: "setup",
  name: "Setup",
  command,
  icon: "configure",
  runOnWorktreeCreate: true,
});
const commands = async (kernel: ScriptedKernel) =>
  (await projects(kernel)).flatMap(({ scripts }) => scripts.map(({ command }) => command));

const offered = (now: Status) => now.offers.some(({ key }) => key === KEY);
const has = (title: string) => (now: Status) =>
  now.changes.some(({ key, after }) => key === KEY && Object(after).title === title);
const asks = (now: Status) => now.held.some(({ approval }) => approval !== undefined);
const approvalsIn = (now: Status) =>
  now.held.flatMap(({ key, approval }) => (approval ? [{ key, hash: approval.hash }] : []));

let markers = 0;
/** Resolves once `to` has all that `from` shared before. */
const caughtUp = async (from: ScriptedKernel, to: ScriptedKernel) => {
  const value = 10 + ++markers;
  await set(from, "threads.autoSettleAfterDays", value);
  await until(to, (now) =>
    now.changes.some(({ key, after }) => key.endsWith("autoSettleAfterDays") && after === value),
  );
};

describe("syncing projects between two computers", () => {
  it("offers a project, and takes its title and icon once it is cloned here", SLOW, () =>
    withServer(async (env) => {
      const { pc, mac } = await synced(env);
      const here = await add(pc, checkout(pc, "vorea"));
      await add(pc, repository(NodePath.join(pc.home, "work", "notes")));
      await add(
        pc,
        checkout(pc, "helper", "ext::ssh -i /home/alex/.ssh/id git.internal /srv/repo"),
      );
      await add(pc, checkout(pc, "cafe", "https://github.com/example/Caf%C3%A9.git"));
      await change(pc, here, {
        title: "Vorea app",
        projectIcon: ICON,
        pinned: true,
        defaultThreadEnvMode: "worktree",
      });
      const { offers } = await until(
        mac,
        (now) => now.offers.length > 1 && now.offers.some(({ value }) => Object(value).icon),
      );
      const [cafe, vorea] = offers.toSorted((a, b) => (a.key < b.key ? -1 : 1));
      const cafeAt = NodePath.join(mac.home, "clones", "cafe");
      const { clone } = await mac.run(
        invoke<{ clone: object }>("threads.clone", { url: cafe!.address, folder: cafeAt }),
      );
      await until(mac, (now) => now.offers.length === 1);
      const before = await titles(mac);
      const folder = NodePath.join(mac.home, "clones", "from-the-address");
      await mac.run(invoke("threads.clone", { url: vorea!.address, folder }));
      await until(mac, (now) => !offered(now));
      await caughtUp(pc, mac);
      const cloned = (await projects(mac)).find(({ workspaceRoot }) => workspaceRoot === folder);
      const last = await status(mac);

      expect(cafe).toMatchObject({
        title: "example/café",
        address: "https://github.com/example/caf%c3%a9",
      });
      expect(clone).toMatchObject({ state: "done" });
      expect(offers).toHaveLength(2);
      expect([vorea]).toEqual([
        {
          key: KEY,
          title: "example/vorea",
          from: "pc",
          at: expect.any(Number),
          address: `https://${REPOSITORY}`,
          value: { title: "Vorea app", icon: ICON, mode: "worktree", pinned: true },
        },
      ]);
      expect(before).toEqual(["cafe"]);
      expect(cloned).toMatchObject({
        title: "Vorea app",
        workspaceRoot: folder,
        projectIcon: ICON,
        defaultThreadEnvMode: "worktree",
        pinnedAt: expect.any(String),
      });
      expect(last).toMatchObject({ choices: [], held: [] });

      await change(mac, cloned!, { title: "Vorea" });
      const seen = await until(pc, has("Vorea"));
      expect(await titles(pc)).toContain("Vorea");
      await pc.run(invoke("sync.undo", { change: seen.changes[0]!.id }));
      await until(mac, (now) => now.changes[0]?.from === "pc" && has("Vorea app")(now));
      expect(await titles(mac)).toEqual(["Vorea app", "cafe"]);
    }),
  );

  it("removes a project here alone, and forgets it everywhere without a folder", SLOW, () =>
    withServer(async (env) => {
      const { pc, mac } = await synced(env);
      const here = await add(pc, checkout(pc, "vorea"));
      await until(mac, offered);
      NodeFS.renameSync(here.workspaceRoot, `${here.workspaceRoot}-unplugged`);
      await pc.restart();
      await until(pc, isOn);
      await caughtUp(pc, mac);
      const whileUnplugged = (await status(pc)).offers;
      NodeFS.renameSync(`${here.workspaceRoot}-unplugged`, here.workspaceRoot);
      await pc.restart();
      await until(pc, isOn);
      const there = await add(mac, checkout(mac, "elsewhere"), { repository: REPOSITORY });
      await until(mac, (now) => !offered(now));
      const refused = await mac.run(why(invoke("sync.forget", { key: KEY })));
      await mac.run(invoke("projects.remove", { projectId: there.id }));
      await add(mac, checkout(mac, "fsearch", "git@github-work:example/fsearch.git"));
      const [again] = (await until(mac, offered)).offers;
      await caughtUp(mac, pc);
      const kept = [await titles(pc), NodeFS.existsSync(there.workspaceRoot)];
      const byAgent = await mac.run(why(invokeAs(AGENT, "sync.forget", { key: KEY })));
      const forgotten = await mac.run(invoke<Status>("sync.forget", { key: KEY }));
      await caughtUp(mac, pc);
      await change(pc, here, { title: "Only on the pc" });
      await caughtUp(pc, mac);

      expect(whileUnplugged).toEqual([]);
      expect(refused).toContain("It isn't offered here anymore.");
      expect(again).toMatchObject({
        from: "pc",
        address: "git@github-work:example/vorea",
        value: { title: "vorea" },
      });
      expect(kept).toEqual([["vorea"], true]);
      expect(byAgent).toContain("not available to agents");
      expect(forgotten.offers).toEqual([]);
      expect((await status(mac)).offers).toEqual([]);
      expect(await titles(pc)).toEqual(["Only on the pc"]);

      const undo = (await status(mac)).changes.find(({ key }) => key === KEY)!;
      await mac.run(invoke("sync.undo", { change: undo.id }));
      const both = await until(mac, (now) => now.offers[0]?.from === "pc");
      expect(both.offers[0]?.value).toEqual({ title: "Only on the pc" });
      expect((await status(pc)).choices[0]?.choices.map(({ value }) => value)).toEqual([
        { title: "Only on the pc" },
        { title: "vorea" },
      ]);
    }),
  );

  it("keeps a second checkout to itself until someone chooses its folder", SLOW, () =>
    withServer(async (env) => {
      const [pc, mac] = await Promise.all([computer("pc", env), computer("mac", env)]);
      await add(pc, checkout(pc, "vorea"), { title: "Shared" });
      const first = await add(mac, checkout(mac, "one"));
      const second = await add(mac, checkout(mac, "two"), { title: "Experiments" });
      await link(pc, mac, "mac", "full-access");
      await pc.run(invoke("sync.enable", { machine: "mac", prefer: "here" }));
      await until(mac, (now) => isOn(now) && has("Shared")(now));
      await caughtUp(pc, mac);
      const beside = await titles(mac);

      const unplugged = `${first.workspaceRoot}-unplugged`;
      NodeFS.renameSync(first.workspaceRoot, unplugged);
      await mac.restart();
      await until(pc, isOn);
      await caughtUp(mac, pc);
      const unclear = [(await status(mac)).offers, await titles(mac), await titles(pc)];
      NodeFS.renameSync(unplugged, first.workspaceRoot);
      await mac.restart();
      await until(pc, isOn);
      await mac.run(invoke("projects.remove", { projectId: first.id }));
      await until(mac, offered);
      await caughtUp(mac, pc);
      const after = [await titles(mac), await titles(pc)];

      const other = repository(NodePath.join(mac.home, "work", "other"));
      const wrong = await mac.run(
        why(invoke("projects.add", { folder: other, repository: REPOSITORY })),
      );
      await add(mac, second.workspaceRoot, { repository: REPOSITORY });
      await until(mac, (now) => !offered(now));
      await caughtUp(pc, mac);

      expect(beside).toEqual(["Shared", "Experiments"]);
      expect(unclear).toEqual([[], ["Shared", "Experiments"], ["Shared"]]);
      expect(after).toEqual([["Experiments"], ["Shared"]]);
      expect(wrong).toContain(`isn't the top folder of a checkout of ${REPOSITORY}`);
      expect(await titles(mac)).toEqual(["Shared"]);
      expect(await titles(pc)).toEqual(["Shared"]);
    }),
  );

  it("runs no script from another computer before a person allows those commands", SLOW, () =>
    withServer(async (env) => {
      const { pc, mac } = await synced(env);
      // The person at the pc gives it scripts before it has a repository to share them by.
      const folder = repository(NodePath.join(pc.home, "work", "vorea"));
      const here = await add(pc, folder);
      await change(pc, here, { scripts: [script("vp i")] });
      gitIn(folder, "remote", "add", "origin", "https://github.com/example/vorea.git");
      await pc.restart();
      await until(pc, isOn);
      await caughtUp(pc, mac);
      await until(mac, offered);
      const early = await status(mac);
      await add(mac, checkout(mac, "vorea"));
      const waiting = await until(mac, asks);
      const [approval] = approvalsIn(waiting);
      const refusals = await mac.run(
        Effect.all([
          why(invokeAs(AGENT, "sync.approve", { approvals: [approval] })),
          why(
            invokeAs({ ...AGENT, who: "person", thread: "t" }, "sync.approve", { approvals: [] }),
          ),
        ]),
      );
      const before = await commands(mac);
      await mac.run(invoke("sync.approve", { approvals: [approval] }));

      expect([early.held, early.offers.map(({ key }) => key)]).toEqual([[], [KEY]]);
      expect(waiting.held).toMatchObject([
        {
          key: SCRIPTS,
          title: "Scripts for vorea",
          approval: { from: "pc", runs: ["1. Setup: vp i (by itself in each new worktree)"] },
        },
      ]);
      expect(refusals[0]).toContain("not available to agents");
      expect(refusals[1]).toContain("Only a person at this computer");
      expect(before).toEqual([]);
      expect(await commands(mac)).toEqual(["vp i"]);

      await change(pc, here, { scripts: [script("vp i && vp build")] });
      const changed = await until(mac, asks);
      const stale = await mac.run(why(invoke("sync.approve", { approvals: [approval] })));
      expect(stale).toContain("Scripts for vorea changed since.");
      expect(await commands(mac)).toEqual(["vp i"]);
      const { changes } = await mac.run(
        invoke<Status>("sync.approve", { approvals: approvalsIn(changed) }),
      );
      expect(await commands(mac)).toEqual(["vp i && vp build"]);
      await mac.run(invoke("sync.undo", { change: changes[0]!.id }));
      expect(await commands(mac)).toEqual(["vp i"]);
      expect((await status(mac)).held).toEqual([]);
      await until(pc, (now) => now.changes[0]?.from === "mac");
      expect(await commands(pc)).toEqual(["vp i"]);

      const both = [
        script("vp i"),
        { ...script("vp test"), id: "test", name: "Test", runOnWorktreeCreate: false },
      ];
      await change(pc, here, { scripts: both });
      await mac.run(invoke("sync.approve", { approvals: approvalsIn(await until(mac, asks)) }));
      await change(pc, here, { scripts: both.toReversed() });
      const reordered = await until(mac, asks);
      expect(await commands(mac)).toEqual(["vp i", "vp test"]);
      expect(reordered.held[0]?.approval?.runs).toEqual([
        "1. Test: vp test",
        "2. Setup: vp i (by itself in each new worktree)",
      ]);

      await change(pc, here, { scripts: [script("API_KEY=planted-in-a-script vp i")] });
      const kept = await until(pc, (now) => now.held.some(({ key }) => key === SCRIPTS));
      await caughtUp(pc, mac);
      expect(kept.held[0]?.reason).toContain("A script seems to have a secret in it");
      expect(JSON.stringify(await status(mac))).not.toContain("planted-in-a-script");

      await change(pc, here, { scripts: [] });
      await until(mac, (now) => now.changes[0]?.key === SCRIPTS && !("after" in now.changes[0]));
      expect(await commands(mac)).toEqual([]);
    }),
  );
});
