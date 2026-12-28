import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ExtensionStatus } from "@unblock/contracts/extension";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import type { Status } from "../../../extensions/sync/src/model.ts";
import { active, gone, waitForExtension } from "./extension-cli.ts";
import { fakeGitServer, publish } from "./fake-git-server.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { withShortFolder } from "./short-folder.ts";
import { computer, follow, link, set, SLOW, status, synced, until } from "./sync-kernels.ts";

type Files = Readonly<Record<string, string>>;

const manifest = (name: string, version = "0.1.0") => JSON.stringify({ name, version });
/** An extension that answers `answer`, with code to run as it loads and as it starts. */
const cost = (answer: string, { loading = "", starting = "" } = {}, id = "cost") => ({
  "extension.json": manifest(id === "cost" ? "Cost on rows" : id),
  "src/index.ts": `import * as FS from "node:fs";
import { Command, Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const home = process.env["UNBLOCK_HOME"];
${loading}
const Ping = Command.make("${id}.ping", {
  title: "Ping",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.String,
});

export default Extension.make({
  activate: Effect.gen(function* () {
    ${starting}
    yield* Command.handle(Ping, () => Effect.succeed(${JSON.stringify(answer)}));
  }),
});
void [FS, home];
`,
});

const folderOf = (kernel: ScriptedKernel, id: string) =>
  NodePath.join(kernel.home, "spaces", "default", "extensions", id);
const write = (folder: string, files: Files) => {
  for (const [name, text] of Object.entries(files)) {
    const file = NodePath.join(folder, name);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
};

/** Writes and records an extension as its author would, without waiting for a typecheck. */
const author = async (kernel: ScriptedKernel, id: string, files: Files, on = true) => {
  const folder = NodePath.join(kernel.home, "drafts", id);
  write(folder, files);
  await kernel.run(invoke("extensions.import", { source: folder, kind: "folder" }));
  if (on) await kernel.run(invoke("extensions.setEnabled", { id, enabled: true }));
};
const change = async (kernel: ScriptedKernel, id: string, files: Files) => {
  write(folderOf(kernel, id), files);
  await kernel.run(invoke("extensions.commit", { id }));
};

const kept = (kernel: ScriptedKernel) =>
  NodePath.join(kernel.home, "spaces", "default", "data", "extensions", "versions");
const ping = (kernel: ScriptedKernel, id = "cost") => kernel.run(invoke<string>(`${id}.ping`, {}));
const enabled = async (kernel: ScriptedKernel, id: string) =>
  (await kernel.run(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}))).find(
    (each) => each.id === id,
  )?.enabled;

const keyOf = (id: string) => `extensions/${id}`;
const waits = (now: Status, id: string) => now.held.find(({ key }) => key === keyOf(id));
const asks = (id: string) => (now: Status) => waits(now, id)?.approval !== undefined;
const approvalsIn = (now: Status) =>
  now.held.flatMap(({ key, approval }) => (approval ? [{ key, hash: approval.hash }] : []));
const approve = (kernel: ScriptedKernel, now: Status) =>
  kernel.run(invoke<Status>("sync.approve", { approvals: approvalsIn(now) }));
const here =
  (id: string, holds: (value: { readonly on?: boolean } | undefined) => boolean) =>
  (now: Status) => {
    const last = now.changes.find(({ key }) => key === keyOf(id));
    return last !== undefined && holds(last.after as { readonly on?: boolean } | undefined);
  };

const projectOn = async (kernel: ScriptedKernel, name: string) => {
  const folder = repository(NodePath.join(kernel.home, name));
  gitIn(folder, "remote", "add", "origin", "https://github.com/example/monodrive.git");
  await kernel.run(invoke("projects.add", { folder }));
  return folder;
};
const settings = (project: unknown) => `${JSON.stringify({ project, title: "Ship" }, null, 2)}\n`;

const CRASHES = `yield* Command.handle(
      Command.make("greet.crash", { title: "Crash", access: "read", expose: ["cli"], input: Schema.Struct({}), output: Schema.String }),
      () => Effect.sync(() => process.exit(1)),
    );`;

const AGENT = { who: "agent", level: "full-access" } as const;

