import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { connect } from "./http-mcp.ts";
import {
  connectWith,
  invoke,
  listenOn,
  newHome,
  startKernel,
  status,
  un,
} from "./machines-kernel.ts";

const REPO = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const FAKE_SSH = NodeURL.fileURLToPath(new URL("./fixtures/fake-ssh", import.meta.url));
const SCRIPTED = NodeURL.fileURLToPath(new URL("./fixtures/scripted", import.meta.url));
const SLOW = { timeout: 120_000 };

let hosts: string;
const REAL_NODE = NodePath.dirname(process.execPath);
process.env.PATH = [FAKE_SSH, REAL_NODE, process.env.PATH ?? ""].join(NodePath.delimiter);

const calls = () => {
  const log = NodePath.join(hosts, "calls.log");
  return NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8") : "";
};

const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: REPO,
  encoding: "utf8",
}).trim();

/** Where this checkout's pnpm keeps packages, so an install there needs the registry only for pnpm itself. */
const store = NodePath.dirname(
  /"storeDir": "([^"]+)"/.exec(
    NodeFS.readFileSync(NodePath.join(REPO, "node_modules/.modules.yaml"), "utf8"),
  )?.[1] ?? "",
);

/**
 * A machine reached as `name` that holds a Node, as after a first setup, so nothing is downloaded
 * from nodejs.org, and this checkout's release unless `release` is false. `node` stands in for
 * that Node.
 */
