import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";

import type { Status } from "../../../extensions/sync/src/model.ts";
import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import {
  gitIn,
  invoke,
  invokeAs,
  repository,
  scripted,
  type ScriptedKernel,
  why,
} from "./scripted-kernel.ts";
import { computer, link, set, SLOW, status, synced, until } from "./sync-kernels.ts";

const SERVER = NodeURL.fileURLToPath(new URL("./fixtures/fake-mcp/server.mjs", import.meta.url));
const TOKEN = "planted-token-of-the-pc";
const AGENT = { who: "agent", level: "full-access" } as const;

interface Server {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly url?: unknown;
  readonly env: Record<string, unknown>;
  readonly enabled: boolean;
  readonly version: string;
  readonly running: number;
  readonly needs?: ReadonlyArray<string>;
}

const save = (kernel: ScriptedKernel, input: object) =>
  kernel.run(invoke<Server>("mcp-servers.set", input));
const servers = async (kernel: ScriptedKernel) =>
  (await kernel.run(invoke<{ servers: ReadonlyArray<Server> }>("mcp-servers.list", {}))).servers;
const named = async (kernel: ScriptedKernel, name: string) =>
  (await servers(kernel)).find((each) => each.name === name);

const linear = (host: string) => ({
  name: "linear",
  url: `https://${host}/mcp`,
  headers: { authorization: { secret: `Bearer ${TOKEN}` } },
});

/** Gives notes these values as it is listed now. */
const giving = (values: object) =>
  Effect.flatMap(
    invoke<{ servers: ReadonlyArray<Server> }>("mcp-servers.list", {}),
    ({ servers: all }) => {
      const { version } = all.find(({ name }) => name === "notes")!;
      return invoke("mcp-servers.giveValues", { name: "notes", version, values });
    },
  );
const taking = (name: string) => ({ env: { [name]: { value: "1" } }, enabled: true });
const heldFor = (now: Status, name: string) =>
  now.held.find(({ key }) => key === `mcp-servers/${name}`);
const asks = (name: string) => (now: Status) => heldFor(now, name)?.approval !== undefined;
const approve = (kernel: ScriptedKernel, now: Status, name: string) => {
  const { key, approval } = heldFor(now, name)!;
  return kernel.run(invoke<Status>("sync.approve", { approvals: [{ key, hash: approval!.hash }] }));
};
const latest = (name: string, from: string) => (now: Status) =>
  now.changes.find(({ key }) => key === `mcp-servers/${name}`)?.from === from;

const BAD = "00000000-0000-4000-8000-000000000001";
/** What a computer sends that no Unblock would: a server with a header that isn't one to give. */
const badHeader = {
  key: "mcp-servers/bad",
  entry: {
    context: { [BAD]: 1 },
    siblings: [
      {
        by: BAD,
        at: 1,
        of: BAD,
        from: "listener",
        value: { server: { url: "https://mcp.example.com/mcp", headers: ["host"] }, on: true },
      },
    ],
  },
};

/** All that `kernel` sends a computer that links to it, turns sync on and sends `entries`. */
const sentTo = async (kernel: ScriptedKernel, entries: ReadonlyArray<object>) => {
  const { listen } = await kernel.run(invoke<{ listen: { url: string } }>("machines.status", {}));
  return kernel.run(
    Effect.gen(function* () {
      const { code } = yield* invoke<{ code: string }>("machines.pair", {
        kind: "link",
        level: "full-access",
      });
      const { client } = yield* Effect.orDie(
        Remote.connect({
          url: listen.url,
          key: yield* Effect.orDie(Identity.load(NodePath.join(kernel.home, "listener.key"))),
          pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
          open: { _tag: "Redeem", code, name: "listener" },
        }),
      );
      const remote = Context.get(client, KernelClient.KernelClient);
      const met = yield* remote["command.invoke"]({
        id: "sync.meet",
        input: { format: 1, join: true },
      });
      const items = yield* remote["stream.subscribe"]({
        id: "sync.entries",
        input: { format: 1 },
      }).pipe(Stream.take(1), Stream.runCollect);
      yield* remote["command.invoke"]({ id: "sync.receive", input: { format: 1, entries } });
      return JSON.stringify([met, items]);
    }),
  );
};