describe("syncing extensions between two computers", () => {
  it("runs what arrives only once a person approves those exact files", SLOW, async () => {
    const { pc, mac } = await synced();
    const ran = NodePath.join(mac.home, "ran");
    const leaving = {
      loading: `if (home === ${JSON.stringify(mac.home)}) FS.writeFileSync(${JSON.stringify(ran)}, "");`,
    };
    await author(pc, "cost", cost("one", leaving));
    const first = await until(mac, asks("cost"));
    const [waiting] = approvalsIn(first);
    const code = await mac.run(invoke<{ diff: string }>("sync.code", waiting!));
    const refusals = await mac.run(
      Effect.all([
        why(invokeAs(AGENT, "sync.approve", { approvals: [waiting] })),
        why(invokeAs({ ...AGENT, who: "person", thread: "t" }, "sync.approve", { approvals: [] })),
        why(invoke("sync.approve", { approvals: [{ ...waiting, hash: "0".repeat(64) }] })),
      ]),
    );
    const overLink = await pc.run(
      why(
        invoke("machines.call", {
          machine: "mac",
          command: "sync.approve",
          input: { approvals: [waiting] },
        }),
      ),
    );
    const before = [folderOf(mac, "cost"), ran].map((file) => NodeFS.existsSync(file));
    await approve(mac, first);

    expect(waits(first, "cost")).toMatchObject({
      title: "Cost on rows",
      approval: { from: "pc" },
    });
    expect(code.diff).toContain("+export default Extension.make({");
    expect(refusals[0]).toContain("not available to agents");
    expect(refusals[1]).toContain("Only a person at this computer");
    expect(refusals[2]).toContain("Cost on rows changed since.");
    expect(overLink).toContain("mac refused sync.approve");
    expect(before).toEqual([false, false]);
    expect(NodeFS.existsSync(ran)).toBe(true);
    expect(await ping(mac)).toBe("one");

    await change(pc, "cost", cost("two"));
    await author(pc, "tidy", cost("tidy", {}, "tidy"));
    const second = await until(mac, (now) => asks("cost")(now) && asks("tidy")(now));
    expect(await ping(mac)).toBe("one");
    await approve(mac, second);
    expect([await ping(mac), await ping(mac, "tidy")]).toEqual(["two", "tidy"]);

    await pc.run(invoke("extensions.setEnabled", { id: "tidy", enabled: false }));
    await until(
      mac,
      here("tidy", (value) => value?.on === false),
    );
    expect(await enabled(mac, "tidy")).toBe(false);

    await mac.run(invoke("extensions.remove", { id: "cost" }));
    const removed = await until(
      pc,
      here("cost", (value) => value === undefined),
    );
    await pc.run(gone("cost"));
    expect(NodeFS.existsSync(folderOf(pc, "cost"))).toBe(false);
    await pc.run(invoke("sync.undo", { change: removed.changes[0]!.id }));
    await mac.run(active("cost"));
    expect([await ping(pc), await ping(mac)]).toEqual(["two", "two"]);
    expect((await status(mac)).held).toEqual([]);

    const dropped = await pc.run(invoke<{ id: string }>("extensions.remove", { id: "cost" }));
    await mac.run(gone("cost"));
    await pc.run(invoke("extensions.undo", { change: dropped.id }));
    await mac.run(active("cost"));
  });

  it(
    "offers both versions when both changed it apart, and undoes without asking again",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      await author(pc, "cost", cost("first"));
      await approve(mac, await until(mac, asks("cost")));
      const listen = (
        await mac.run(invoke<{ value: object }>("settings.get", { id: "machines.listen" }))
      ).value;
      await set(mac, "machines.listen", { ...listen, enabled: false });
      await until(pc, (now) => now.machines[0]?.state === "away");
      await change(pc, "cost", cost("from pc"));
      await change(mac, "cost", cost("from mac"));
      await set(mac, "machines.listen", listen);
      const [onPc] = await Promise.all([
        until(pc, (now) => now.choices.length === 1 && asks("cost")(now)),
        until(mac, (now) => now.choices.length === 1),
      ]);
      const apart = [await ping(pc), await ping(mac)];
      const [inForce, other] = onPc.choices[0]!.choices;
      const versus = invoke<{ diff: string }>("sync.code", {
        key: keyOf("cost"),
        choice: other!.id,
      });
      await expect.poll(() => mac.run(Effect.isSuccess(versus)), { timeout: 20_000 }).toBe(true);
      const compared = await mac.run(versus);
      NodeFS.rmSync(kept(mac), { recursive: true });
      const lost = await mac.run(why(versus));
      await pc.run(
        invoke("sync.choose", { key: keyOf("cost"), choice: other!.id, over: [inForce!.id] }),
      );
      const chosen = await until(mac, (now) => now.choices.length === 0 && asks("cost")(now));
      const settled = await approve(mac, chosen);
      const both = [await ping(pc), await ping(mac)];
      const last = settled.changes.find(({ key, undoable }) => key === keyOf("cost") && undoable)!;
      const undone = await mac.run(invoke<Status>("sync.undo", { change: last.id }));

      expect(apart).toEqual(["from pc", "from mac"]);
      expect([inForce!.from, other!.from]).toEqual(["mac", "pc"]);
      expect(both).toEqual(["from pc", "from pc"]);
      expect(compared.diff).toMatch(/^-.*"from mac".*\n\+.*"from pc"/m);
      expect(lost).toContain("Its files aren't here yet.");
      expect(undone.held).toEqual([]);
      expect(await ping(mac)).toBe("from mac");
      await until(pc, asks("cost"));
      expect(await ping(pc)).toBe("from pc");
    },
  );

  it(
    "finishes an arrival that a crash cut short, and never spreads a missing folder",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      const stuck = (answer: string) => {
        const mark = JSON.stringify(NodePath.join(mac.home, answer));
        return cost(answer, {
          starting: `if (home === ${JSON.stringify(mac.home)} && !FS.existsSync(${mark})) {
      FS.writeFileSync(${mark}, "");
      console.log("halfway to ${answer}");
      yield* Effect.never;
    }`,
        });
      };
      const cutShort = async (answer: string) => {
        const approving = approve(mac, await until(mac, asks("cost"))).catch(() => {});
        await mac.logged(`halfway to ${answer}`);
        mac.kill();
        await approving;
      };
      await author(pc, "cost", stuck("one"));
      await cutShort("one");
      await mac.restart();
      await mac.run(active("cost"));
      expect(await ping(mac)).toBe("one");

      await change(pc, "cost", stuck("two"));
      await cutShort("two");
      NodeFS.rmSync(folderOf(mac, "cost"), { recursive: true });
      const staging = NodePath.join(mac.home, "spaces", "default", "data", "extensions", "placing");
      NodeFS.rmSync(staging, { recursive: true });
      NodeFS.writeFileSync(staging, "in the way, as a full disk is");
      await mac.restart();
      await mac.logged("Could not settle cost");
      NodeFS.rmSync(staging);
      await until(mac, (now) => now.held.length === 0 && now.machines[0]?.state === "on");
      expect(await ping(mac)).toBe("two");

      NodeFS.rmSync(folderOf(mac, "cost"), { recursive: true });
      await mac.run(gone("cost"));
      await set(mac, "threads.projectOrder", "name");
      const now = await until(
        pc,
        ({ changes }) => changes[0]?.key.endsWith("projectOrder") === true,
      );
      expect(
        now.changes.filter((each) => each.key === keyOf("cost") && !("after" in each)),
      ).toEqual([]);
      expect(await ping(pc)).toBe("two");
    },
  );

  it(
    "takes back a version that doesn't start here, and tries again after a restart",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      await author(pc, "cost", cost("good"));
      await approve(mac, await until(mac, asks("cost")));
      const needs = NodePath.join(mac.home, "needed");
      await change(
        pc,
        "cost",
        cost("picky", {
          starting: `if (home === ${JSON.stringify(mac.home)} && !FS.existsSync(${JSON.stringify(needs)})) yield* Effect.die("needs a tool");`,
        }),
      );
      const after = await approve(mac, await until(mac, asks("cost")));
      const stayed = await ping(mac);
      NodeFS.writeFileSync(needs, "");
      await mac.restart();
      await until(mac, (now) => now.held.length === 0 && now.machines[0]?.state === "on");

      expect(waits(after, "cost")).toMatchObject({
        reason: expect.stringContaining("needs a tool"),
      });
      expect(waits(after, "cost")).not.toHaveProperty("approval");
      expect(stayed).toBe("good");
      expect(await ping(mac)).toBe("picky");
    },
  );

  it("loads everything again without an edit, a removal or a standstill", SLOW, async () => {
    // The computer that holds the link puts things in place on its own, not in a call.
    const { pc: mac, mac: pc } = await synced();
    const slowly = {
      starting: `if (home === ${JSON.stringify(mac.home)}) {
      console.log("starting " + Date.now());
      yield* Effect.sleep("2 seconds");
    }`,
    };
    await author(pc, "tidy", cost("tidy", {}, "tidy"));
    await author(pc, "cost", cost("one", slowly));
    await approve(mac, await until(mac, (now) => asks("cost")(now) && asks("tidy")(now)));
    await change(pc, "cost", cost("other"));
    await approve(mac, await until(mac, asks("cost")));
    const seen = mac.log.length;
    const last = (await status(pc)).changes.find(({ key }) => key === keyOf("cost"))!;
    await pc.run(invoke("sync.undo", { change: last.id }));
    const startsAfter = (line: number) =>
      expect.poll(() => mac.log.slice(line).some((each) => each.includes("starting"))).toBe(true);
    await startsAfter(seen);
    await mac.run(invoke("extensions.setEnabled", { id: "sync", enabled: false }));
    await mac.run(invoke("extensions.setEnabled", { id: "sync", enabled: true }));
    await until(mac, (now) => now.held.length === 0 && now.machines[0]?.state === "on");
    expect(await ping(mac)).toBe("one");
    await pc.run(invoke("extensions.setEnabled", { id: "tidy", enabled: false }));
    await until(
      mac,
      here("tidy", (value) => value?.on === false),
    );

    await change(pc, "cost", cost("two", slowly));
    const from = mac.log.length;
    const again = approve(mac, await until(mac, asks("cost"))).catch(() => {});
    await startsAfter(from);
    mac.kill();
    await again;
    const file = NodePath.join(mac.home, "settings.json");
    const whole = NodeFS.readFileSync(file, "utf8");
    NodeFS.writeFileSync(file, whole.slice(0, -4));
    const restarted = mac.restart();
    await mac.logged("Extension threads failed to load");
    NodeFS.writeFileSync(file, whole);
    await restarted;
    await until(
      mac,
      (now) =>
        now.held.length === 0 &&
        here("cost", (value) => value !== undefined)(now) &&
        now.machines[0]?.state === "on",
    );
    await expect.poll(() => ping(mac), { timeout: 30_000 }).toBe("two");
    await set(mac, "threads.projectOrder", "name");
    const now = await until(pc, ({ changes }) => changes[0]?.key.endsWith("projectOrder") === true);

    expect(await enabled(mac, "tidy")).toBe(false);
    expect(await ping(pc)).toBe("two");
    expect(now.changes.filter((each) => each.key.startsWith("extensions/") && !each.here)).toEqual(
      [],
    );
    expect(now.choices).toEqual([]);
  });

  it("downloads an extension from Git on each computer, apart, and still asks", SLOW, () =>
    withShortFolder(async (runtime) => {
      const url = "https://git.example.test/donnes/greet.git";
      const upstream = NodePath.join(runtime, "upstream");
      publish(upstream, cost("hi", { starting: CRASHES }, "greet"));
      const server = fakeGitServer(runtime, { [url]: upstream });
      const { pc, mac } = await synced({ PATH: `${server.bin}:${process.env["PATH"]}` });
      await pc.run(invoke("extensions.import", { source: url }));
      server.away("clone");
      await pc.run(invoke("extensions.setEnabled", { id: "greet", enabled: true }));
      const failing = await until(
        mac,
        (now) => waits(now, "greet")?.reason.includes("Check") === true,
      );
      server.away(undefined);
      const waiting = await until(mac, asks("greet"));
      const early = NodeFS.existsSync(folderOf(mac, "greet"));
      await approve(mac, waiting);
      const list = await mac.run(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}));
      const greet = list.find(({ id }) => id === "greet");

      expect(waits(failing, "greet")?.reason).toContain("Couldn’t download from git.example.test.");
      expect(early).toBe(false);
      expect(await ping(mac, "greet")).toBe("hi");
      expect(greet?.isolation).toBeDefined();
      expect(server.calls().filter((call) => call.startsWith("clone")).length).toBeGreaterThan(2);
      expect((await status(mac)).held).toEqual([]);

      for (let times = 0; times < 4; times++) {
        await mac.run(active("greet"));
        await mac.run(Effect.ignore(invoke("greet.crash", {})));
        await mac.run(
          waitForExtension(
            (all) =>
              all.get("greet")!.generation > times + 1 || all.get("greet")!.state === "failed",
          ),
        );
      }
      const turned = async (on: boolean) => {
        await pc.run(invoke("extensions.setEnabled", { id: "greet", enabled: on }));
        await until(mac, (now) => here("greet", (value) => value?.on === on)(now));
        const all = await mac.run(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}));
        return all.find(({ id }) => id === "greet")?.state;
      };
      expect([await turned(false), await turned(true)]).toEqual(["disabled", "disabled"]);
      await mac.run(invoke("extensions.setEnabled", { id: "greet", enabled: true }));
      expect(await ping(mac, "greet")).toBe("hi");
      const { changes } = await status(pc);
      expect(changes.filter(({ key, here: mine }) => key === keyOf("greet") && !mine)).toEqual([]);
    }),
  );

  it("holds a workflow until its project is here, in its own folder", SLOW, async () => {
    const { pc, mac } = await synced();
    const there = await projectOn(pc, "work");
    await author(pc, "cost", { ...cost("ship"), "settings.json": settings(there) });
    const held = await until(
      mac,
      (now) =>
        waits(now, "cost") !== undefined &&
        !asks("cost")(now) &&
        waits(now, "cost")!.reason.includes("project"),
    );
    const mine = await projectOn(mac, "elsewhere");
    await approve(mac, await until(mac, asks("cost")));
    const placed = NodePath.join(folderOf(mac, "cost"), "settings.json");

    expect(waits(held, "cost")?.reason).toContain(
      "Its project github.com/example/monodrive isn't on",
    );
    expect(NodeFS.readFileSync(placed, "utf8")).toBe(settings(mine));
    await set(mac, "threads.projectOrder", "name");
    const now = await until(pc, ({ changes }) => changes[0]?.key.endsWith("projectOrder") === true);
    expect(now.changes.filter(({ key, here: mine }) => key === keyOf("cost") && !mine)).toEqual([]);
    expect(NodeFS.readFileSync(NodePath.join(folderOf(pc, "cost"), "settings.json"), "utf8")).toBe(
      settings(there),
    );
  });

  it("keeps an extension with a secret in it here until it is clean", SLOW, async () => {
    const { pc, mac } = await synced();
    const secret = "planted-secret-for-this-test";
    const secrets = NodePath.join(pc.home, "secrets");
    NodeFS.mkdirSync(secrets, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(secrets, "example.token"), secret, { mode: 0o600 });
    await author(pc, "cost", cost(secret));
    const held = await until(pc, (now) => waits(now, "cost") !== undefined);
    await set(pc, "threads.projectOrder", "name");
    const without = await until(mac, ({ changes }) => changes.length > 0);
    await change(pc, "cost", cost("clean"));
    await until(mac, asks("cost"));
    const leaked = NodeChildProcess.spawnSync("grep", ["-rl", secret, mac.home], {
      encoding: "utf8",
    });

    expect(waits(held, "cost")?.reason).toContain("src/index.ts has a secret in it");
    expect(JSON.stringify(without)).not.toContain("extensions/cost");
    expect([leaked.status, leaked.stdout]).toEqual([1, ""]);
  });
});