const host = (name: string, { release = true, node = process.execPath } = {}) => {
  const home = NodePath.join(hosts, name);
  const root = NodePath.join(home, ".local/share/unblock/provisioned");
  NodeFS.mkdirSync(NodePath.join(root, "releases"), { recursive: true });
  if (release) {
    NodeFS.symlinkSync(REPO.replace(/\/$/, ""), NodePath.join(root, "releases", head));
    NodeFS.writeFileSync(NodePath.join(root, "releases", `${head}.complete`), "");
  } else {
    NodeFS.mkdirSync(NodePath.join(root, "cache"), { recursive: true });
    NodeFS.symlinkSync(store, NodePath.join(root, "cache/pnpm"));
  }
  const bin = NodePath.join(root, "node/24.24.0/bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.symlinkSync(node, NodePath.join(bin, "node"));
  NodeFS.symlinkSync(
    NodePath.join(NodePath.dirname(process.execPath), "npx"),
    NodePath.join(bin, "npx"),
  );
  NodeFS.writeFileSync(NodePath.join(root, "node/24.24.0.complete"), "");
  return { home, root, kernelHome: NodePath.join(home, ".un") };
};

/** `un` there with `input` typed in, in the bare environment its SSH sessions have. */
const typeThere = (home: string, input: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(process.execPath, [MAIN, ...args], {
    input,
    env: { HOME: home, PATH: process.env.PATH ?? "", UNBLOCK_HOME: NodePath.join(home, ".un") },
    encoding: "utf8",
  });

const unThere = (home: string, ...args: ReadonlyArray<string>) => typeThere(home, "", ...args);

const started: Array<string> = [];

const why = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(effect), (error) => error.message);

interface Woken {
  readonly host: string;
  readonly step?: string;
  readonly problem?: object;
  readonly updatedAt: number;
}

/** The host vps, written since `since` with no step in progress and no problem: its kernel answers again. */
const awake = (since: number) => (record: Woken | undefined) =>
  record !== undefined &&
  record.host === "vps" &&
  record.step === undefined &&
  record.problem === undefined &&
  record.updatedAt >= since;

/** The first set-up machine `ssh.hosts` tells of that `wanted` accepts. */
const firstWhere = (wanted: (record: Woken) => boolean) =>
  Effect.gen(function* () {
    const client = yield* KernelClient.KernelClient;
    return yield* client["stream.subscribe"]({ id: "ssh.hosts", input: {} }).pipe(
      Stream.flatMap(({ item }) => {
        // `ssh.hosts` declares this item's Schema.
        const change = item as { documents?: ReadonlyArray<Woken>; document?: Woken };
        return Stream.fromIterable(
          change.documents ?? (change.document === undefined ? [] : [change.document]),
        );
      }),
      Stream.filter(wanted),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });

interface Provisioned {
  readonly link: string;
  readonly machine: string;
  readonly installed: boolean;
  readonly linked: boolean;
}

describe("setting up a machine over SSH", () => {
  beforeEach(() => {
    hosts = newHome("ssh-hosts", () => {
      for (const home of started.splice(0)) unThere(home, "stop");
      delete process.env.FAKE_SSH_HOMES;
    });
    process.env.FAKE_SSH_HOMES = hosts;
  });

  it(
    "installs, starts and links a machine, changes nothing on a second run, wakes its kernel when a call finds it stopped, removes what it installed, and takes its data back when set up again",
    SLOW,
    async () => {
      const vps = host("vps");
      started.push(vps.home);
      const here = await startKernel("here");

      const first = (await here.run(invoke("ssh.provision", { host: "vps" }))) as Provisioned;
      expect(first).toMatchObject({ link: "vps", linked: true, level: "full-access" });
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
      await here.run(firstWhere(awake(asked)));
      const woken = (await here.run(
        invoke("machines.call", { machine: "vps", command: "machines.status", input: {} }),
      )) as { output: { machine: string } };
      expect(woken.output.machine).toBe(first.machine);

      const refusing = NodePath.join(vps.home, ".refuse-key");
      NodeFS.writeFileSync(refusing, "");
      expect(await here.run(why(invoke("ssh.remove", { host: "vps" })))).toContain("refused");
      NodeFS.rmSync(refusing);
      const stopped = await here.run(firstWhere(() => true));
      expect(stopped.step).toBeUndefined();
      expect(stopped.problem).toMatchObject({
        step: "remove",
        message: expect.stringContaining("vps refused your SSH key"),
      });

      const removing = await here.run(
        Effect.gen(function* () {
          const followed = yield* Effect.forkChild(firstWhere(({ step }) => step === "remove"));
          yield* invoke("ssh.remove", { host: "vps" });
          return yield* Fiber.join(followed);
        }),
      );
      expect(removing.problem).toBeUndefined();
      const { links } = (await here.run(invoke("machines.links"))) as {
        links: ReadonlyArray<{ name: string }>;
      };
      expect(links.map((link) => link.name)).not.toContain("vps");
      expect(NodeFS.readdirSync(NodePath.join(vps.home, ".local/share"))).toEqual([]);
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

  it(
    "ends a link both ways even when the removal stops after unlinking and is run again",
    SLOW,
    async () => {
      const vps = host("vps");
      started.push(vps.home);
      const here = await startKernel("both-ways");
      const { machine } = (await here.run(
        invoke("ssh.provision", { host: "vps", level: "full-access" }),
      )) as Provisioned;
      await here.run(listenOn(0));
      const { listen } = await here.run(status);
      if (listen._tag !== "Listening") throw new Error("It isn't listening.");
      const code = async (kind: "client" | "link") =>
        (
          (await here.run(invoke("machines.pair", { kind, level: "full-access" }))) as {
            code: string;
          }
        ).code;
      const paired = async () => {
        const { devices } = (await here.run(invoke("machines.devices"))) as {
          devices: ReadonlyArray<{ id: string; kind?: string }>;
        };
        return devices.map(({ id, kind }) => ({ link: kind === "link", vps: id === machine }));
      };
      const phone = await connectWith(newHome("phone"), listen.url, await code("client"));
      expect(phone.code, phone.stderr).toBe(0);
      const back = typeThere(
        vps.home,
        `${await code("link")}\n`,
        "link",
        listen.url,
        "--as",
        "here",
      );
      expect(back.status, back.stderr).toBe(0);
      expect(await paired()).toContainEqual({ link: true, vps: true });

      const stuck = `${vps.root}.removing/stuck`;
      NodeFS.mkdirSync(stuck, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(stuck, "file"), "");
      NodeFS.chmodSync(stuck, 0o500);
      try {
        await here.run(why(invoke("ssh.remove", { host: "vps" })));
      } finally {
        NodeFS.chmodSync(stuck, 0o700);
      }
      expect(NodeFS.existsSync(vps.root)).toBe(true);
      expect(await here.run(invoke("machines.links"))).toEqual({ links: [] });

      await here.run(invoke("ssh.remove", { host: "vps" }));
      expect(NodeFS.existsSync(vps.root)).toBe(false);
      expect(await paired()).toEqual([{ link: false, vps: false }]);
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
    await here.run(invoke("ssh.provision", { host: "older", level: "read-only" }));
    const repaired = await here.run(invoke("ssh.provision", { host: "older" }));
    expect(repaired).toMatchObject({ level: "read-only", linked: false });
    expect(NodeFS.readlinkSync(NodePath.join(older.root, "current"))).toBe(`releases/${head}`);
    await here.run(invoke("ssh.remove", { host: "older", data: true }));
    expect(NodeFS.existsSync(older.kernelHome), "the upgraded host still owns a kernel home").toBe(
      false,
    );
  });

  it(
    "keeps one link when Boat resumes at another address and disconnects without stopping",
    SLOW,
    async () => {
      const sandbox = host("203.0.113.10");
      NodeFS.symlinkSync(sandbox.home, NodePath.join(hosts, "203.0.113.11"), "dir");
      started.push(sandbox.home);
      NodeFS.cpSync(
        SCRIPTED,
        NodePath.join(sandbox.kernelHome, "spaces", "default", "extensions", "scripted"),
        { recursive: true },
      );
      NodeFS.writeFileSync(NodePath.join(sandbox.kernelHome, ".provisioned"), "");
      const options = process.env.NODE_OPTIONS;
      const preload = new URL("./fixtures/fake-boat.ts", import.meta.url);
      process.env.NODE_OPTIONS = `${options ?? ""} --import=${preload.href}`.trim();
      const here = await startKernel("boat").finally(() => {
        if (options === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = options;
      });
      const keys = NodePath.join(sandbox.home, ".ssh", "authorized_keys");
      NodeFS.mkdirSync(NodePath.dirname(keys));
      const other = "ssh-ed25519 AAAA unblock\n";
      NodeFS.writeFileSync(keys, other);
      const provider = "boat";
      const resource = "bx_23456789";
      const list = invoke("ssh.resources", { provider });
      const control = (action: string) =>
        here.run(invoke("ssh.cloud", { provider, resource, action }));
      const remote = invoke("machines.call", {
        machine: "boat-bx-23456789",
        command: "machines.status",
        input: {},
      });
      const providers = await un(here.home, "run", "ssh.providers");
      expect(providers.stdout, providers.stderr).toContain("boat");
      const account = (action: string, flow?: string) =>
        here.run(invoke("ssh.account", { provider, action, ...(flow ? { flow } : {}) }));
      expect(await here.run(list)).toMatchObject({ account: { signedIn: false }, resources: [] });
      const { flow, url } = (await account("signIn")) as { flow: string; url: string };
      const params = new URL(url).searchParams;
      const redirect = new URL(params.get("redirect_uri") ?? "");
      expect(redirect.hostname).toBe("localhost");
      redirect.search = new URLSearchParams({
        state: params.get("state") ?? "",
        code: "test-code",
        iss: "https://boat.dev",
      }).toString();
      const waiting = account("wait", flow);
      expect((await fetch(redirect)).status).toBe(200);
      await waiting;
      const secret = NodePath.join(here.home, "spaces/default/secrets/boat/refresh");
      expect(NodeFS.statSync(secret).mode & 0o777).toBe(0o600);
      expect(NodeFS.readFileSync(secret, "utf8")).toContain("boatrt_test_refresh");
      expect(await here.run(list)).toMatchObject({
        resources: [{ id: resource, state: "running", connected: false }],
      });
      const { host: alias } = (await control("connect")) as { host: string };
      const first = (await here.run(remote)) as { output: { machine: string } };
      expect(first.output.machine).toBeTruthy();
      expect(await here.run(why(invoke("ssh.provision", { host: alias })))).toContain(
        "original setup",
      );
      expect(await here.run(why(invoke("ssh.remove", { host: alias })))).toContain("cloud");
      const call = (command: string, input: object) =>
        here.run(invoke("machines.call", { machine: "boat-bx-23456789", command, input }));
      const {
        output: { threadId },
      } = (await call("threads.create", {
        folder: null,
        modelSelection: { instanceId: "scripted", model: "scripted-model" },
        accessMode: "full-access",
      })) as { output: { threadId: string } };
      await call("threads.send", { threadId, text: "Check the release" });
      await control("stop");
      expect(unThere(sandbox.home, "stop").stdout).toContain("Stopped the kernel");
      expect(await here.run(list)).toMatchObject({
        resources: [{ state: "stopped", connected: false }],
      });
      await control("resume");
      expect(await here.run(list)).toMatchObject({
        resources: [{ state: "running", connected: false }],
      });
      await control("connect");
      expect(await here.run(remote)).toMatchObject({ output: { machine: first.output.machine } });
      expect(await call("threads.get", { threadId })).toMatchObject({
        output: {
          projection: {
            messages: expect.arrayContaining([
              expect.objectContaining({ role: "user", text: "Check the release" }),
            ]),
          },
        },
      });
      expect(await here.run(invoke("machines.links"))).toMatchObject({
        links: [{ machine: first.output.machine }],
      });
      expect(calls()).toContain("203.0.113.11 -p 22001 -W");
      expect(calls()).not.toMatch(/boat_test_access|boatrt_test_refresh/);
      await control("disconnect");
      expect(await here.run(list)).toMatchObject({
        resources: [{ state: "running", connected: false }],
      });
      await control("connect");
      expect(NodeFS.readFileSync(keys, "utf8")).not.toBe(other);
      NodeFS.writeFileSync(NodePath.join(hosts, "restarted"), "");
      expect
        .soft(await here.run(list))
        .toMatchObject({ resources: [{ state: "running", connected: false }] });
      await control("connect");
      await account("signOut");
      expect.soft(NodeFS.readFileSync(keys, "utf8")).toBe(other);
      expect(NodeFS.globSync("**/id_ed25519", { cwd: here.home })).toEqual([]);
      expect(NodeFS.existsSync(secret)).toBe(false);
      expect(await here.run(list)).toMatchObject({ account: { signedIn: false }, resources: [] });
      expect(await here.run(why(remote))).toBeTruthy();
    },
  );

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
      const cloud = { provider: "boat", resource: "bx_23456789", action: "resume" };
      expect((await agent.call("ssh_cloud", cloud)).isError).not.toBe(false);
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
      const byDeviceAccount = await un(
        device,
        "run",
        "ssh.account",
        "--machine",
        "refusing",
        "--input",
        JSON.stringify({ provider: "boat", action: "signIn" }),
      );
      expect(byDeviceAccount.stderr).toContain("Only a person at this machine");
      const byCloudDevice = await un(
        device,
        "run",
        "ssh.cloud",
        "--machine",
        "refusing",
        "--input",
        JSON.stringify(cloud),
      );
      expect(byCloudDevice.stderr).toContain("Only a person at this machine");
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
      expect(
        await other.run(
          why(
            invoke("machines.call", {
              machine: "refusing",
              command: "ssh.resources",
              input: { provider: "boat" },
            }),
          ),
        ),
      ).toContain("refusing refused ssh.resources");
      const byLink = await other.run(
        why(invoke("machines.call", { machine: "refusing", command: "ssh.provision", input })),
      );
      expect(byLink).toContain("refusing refused ssh.provision");

      expect(calls()).toBe(before);
    },
  );

  it("says why a host refused the key and keeps nothing it can't remove", SLOW, async () => {
    const locked = host("alex@locked");
    NodeFS.writeFileSync(NodePath.join(locked.home, ".refuse-key"), "");
    const here = await startKernel("locked-out");
    const refused = await here.run(
      why(invoke("ssh.provision", { host: "alex@locked:2222", level: "auto-accept-edits" })),
    );
    expect(calls()).toContain("alex@locked -p 2222 ");
    expect(refused).toContain(
      "alex@locked:2222 refused your SSH key. Make sure `ssh -p 2222 alex@locked` signs in without a password prompt, with a key in your agent or SSH config, then try again.",
    );
    await here.run(invoke("ssh.remove", { host: "alex@locked:2222" }));
    expect(await here.run(why(invoke("ssh.remove", { host: "alex@locked:2222" })))).toContain(
      "alex@locked:2222 wasn't set up from this machine.",
    );
  });

  it(
    "installs this checkout's release on a machine that has only Node, from its archive and the packages it lists",
    { timeout: 300_000 },
    async () => {
      const bare = host("bare", { release: false });
      started.push(bare.home);
      const here = await startKernel("installing");
      const done = (await here.run(
        invoke("ssh.provision", { host: "bare", level: "full-access" }),
      )) as Provisioned;
      expect(done).toMatchObject({ installed: true, linked: true });
      const release = NodePath.join(bare.root, "releases", head);
      expect(NodeFS.lstatSync(release).isSymbolicLink()).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(release, "node_modules/.modules.yaml"))).toBe(true);
      expect(NodeFS.readlinkSync(NodePath.join(bare.root, "current"))).toBe(`releases/${head}`);
      await here.run(invoke("ssh.remove", { host: "bare", data: true }));
      expect(NodeFS.readdirSync(bare.home, { recursive: true })).toEqual([
        ".local",
        ".local/share",
      ]);
    },
  );

  it(
    "removes nothing from a machine an alias now reaches in place of the one set up from here",
    SLOW,
    async () => {
      const first = host("first");
      const second = host("second");
      started.push(first.home, second.home);
      const here = await startKernel("aliases");
      await here.run(invoke("ssh.provision", { host: "first", level: "full-access" }));
      await here.run(invoke("ssh.provision", { host: "second", level: "full-access" }));
      expect(unThere(first.home, "stop").status).toBe(0);
      expect(unThere(second.home, "stop").status).toBe(0);
      const aside = NodePath.join(hosts, "aside");
      NodeFS.renameSync(first.home, aside);
      NodeFS.renameSync(second.home, first.home);
      NodeFS.renameSync(aside, second.home);
      const refused = await here.run(why(invoke("ssh.remove", { host: "first", data: true })));
      expect(refused).toContain("first now reaches another machine than the one set up from here");
      expect(NodeFS.existsSync(first.kernelHome)).toBe(true);
      expect(NodeFS.existsSync(first.root)).toBe(true);
      expect(unThere(first.home, "status").status).not.toBe(0);
    },
  );

  it("removes what a first setup installed before it reached the kernel there", SLOW, async () => {
    const half = host("half", { node: "/bin/false" });
    const here = await startKernel("half-done");
    const refused = await here.run(
      why(invoke("ssh.provision", { host: "half", level: "full-access" })),
    );
    expect(refused).toContain("half didn't start its kernel");
    expect(NodeFS.existsSync(half.root)).toBe(true);
    await here.run(invoke("ssh.remove", { host: "half" }));
    expect(NodeFS.readdirSync(NodePath.join(half.home, ".local/share"))).toEqual([]);
  });
});
