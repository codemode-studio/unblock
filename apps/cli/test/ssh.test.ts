import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import { invoke, newHome, startKernel, status, un } from "./machines-kernel.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const FAKE_SSH = NodeURL.fileURLToPath(new URL("./fixtures/fake-ssh", import.meta.url));
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };

const hosts = newHome("ssh-hosts");
process.env.PATH = `${FAKE_SSH}${NodePath.delimiter}${process.env.PATH ?? ""}`;
process.env.FAKE_SSH_HOMES = hosts;

const calls = () => {
  const log = NodePath.join(hosts, "calls.log");
  return NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
};

const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO,
  encoding: "utf8",
}).trim();

/**
 * A machine reached as `name` that already holds this checkout's release and a
 * Node, as after a first setup, so nothing is downloaded.
 */
const host = (name: string) => {
  const home = NodePath.join(hosts, name);
  const root = NodePath.join(home, ".local/share/unblock/provisioned");
  NodeFS.mkdirSync(NodePath.join(root, "releases"), { recursive: true });
  NodeFS.symlinkSync(REPO.replace(/\/$/, ""), NodePath.join(root, "releases", head));
  NodeFS.writeFileSync(NodePath.join(root, "releases", `${head}.complete`), "");
  NodeFS.mkdirSync(NodePath.join(root, "node/24.24.0/bin"), { recursive: true });
  NodeFS.symlinkSync(process.execPath, NodePath.join(root, "node/24.24.0/bin/node"));
  NodeFS.writeFileSync(NodePath.join(root, "node/24.24.0.complete"), "");
  return { home, root, kernelHome: NodePath.join(home, ".un") };
};