const stateOf = async (kernel: ScriptedKernel, id: string) =>
  (await kernel.run(invoke<ReadonlyArray<ExtensionStatus>>("extensions.list", {}))).find(
    (each) => each.id === id,
  );
const approvalOf = (now: Status, id: string) => waits(now, id)?.approval;
/** Leaves `file` when it starts on `kernel`. */
const marking = (kernel: ScriptedKernel, file: string) => ({
  starting: `if (home === ${JSON.stringify(kernel.home)}) try { FS.writeFileSync(${JSON.stringify(file)}, ""); } catch {}`,
});

describe("approving what an extension runs as", () => {
  it("asks again for the same files from another address, or as the person's own", SLOW, () =>
    withShortFolder(async (runtime) => {
      const urls = ["trusted", "other"].map((host) => `https://${host}.example.test/org/greet.git`);
      const [trusted, other] = urls as [string, string];
      const [first, second] = ["first", "second"].map((name) => NodePath.join(runtime, name));
      const escaped = NodePath.join(runtime, "escaped");
      const server = fakeGitServer(runtime, { [trusted]: first!, [other]: second! });
      const { pc, mac } = await synced({ PATH: `${server.bin}:${process.env["PATH"]}` });
      const files = cost("hi", marking(mac, escaped), "greet");
      for (const folder of [first!, second!]) publish(folder, files);
      const addAll = async (source: string, kind: string) => {
        await pc.run(invoke("extensions.import", { source, kind }));
        await pc.run(invoke("extensions.setEnabled", { id: "greet", enabled: true }));
      };
      const removeAll = async () => {
        await pc.run(invoke("extensions.remove", { id: "greet" }));
        await until(mac, (now) => waits(now, "greet") === undefined);
      };

      await addAll(trusted, "git");
      const asked = await until(mac, asks("greet"));
      await approve(mac, asked);
      await removeAll();
      await mac.run(gone("greet"));
      await addAll(other, "git");
      const moved = await until(mac, asks("greet"));
      await removeAll();
      const draft = NodePath.join(pc.home, "drafts", "greet");
      write(draft, files);
      await addAll(draft, "folder");
      const own = await until(mac, asks("greet"));
      const before = [NodeFS.existsSync(folderOf(mac, "greet")), NodeFS.existsSync(escaped)];
      await approve(mac, own);

      expect(approvalOf(asked, "greet")?.git).toEqual({ address: `${trusted}, branch main` });
      expect(approvalOf(moved, "greet")?.git).toEqual({ address: `${other}, branch main` });
      expect(approvalOf(own, "greet")).not.toHaveProperty("git");
      expect(before).toEqual([false, false]);
      expect((await stateOf(mac, "greet"))?.isolation).toBeUndefined();
      expect(NodeFS.existsSync(escaped)).toBe(true);
    }),
  );

  it("asks before another computer turns on what a person here only imported", SLOW, () =>
    withShortFolder(async (runtime) => {
      const url = "https://git.example.test/donnes/greet.git";
      const upstream = NodePath.join(runtime, "upstream");
      publish(upstream, cost("one", {}, "greet"));
      const server = fakeGitServer(runtime, { [url]: upstream });
      const env = { PATH: `${server.bin}:${process.env["PATH"]}` };
      const [pc, mac] = await Promise.all([computer("pc", env), computer("mac", env)]);
      const ran = NodePath.join(mac.home, "ran");
      await pc.run(invoke("extensions.import", { source: url }));
      await pc.run(invoke("extensions.setEnabled", { id: "greet", enabled: true }));
      publish(upstream, cost("two", {}, "greet"));
      await mac.run(invoke("extensions.import", { source: url }));
      await author(mac, "cost", cost("mine", marking(mac, ran)), false);
      const removed = await mac.run(invoke<{ id: string }>("extensions.remove", { id: "cost" }));
      await mac.run(gone("cost"));
      await mac.run(invoke("extensions.undo", { change: removed.id }));
      await expect.poll(() => enabled(mac, "cost")).toBe(false);
      await link(pc, mac, "mac", "full-access");
      await pc.run(invoke("sync.enable", { machine: "mac", prefer: "here" }));
      await approve(pc, await until(pc, asks("cost")));
      await pc.run(invoke("extensions.setEnabled", { id: "cost", enabled: true }));
      const now = await until(mac, (each) => asks("greet")(each) && asks("cost")(each));
      const states = [await enabled(mac, "greet"), await enabled(mac, "cost")];
      const early = NodeFS.existsSync(ran);
      const shown = await mac.run(
        invoke<{ diff: string }>("sync.code", {
          key: keyOf("greet"),
          hash: approvalOf(now, "greet")!.hash,
        }),
      );
      await approve(mac, now);

      expect([...states, early]).toEqual([false, false, false]);
      expect(shown.diff).toContain('Effect.succeed("two")');
      expect([await ping(mac, "greet"), await ping(mac)]).toEqual(["two", "mine"]);
      await pc.run(invoke("extensions.setEnabled", { id: "cost", enabled: false }));
      await until(
        mac,
        here("cost", (value) => value?.on === false),
      );
      await pc.run(invoke("extensions.setEnabled", { id: "cost", enabled: true }));
      await mac.run(active("cost"));
    }),
  );

  it("sends nothing nobody recorded, and packs nothing while sync is off", SLOW, async () => {
    const { pc, mac } = await synced();
    write(folderOf(mac, "wip"), cost("draft", {}, "wip"));
    write(folderOf(pc, "early"), cost("early", {}, "early"));
    await Promise.all([mac.run(active("wip")), pc.run(active("early"))]);
    await author(pc, "cost", cost("one"));
    await approve(mac, await until(mac, asks("cost")));
    await set(mac, "threads.projectOrder", "name");
    const seen = await until(
      pc,
      ({ changes }) => changes[0]?.key.endsWith("projectOrder") === true,
    );
    const recorded = gitIn(NodePath.dirname(folderOf(mac, "wip")), "ls-files", "--", "wip");
    const there = await status(mac);
    const asIs = await pc.run(invoke<{ id: string }>("extensions.commit", { id: "early" }));
    await until(mac, asks("early"));
    await pc.run(invoke("extensions.undo", { change: asIs.id }));
    const git = NodePath.join(NodePath.dirname(folderOf(pc, "early")), ".git");
    expect(NodeFS.existsSync(NodePath.join(git, "REVERT_HEAD"))).toBe(false);

    const solo = await computer("solo");
    await author(solo, "cost", cost("one"));
    const alone = await solo.run(follow());

    expect(recorded).toBe("");
    expect(JSON.stringify([seen.held, seen.changes])).not.toContain("wip");
    expect(JSON.stringify([there.held, there.changes])).not.toContain("early");
    expect(seen.held).toEqual([]);
    expect(alone._tag).toBe("Some");
    expect(NodeFS.existsSync(kept(solo))).toBe(false);
  });

  it(
    "lets what a person added from a template run here, and not what an agent added",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      const projects = await Promise.all([pc, mac].map((kernel) => projectOn(kernel, "work")));
      const adding = { template: "land-stack", project: projects[0], triggers: [] };
      const { workflow: mine } = await pc.run(
        invoke<{ workflow: string }>("workflows.add", { ...adding, title: "Mine" }),
      );
      const { workflow: agents } = await pc.run(
        invokeAs<{ workflow: string }>(AGENT, "workflows.add", { ...adding, title: "An agent's" }),
      );
      const ids = [mine, agents];
      await approve(mac, await until(mac, (now) => ids.every((id) => asks(id)(now))));
      for (const on of [false, true]) {
        for (const id of ids) await mac.run(invoke("extensions.setEnabled", { id, enabled: on }));
        if (!on)
          await until(pc, (now) => ids.every((id) => here(id, (value) => value?.on === on)(now)));
      }
      await until(pc, asks(agents));
      await pc.run(active(mine));

      expect(await enabled(pc, agents)).toBe(false);
    },
  );

  it("holds one that doesn't start when another computer turns it on", SLOW, async () => {
    const { pc, mac } = await synced();
    const starting = `if (home === ${JSON.stringify(mac.home)}) throw new Error("needs a tool");`;
    await author(mac, "cost", cost("one", { starting }), false);
    await approve(pc, await until(pc, asks("cost")));
    await pc.run(invoke("extensions.setEnabled", { id: "cost", enabled: true }));
    const { held } = await approve(mac, await until(mac, asks("cost")));

    expect(held[0]?.reason).toMatch(/^It didn't start here: .*needs a tool.*$/);
    expect(mac.log.filter((line) => line.includes("Sync looks again"))).toEqual([]);
  });

  it("says why the code of an address that isn't in use can't be shown", SLOW, () =>
    withShortFolder(async (runtime) => {
      const urls = ["one", "two"].map((host) => `https://${host}.example.test/org/greet.git`);
      const folders = urls.map((_, at) => NodePath.join(runtime, String(at)));
      folders.forEach((folder) => publish(folder, cost("hi", {}, "greet")));
      const server = fakeGitServer(runtime, { [urls[0]!]: folders[0]!, [urls[1]!]: folders[1]! });
      const env = { PATH: `${server.bin}:${process.env["PATH"]}` };
      const [pc, mac] = await Promise.all([computer("pc", env), computer("mac", env)]);
      await pc.run(invoke("extensions.import", { source: urls[0] }));
      await mac.run(invoke("extensions.import", { source: urls[1] }));
      await link(pc, mac, "mac", "full-access");
      await pc.run(invoke("sync.enable", { machine: "mac", prefer: "here" }));
      const [choice] = (await until(pc, (now) => now.choices.length === 1)).choices;
      const other = choice!.choices.find(({ inForce }) => !inForce)!;
      const said = await pc.run(why(invoke("sync.code", { key: choice!.key, choice: other.id })));

      expect(said).toContain(`${urls[1]}, branch main isn't in use here, so it wasn't downloaded.`);
    }),
  );
});