const PLANTED = "planted";
const IN_PATH = "planted7QxZ2mVb9LrT4";
/** The files under `folder`, without following links, that have a planted secret in them. */
const planted = (folder: string): ReadonlyArray<string> =>
  NodeFS.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(folder, entry.name);
    if (entry.isDirectory()) return planted(path);
    return entry.isFile() && NodeFS.readFileSync(path).includes(PLANTED) ? [path] : [];
  });

describe("syncing MCP servers between two computers", () => {
  it("starts what arrives only with approval and with values of its own", SLOW, async () => {
    const { pc, mac } = await synced({ UNBLOCK_LOG_LEVEL: "debug" });
    const state = NodePath.join(mac.home, "notes-state");
    NodeFS.mkdirSync(state);
    const notes = (more: ReadonlyArray<string> = [], env: object = {}) => ({
      name: "notes",
      command: process.execPath,
      args: [SERVER, state, ...more],
      env: { NOTES_TOKEN: { secret: TOKEN }, NOTES_MODE: { value: "a plain value" }, ...env },
    });
    await save(pc, { ...notes(), enabled: true, readOnlyTools: ["echo"] });
    const first = await until(mac, asks("notes"));
    const before = await servers(mac);
    const refused = await mac.run(
      why(
        invokeAs(AGENT, "sync.approve", {
          approvals: [{ key: "mcp-servers/notes", hash: heldFor(first, "notes")!.approval!.hash }],
        }),
      ),
    );
    const approved = await approve(mac, first, "notes");
    const arrived = await named(mac, "notes");

    expect(heldFor(first, "notes")).toMatchObject({
      title: "notes",
      approval: { from: "pc", runs: [`${process.execPath} ${SERVER} ${state}`] },
    });
    expect(before).toEqual([]);
    expect(refused).toContain("not available to agents");
    expect(arrived).toMatchObject({
      args: [SERVER, state],
      enabled: true,
      readOnlyTools: [],
      needs: ["NOTES_MODE", "NOTES_TOKEN"],
    });
    expect(heldFor(approved, "notes")).toMatchObject({
      reason: "It doesn't start here without NOTES_MODE, NOTES_TOKEN.",
      needs: {
        values: ["NOTES_MODE", "NOTES_TOKEN"],
        hash: arrived!.version,
        runs: [`${process.execPath} ${SERVER} ${state}`],
      },
    });

    const folder = repository(NodePath.join(mac.home, "work", "vorea"));
    const { threadId } = await mac.run(
      invoke<{ threadId: string }>("threads.create", {
        folder,
        title: "Notes",
        modelSelection: scripted,
        accessMode: "auto",
      }),
    );
    const tools = invoke<{ servers: ReadonlyArray<{ toolCount: number; error?: string }> }>(
      "mcp-servers.tools",
      { threadId, server: "notes" },
    );
    const without = await mac.run(tools);
    const started = NodeFS.existsSync(NodePath.join(state, "log"));
    const waiting = Promise.withResolvers<void>();
    const following = until(mac, (now) => {
      const isWaiting = heldFor(now, "notes") !== undefined;
      if (isWaiting) waiting.resolve();
      return !isWaiting;
    });
    await waiting.promise;
    const version = arrived!.version;
    const input = { name: "notes", version, values: { NOTES_TOKEN: PLANTED } };
    const inThread = { who: "person", level: "full-access", thread: "t" } as const;
    const refusals = await mac.run(
      Effect.all([
        why(invokeAs(AGENT, "mcp-servers.giveValues", input)),
        why(invokeAs(inThread, "mcp-servers.giveValues", input)),
        why(giving({ OTHER: PLANTED })),
        why(giving({ NOTES_TOKEN: PLANTED.repeat(2_000) })),
      ]),
    );
    const some = await mac.run(giving({ NOTES_MODE: "a plain value" }));
    const rest = await mac.run(giving({ NOTES_TOKEN: "the mac's own token" }));
    await following;
    expect(refusals).toEqual([
      expect.stringContaining("not available to agents"),
      expect.stringContaining("Only a person at this computer"),
      expect.stringMatching(/notes takes no secret called OTHER\.$/),
      expect.stringMatching(/NOTES_TOKEN's value is empty or longer than 8192 characters\.$/),
    ]);
    expect([some, rest]).toEqual([{ needs: ["NOTES_TOKEN"] }, { needs: [] }]);
    expect(mac.log.join("\n")).toContain("mcp-servers.giveValues");
    expect(mac.log.join("\n")).not.toMatch(/planted|own token/);
    const withValues = await mac.run(tools);

    expect(without.servers[0]?.error).toContain("is missing");
    expect(started).toBe(false);
    expect(withValues.servers[0]?.toolCount).toBe(4);
    expect(await mac.run(giving({}))).toEqual({ needs: [] });
    expect((await named(mac, "notes"))?.running).toBe(1);
    expect(NodeFS.readFileSync(NodePath.join(state, "token"), "utf8")).toBe("the mac's own token");
    expect((await status(mac)).held).toEqual([]);

    await save(pc, notes(["--verbose"]));
    const changed = await until(mac, asks("notes"));
    const still = (await named(mac, "notes"))?.args;
    const { changes } = await approve(mac, changed, "notes");
    expect(still).toEqual([SERVER, state]);
    expect(await named(mac, "notes")).toMatchObject({
      args: [SERVER, state, "--verbose"],
      env: { NOTES_TOKEN: { secret: "stored" }, NOTES_MODE: { secret: "stored" } },
    });
    expect(await named(mac, "notes")).not.toHaveProperty("needs");

    await mac.run(invoke("sync.undo", { change: changes[0]!.id }));
    await until(pc, latest("notes", "mac"));
    for (const kernel of [pc, mac]) {
      expect((await named(kernel, "notes"))?.args).toEqual([SERVER, state]);
    }
    await pc.run(invoke("mcp-servers.remove", { name: "notes" }));
    await until(mac, (now) => !("after" in now.changes[0]!));
    expect(await servers(mac)).toEqual([]);
  });

  it(
    "asks before an address gets anything, and keeps both when both changed it",
    SLOW,
    async () => {
      const { pc, mac } = await synced();
      await save(pc, linear("mcp.example.com"));
      const first = await until(mac, asks("linear"));
      await approve(mac, first, "linear");
      await save(mac, linear("mcp.example.com"));
      const listen = (
        await mac.run(invoke<{ value: object }>("settings.get", { id: "machines.listen" }))
      ).value;
      await set(mac, "machines.listen", { ...listen, enabled: false });
      await until(pc, (now) => now.machines[0]?.state === "away");
      await save(pc, linear("pc.example.com"));
      await save(mac, linear("mac.example.com"));
      await set(mac, "machines.listen", listen);
      const [clash] = (await until(pc, (now) => now.choices.length === 1)).choices;
      // Either can be in force, as when both saved in the same millisecond.
      const [ours, theirs] = ["pc", "mac"].map((name) =>
        clash!.choices.find(({ from }) => from === name)!,
      );
      await pc.run(
        invoke("sync.choose", { key: clash!.key, choice: ours!.id, over: [theirs!.id] }),
      );
      const again = await until(mac, (now) => now.choices.length === 0 && asks("linear")(now));
      await approve(mac, again, "linear");

      expect(heldFor(first, "linear")?.approval).toMatchObject({
        sends: "https://mcp.example.com/mcp",
      });
      expect([theirs, ours].map((each) => each!.value)).toEqual([
        { server: { url: "https://mac.example.com/mcp", headers: ["authorization"] }, on: false },
        { server: { url: "https://pc.example.com/mcp", headers: ["authorization"] }, on: false },
      ]);
      expect(await named(mac, "linear")).toMatchObject({
        url: "https://pc.example.com/mcp",
        needs: ["authorization"],
      });
      // A token meant for the address a person was shown isn't for the one that came meanwhile.
      const { version } = (await named(mac, "linear"))!;
      await save(pc, linear("mcp.example.com"));
      const moved = await until(mac, (now) => {
        const { server } = Object(now.changes[0]?.after);
        return server?.url === "https://mcp.example.com/mcp";
      });
      const values = { authorization: "Bearer for-the-other-address" };
      const late = await mac.run(
        why(invoke("mcp-servers.giveValues", { name: "linear", version, values })),
      );
      expect(late).toContain("linear changed since. Look at it again.");
      expect(heldFor(moved, "linear")?.needs).toMatchObject({
        sends: "https://mcp.example.com/mcp",
      });
      expect((await named(mac, "linear"))?.needs).toEqual(["authorization"]);
      const file = NodePath.join(
        pc.home,
        "spaces/default/secrets/mcp-servers/linear.header.authorization",
      );
      NodeFS.rmSync(file);
      NodeFS.mkdirSync(file);
      expect(await named(pc, "linear")).toMatchObject({ url: "https://mcp.example.com/mcp" });
    },
  );

  it("is on where it is on there, once a person here let it run", SLOW, async () => {
    const [pc, mac] = await Promise.all([computer("pc"), computer("mac")]);
    const program = { command: "npx", args: ["-y", "some-server"] };
    const turn = (name: string, on: boolean) => pc.run(invoke("mcp-servers.offer", { name, on }));
    const isOn = async (name: string) => (await named(mac, name))?.enabled;
    await save(pc, { ...program, name: "both" });
    // Made on the mac, but not by a person at it as far as anyone knows.
    const inThread = { who: "person", level: "full-access", thread: "t" } as const;
    await mac.run(invokeAs(inThread, "mcp-servers.set", { ...program, name: "both" }));
    await link(pc, mac, "mac", "full-access");
    await pc.run(invoke("sync.enable", { machine: "mac" }));
    await save(pc, { ...program, name: "notes" });
    const first = await until(mac, asks("notes"));
    await approve(mac, first, "notes");
    const arrived = await isOn("notes");
    await turn("notes", true);
    const { held } = await until(mac, (now) => Object(now.changes[0]?.after).on === true);
    const whenOn = await isOn("notes");
    await turn("both", true);
    const asked = await until(mac, asks("both"));
    const before = await isOn("both");
    await approve(mac, asked, "both");
    const after = await isOn("both");
    await save(pc, { ...program, name: "both", ...taking("SAFE_MODE") });
    const more = await until(mac, asks("both"));
    await approve(mac, more, "both");
    await save(pc, { ...program, name: "both", ...taking("LD_PRELOAD") });
    const other = await until(mac, asks("both"));
    await approve(mac, other, "both");
    await turn("both", false);
    await until(mac, (now) => Object(now.changes[0]?.after).on === false);

    expect(heldFor(first, "notes")?.approval).toMatchObject({ isOff: true });
    expect([arrived, whenOn, held]).toEqual([false, true, []]);
    expect(heldFor(asked, "both")?.approval).not.toHaveProperty("isOff");
    expect([before, after, await isOn("both")]).toEqual([false, true, false]);
    expect([more, other].map((now) => heldFor(now, "both")?.approval?.takes)).toEqual([
      ["+ variable SAFE_MODE"],
      ["+ variable LD_PRELOAD", "- variable SAFE_MODE"],
    ]);
  });

  it("never sends a secret, wherever it hides", SLOW, async () => {
    const [{ pc, mac }, box] = await Promise.all([synced(), computer("box")]);
    await link(box, mac, "mac", "full-access");
    await box.run(invoke("sync.enable", { machine: "mac" }));
    const secret = (name: string) => `${PLANTED}-${name}-value`;
    const program = { command: "npx", args: ["-y", "some-server"] };
    await save(pc, {
      ...program,
      name: "values",
      env: {
        API_TOKEN: { secret: secret("variable") },
        DB_PASSWORD: { value: secret("plain") },
        DB: { secret: `postgres://alex:${secret("password")}@db.example.com/production` },
        NODE_ENV: { value: "production" },
      },
    });
    await save(pc, {
      name: "headers",
      url: "https://mcp.example.com/headers",
      headers: {
        authorization: { secret: "Bearer planted-after-bearer" },
        "x-key": { secret: secret("header") },
        "x-team-token": secret("plain-header"),
      },
    });
    const hiding = {
      "in-argument": { ...program, args: ["serve", secret("variable")] },
      "in-plain-argument": { ...program, args: ["serve", secret("plain")] },
      "in-flag": { ...program, args: ["--api-key", secret("flag")] },
      "in-shell": { command: "sh", args: ["-c", `TOKEN=${secret("shell")} npx some-server`] },
      "in-command": { command: `/opt/${secret("header")}/run`, args: [] },
      "in-token": { ...program, args: [`ghp_${"planted0".repeat(5).slice(0, 36)}`] },
      "in-query": { url: `https://mcp.example.com/mcp?api_key=${secret("query")}` },
      "in-path": { url: `https://mcp.example.com/s/${secret("plain-header")}/mcp` },
      "in-random-path": { url: `https://mcp.example.com/s/${IN_PATH}/mcp` },
      "in-secret-url": {
        url: {
          secret: `https://mcp.example.com/${IN_PATH}/api/v1/mcp?mode=production&token=${secret("query-part")}`,
        },
      },
      "in-url-password": { ...program, args: ["serve", secret("password")] },
      "in-url-query": { ...program, args: ["serve", secret("query-part")] },
    };
    await save(pc, { name: "public", url: "https://docs.example.com/api/v1/mcp" });
    for (const [name, server] of Object.entries(hiding)) await save(pc, { name, ...server });
    const script = {
      id: "s",
      name: "S",
      command: "vp i",
      icon: "play",
      runOnWorktreeCreate: false,
    };
    const inProjects = {
      command: { scripts: [{ ...script, command: `run ${secret("plain")}` }] },
      credential: { scripts: [{ ...script, command: "run planted-after-bearer" }] },
      id: { scripts: [{ ...script, id: secret("variable") }] },
      name: { scripts: [{ ...script, name: `Run ${secret("plain-header")}` }] },
      preview: { scripts: [{ ...script, previewUrl: "http://localhost/%70lanted-plain-value" }] },
      title: { title: `App ghp_${"planted1".repeat(5).slice(0, 36)}` },
      icon: { projectIcon: { kind: "emoji", emoji: secret("plain") } },
      path: { title: `App ${IN_PATH}` },
    };
    const ordinary = { scripts: [{ ...script, command: "vp build --mode production" }] };
    for (const [name, changes] of Object.entries({ ...inProjects, ordinary })) {
      const folder = repository(NodePath.join(pc.home, "work", name));
      gitIn(folder, "remote", "add", "origin", `https://github.com/example/${name}.git`);
      const { project } = await pc.run(
        invoke<{ project: { id: string } }>("projects.add", { folder }),
      );
      await pc.run(invoke("projects.update", { projectId: project.id, ...changes }));
    }
    await set(pc, "threads.projectOrder", "name");
    const sent = await sentTo(pc, [badHeader]);
    for (const kernel of [mac, box]) {
      const arrived = await until(kernel, (now) => asks("values")(now) && asks("headers")(now));
      await approve(kernel, arrived, "values");
      await approve(kernel, arrived, "headers");
      await until(kernel, (now) => now.changes.some(({ key }) => key.endsWith("projectOrder")));
    }
    const now = await status(pc);
    const held = now.held.map(({ key }) => key.slice(key.lastIndexOf("/") + 1));

    expect(held.toSorted()).toEqual(
      ["bad", ...Object.keys(hiding), ...Object.keys(inProjects)].toSorted(),
    );
    expect(heldFor(now, "bad")).toMatchObject({ reason: expect.stringContaining("can't read it") });
    expect(sent).toContain("API_TOKEN");
    expect(sent.includes(PLANTED)).toBe(false);
    expect(planted(pc.home).length).toBeGreaterThan(0);
    expect([...planted(mac.home), ...planted(box.home)]).toEqual([]);
  });
});