/** `un` there, in the bare environment its SSH sessions have. */
const unThere = (home: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(process.execPath, [MAIN, ...args], {
    env: { HOME: home, PATH: process.env.PATH ?? "", UNBLOCK_HOME: NodePath.join(home, ".un") },
    encoding: "utf8",
  });

const started: Array<string> = [];
afterAll(() => {
  for (const home of started) unThere(home, "stop");
});

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

interface Woken {
  readonly host: string;
  readonly step?: string;
  readonly updatedAt: number;
}

/** The host vps, with no step in progress, written since `since`: its kernel answers again. */
const awake = (since: number) => (record: Woken | undefined) =>
  record !== undefined &&
  record.host === "vps" &&
  record.step === undefined &&
  record.updatedAt >= since;

interface Provisioned {
  readonly link: string;
  readonly machine: string;
  readonly installed: boolean;
  readonly linked: boolean;
}

describe("setting up a machine over SSH", () => {
  it(
    "installs, starts and links a machine, changes nothing on a second run, wakes its kernel when a call finds it stopped, removes what it installed, and takes its data back when set up again",
    SLOW,
    async () => {
      const vps = host("vps");
      started.push(vps.home);
      const here = await startKernel("here");

      const first = (await here.run(
        invoke("ssh.provision", { host: "vps", level: "full-access" }),
      )) as Provisioned;
      expect(first).toMatchObject({ link: "vps", linked: true });
      const seen = await here.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          return yield* client["stream.subscribe"]({ id: "ssh.hosts", input: {} }).pipe(
            Stream.runHead,
          );
        }),
      );
      const { item: snapshot } = Option.getOrThrow(seen) as {
        item: {
          documents: ReadonlyArray<{ host: string; change: string; run: ReadonlyArray<object> }>;
        };
      };
      const record = snapshot.documents.find((each) => each.host === "vps");
      expect(record?.change).toBe("fresh");
      expect(record?.run.map((step) => Object.keys(step).toSorted())).toEqual([
        ["endedAt", "fact", "startedAt", "step"],
        ["endedAt", "fact", "startedAt", "step"],
        ["endedAt", "fact", "startedAt", "step"],
        ["endedAt", "startedAt", "step"],
      ]);

      const there = (await here.run(
        invoke("machines.call", { machine: "vps", command: "machines.status", input: {} }),
      )) as { output: { machine: string } };
      expect(there.output.machine).toBe(first.machine);
      expect(calls(), "a link code went on an SSH command line").not.toMatch(/u[li]1-/);

      const again = (await here.run(
        invoke("ssh.provision", { host: "vps", level: "full-access" }),
      )) as Provisioned;
      expect(again).toMatchObject({ machine: first.machine, installed: false, linked: false });

      expect(unThere(vps.home, "stop").stdout).toContain("Stopped the kernel");
      const asked = Date.now();
      await here.run(
        Effect.ignore(
          invoke("machines.call", { machine: "vps", command: "machines.status", input: {} }),
        ),
      );
      await here.run(
        Effect.gen(function* () {
          const client = yield* KernelClient.KernelClient;
          yield* client["stream.subscribe"]({ id: "ssh.hosts", input: {} }).pipe(
            Stream.filter(({ item }) =>
              (
                item as {
                  _tag: string;
                  documents?: ReadonlyArray<Woken>;
                  document?: Woken;
                }
              )._tag === "Snapshot"
                ? ((item as { documents: ReadonlyArray<Woken> }).documents.some(awake(asked)) ??
                  false)
                : awake(asked)((item as { document?: Woken }).document),
            ),
            Stream.runHead,
          );
        }),
      );
      const woken = (await here.run(
        invoke("machines.call", { machine: "vps", command: "machines.status", input: {} }),
      )) as { output: { machine: string } };
      expect(woken.output.machine).toBe(first.machine);

      await here.run(invoke("ssh.remove", { host: "vps" }));
      const { links } = (await here.run(invoke("machines.links"))) as {
        links: ReadonlyArray<{ name: string }>;
      };
      expect(links.map((link) => link.name)).not.toContain("vps");
      expect(NodeFS.existsSync(vps.root)).toBe(false);
      expect(NodeFS.existsSync(vps.kernelHome)).toBe(true);
      expect(unThere(vps.home, "status").status).not.toBe(0);

      host("vps");
      const back = (await here.run(
        invoke("ssh.provision", { host: "vps", level: "full-access" }),
      )) as Provisioned;
      expect(back).toMatchObject({ machine: first.machine, linked: true });
      await here.run(invoke("ssh.remove", { host: "vps", data: true }));
      expect(NodeFS.existsSync(vps.kernelHome)).toBe(false);
    },
  );

  it("switches a machine set up with an older release to this one", SLOW, async () => {
    const older = host("older");
    started.push(older.home);
    NodeFS.mkdirSync(NodePath.join(older.root, "releases", "0ld"));
    NodeFS.writeFileSync(NodePath.join(older.root, "releases", "0ld.complete"), "");
    NodeFS.symlinkSync("releases/0ld", NodePath.join(older.root, "current"));
    NodeFS.writeFileSync(NodePath.join(older.root, "install.json"), "{}");
    const here = await startKernel("updating");
    await here.run(invoke("ssh.provision", { host: "older", level: "full-access" }));
    expect(NodeFS.readlinkSync(NodePath.join(older.root, "current"))).toBe(`releases/${head}`);
  });

  it(
    "refuses an agent, a paired device and a linked machine before it runs ssh",
    SLOW,
    async () => {
      host("refused");
      const home = newHome("ssh-refusing");
      const target = NodePath.join(home, "spaces", "default", "extensions", "scripted");
      NodeFS.cpSync(SCRIPTED, target, { recursive: true });
      const here = await startKernel("refusing", home);
      const before = calls();
      const input = { host: "refused", level: "full-access" };

      const agent = await here.run(
        Effect.gen(function* () {
          const { threadId } = (yield* invoke("threads.create", {
            folder: null,
            modelSelection: { instanceId: "scripted", model: "scripted-model" },
            accessMode: "full-access",
          })) as { threadId: string };
          yield* invoke("threads.send", { threadId, text: "Set up refused" });
          const turn = (yield* invoke("scripted.next-turn", { threadId })) as {
            mcp?: { url: string; authorization: string };
          };
          return yield* Effect.promise(() =>
            connect(turn.mcp?.url ?? "", turn.mcp?.authorization ?? ""),
          );
        }),
      );
      expect(await agent.found("ssh provision set up a machine")).not.toContain("ssh_provision");
      const byAgent = await agent.call("ssh_provision", input);
      expect(byAgent.isError !== false && !byAgent.text.includes("linked")).toBe(true);

      await here.run(
        invoke("settings.set", {
          id: "machines.listen",
          value: { enabled: true, host: "127.0.0.1", port: 0 },
        }),
      );
      const { listen } = await here.run(status);
      const url = listen._tag === "Listening" ? listen.url : "";
      const pairing = (await here.run(invoke("machines.pair", { level: "full-access" }))) as {
        code: string;
      };
      const device = newHome("ssh-device");
      const connected = NodeChildProcess.spawnSync(
        process.execPath,
        [MAIN, "connect", url, "--as", "refusing"],
        {
          env: { ...process.env, UNBLOCK_HOME: device, UNBLOCK_MACHINE: "" },
          input: `${pairing.code}\n`,
          encoding: "utf8",
        },
      );
      expect(connected.status, connected.stderr).toBe(0);
      const byDevice = await un(
        device,
        "run",
        "ssh.provision",
        "--machine",
        "refusing",
        "--input",
        JSON.stringify(input),
      );
      expect(byDevice.stderr).toContain("Only a person at this machine can set up another machine");

      const other = await startKernel("other");
      const linkCode = (await here.run(
        invoke("machines.pair", { level: "full-access", kind: "link" }),
      )) as { link: string };
      await other.run(invoke("machines.link", { link: linkCode.link, name: "refusing" }));
      const byLink = await other.run(
        why(invoke("machines.call", { machine: "refusing", command: "ssh.provision", input })),
      );
      expect(byLink).toContain("refusing refused ssh.provision");

      expect(calls()).toBe(before);
    },
  );

  it("says why a host refused the key and keeps nothing it can't remove", SLOW, async () => {
    const locked = host("locked");
    NodeFS.writeFileSync(NodePath.join(locked.home, ".refuse-key"), "");
    const here = await startKernel("locked-out");
    const refused = await here.run(
      why(invoke("ssh.provision", { host: "locked", level: "auto-accept-edits" })),
    );
    expect(refused).toContain(
      "locked refused your SSH key. Make sure `ssh locked` signs in without a password prompt, with a key in your agent or SSH config, then try again.",
    );
    await here.run(invoke("ssh.remove", { host: "locked" }));
    expect(await here.run(why(invoke("ssh.remove", { host: "locked" })))).toContain(
      "locked wasn't set up from this machine.",
    );
  });
});