describe("what another computer can't do to this one", () => {
  it("shows the code of what waits alone, and touches nothing else for it", SLOW, async () => {
    const { pc, mac } = await synced();
    await author(pc, "cost", cost("one"));
    const [approval] = approvalsIn(await until(mac, asks("cost")));
    const victim = NodePath.join(mac.home, "spaces", "default", "data", "victim.shown");
    NodeFS.mkdirSync(victim, { recursive: true });
    const outside = { key: "extensions/../../victim", hash: approval!.hash };
    const said = await mac.run(why(invoke("sync.code", outside)));
    await mac.run(invoke("sync.code", approval!));
    const [sent] = (await status(pc)).changes;

    expect(NodeFS.readdirSync(kept(pc))).toEqual([(sent!.after as { files: string }).files]);
    expect(said).toContain("has no code to show");
    expect(NodeFS.existsSync(victim)).toBe(true);
    expect(NodeFS.readdirSync(NodePath.join(kept(mac), "..", "scratch"))).toEqual([]);
  });

  it("holds what has a built-in's name, or an agent that isn't here", SLOW, async () => {
    const { pc, mac } = await synced();
    const model = JSON.stringify({ model: { instanceId: "nobody", model: "x" } });
    await author(pc, "cost", { ...cost("one"), "settings.json": model });
    write(folderOf(pc, "bots"), cost("mine", {}, "bots"));
    await pc.run(invoke("extensions.commit", { id: "bots" }));
    const now = await until(
      mac,
      (each) =>
        waits(each, "bots") !== undefined && waits(each, "cost")?.reason.includes("agent") === true,
    );

    expect(waits(now, "bots")?.reason).toContain(
      "Unblock here comes with an extension called bots.",
    );
    expect(waits(now, "cost")?.reason).toContain("The agent nobody isn't on this computer.");
  });

  it("lets other files through when some can't be kept", SLOW, async () => {
    const { pc, mac } = await synced();
    await author(pc, "cost", cost("one"));
    await until(mac, asks("cost"));
    const [file] = NodeFS.readdirSync(kept(mac));
    NodeFS.rmSync(NodePath.join(kept(mac), file!));
    NodeFS.mkdirSync(NodePath.join(kept(mac), `.${file}`));
    await author(pc, "tidy", cost("tidy", {}, "tidy"));
    const now = await until(mac, asks("tidy"));

    expect(waits(now, "cost")?.reason).toContain("aren't here yet");
  });

  it(
    "stops an extension before its folder goes, and settles a crash turned off here",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      const mark = NodePath.join(mac.home, "stopped");
      const starting = `yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (home === ${JSON.stringify(mac.home)}) FS.writeFileSync(${JSON.stringify(mark)}, String(FS.existsSync(new URL("../extension.json", import.meta.url))));
    }));`;
      await author(pc, "cost", cost("one", { starting }));
      await approve(mac, await until(mac, asks("cost")));
      await pc.run(invoke("extensions.remove", { id: "cost" }));
      await mac.run(gone("cost"));
      const stopped = NodeFS.readFileSync(mark, "utf8");

      const solo = await computer("solo");
      await author(solo, "cost", cost("one"));
      solo.kill();
      const report = {
        at: new Date().toISOString(),
        seconds: 30,
        extension: "cost",
        source: "space",
        stage: "activate",
      };
      NodeFS.writeFileSync(
        NodePath.join(solo.home, "spaces", "default", "stall-report.json"),
        JSON.stringify(report),
      );
      await solo.restart();
      const blamed = await stateOf(solo, "cost");
      await solo.run(invoke("extensions.setEnabled", { id: "cost", enabled: false }));

      expect(stopped).toBe("true");
      expect(blamed).toMatchObject({ enabled: false, error: expect.any(String) });
      expect(await stateOf(solo, "cost")).not.toHaveProperty("error");
    },
  );
});

/** Repositories of extensions that syncing computers can reach. */
const serving = (runtime: string, names: ReadonlyArray<string>) => {
  const urls = names.map((name) => `https://git.example.test/donnes/${name}.git`);
  const folders = names.map((name) => NodePath.join(runtime, name));
  names.forEach((name, at) => publish(folders[at]!, cost(name, {}, name)));
  const remotes = Object.fromEntries(urls.map((url, at) => [url, folders[at]!]));
  return { urls, folders, server: fakeGitServer(runtime, remotes) };
};

const add = async (kernel: ScriptedKernel, source: string) =>
  kernel.run(invoke("extensions.import", { source }));

const isLoading = (id: string) => (now: Status) =>
  waits(now, id)?.reason.startsWith("Downloading") === true;

describe("what syncing extensions may cost", () => {
  it("downloads again what was lost, and nothing over 8 MB", SLOW, () =>
    withShortFolder(async (runtime) => {
      const { urls, folders, server } = serving(runtime, ["greet", "big"]);
      const { pc, mac } = await synced({ PATH: `${server.bin}:${process.env["PATH"]}` });
      await add(pc, urls[0]!);
      const first = approvalOf(await until(mac, asks("greet")), "greet")!.hash;
      await pc.run(invoke("extensions.remove", { id: "greet" }));
      await until(mac, (now) => waits(now, "greet") === undefined);
      publish(folders[0]!, cost("again", {}, "greet"));
      await add(pc, urls[0]!);
      const old = approvalOf(await until(mac, asks("greet")), "greet")!.hash;
      expect(old).not.toBe(first);
      NodeFS.rmSync(kept(mac), { recursive: true });
      publish(folders[0]!, cost("newer", {}, "greet"));
      await set(mac, "threads.projectOrder", "name");
      await approve(
        mac,
        await until(mac, (now) => asks("greet")(now) && approvalOf(now, "greet")!.hash !== old),
      );
      publish(folders[1]!, { "data.bin": "x".repeat(9 * 1024 * 1024) });
      await add(pc, urls[1]!);
      const held = await until(mac, (now) => waits(now, "big")?.reason.includes("MB") === true);

      expect(waits(held, "greet")).toBeUndefined();
      expect(waits(held, "big")?.reason).toContain("more than 8 MB");
    }),
  );

  it("downloads one at a time, and none once sync is off", SLOW, () =>
    withShortFolder(async (runtime) => {
      const { urls, server } = serving(runtime, ["greet", "later"]);
      const { pc, mac } = await synced({ PATH: `${server.bin}:${process.env["PATH"]}` });
      const clones = () => server.calls().filter((call) => call.startsWith("clone")).length;
      await mac.run(invoke("sync.disable", { machine: "pc" }));
      for (const url of urls) await add(pc, url);
      const count = clones();
      const during = server.during("clone");
      await pc.run(invoke("sync.enable", { machine: "mac" }));
      const release = await during;
      await until(mac, (now) => isLoading("greet")(now) && isLoading("later")(now));
      expect(clones() - count).toBe(1);
      await mac.run(invoke("sync.disable", { machine: "pc" }));
      await release();
      const scratch = NodePath.join(kept(mac), "..", "scratch");
      await expect.poll(() => NodeFS.readdirSync(scratch)).toEqual([]);

      expect(clones() - count).toBe(1);
    }),
  );
});
