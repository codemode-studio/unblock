import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodePath from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

import { fakeSigstore, type Identity, OURS } from "./download/fake-sigstore.ts";

const REPO = NodePath.join(import.meta.dirname, "..");
const MAIN = NodePath.join(REPO, "apps/cli/src/main.ts");
const SCRATCH = NodePath.join(REPO, ".scratch", "tmp");
const TARGET = `${process.platform}-${process.arch}`;
const SLOW = { timeout: 90_000 };

let sigstore: Awaited<ReturnType<typeof fakeSigstore>>;
let shared: string;
beforeAll(async () => {
  NodeFS.mkdirSync(SCRATCH, { recursive: true });
  shared = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "sigstore-"));
  sigstore = await fakeSigstore(shared);
});
afterAll(async () => {
  await sigstore.close();
  NodeFS.rmSync(shared, { recursive: true, force: true });
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const sha256 = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

/** Runs a script with this process's event loop free, which serves the releases. */
const spawned = (command: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number | null; out: string; error: string }>((resolve) => {
    const child = NodeChildProcess.spawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let [out, error] = ["", ""];
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (error += chunk));
    child.once("close", (code) => resolve({ code, out: out.trim(), error: error.trim() }));
  });

/**
 * A person's home and a stand-in for GitHub. Each release is a real archive whose kernel is this
 * checkout's, so installing, updating and going back run the scripts a download runs.
 */
const world = async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(SCRATCH, "installed-"));
  const person = NodePath.join(folder, "person");
  const files = NodePath.join(folder, "files");
  const root = NodePath.join(person, "data/unblock/app");
  const home = NodePath.join(person, ".un");
  const env = {
    ...process.env,
    HOME: person,
    XDG_DATA_HOME: NodePath.join(person, "data"),
    UNBLOCK_HOME: home,
    UNBLOCK_INSTALL: root,
    PATH: [
      NodePath.join(folder, "bin"),
      NodePath.join(REPO, "apps/cli/test/fixtures/fake-claude"),
      process.env.PATH,
    ].join(":"),
  };
  NodeFS.mkdirSync(person, { recursive: true });
  // On a metered connection, so a kernel here downloads nothing by itself.
  NodeFS.mkdirSync(NodePath.join(folder, "bin"));
  NodeFS.writeFileSync(NodePath.join(folder, "bin/busctl"), "#!/bin/sh\necho u 1\n", {
    mode: 0o755,
  });
  const published: Array<{
    tag_name: string;
    target_commitish: string;
    draft: boolean;
    assets: Array<{ name: string }>;
    body?: string;
  }> = [];
  const list = (
    version: string,
    more: { draft?: boolean; files?: ReadonlyArray<string>; body?: string } = {},
  ) =>
    published.push({
      tag_name: `v${version}`,
      target_commitish: "main",
      draft: more.draft ?? false,
      assets: (more.files ?? [`unblock-${version}-${TARGET}.tar.gz`]).map((name) => ({ name })),
      ...(more.body && { body: more.body }),
    });
  const server = NodeHttp.createServer((request, response) => {
    const url = request.url ?? "";
    if (url.startsWith("/api/releases")) {
      const stable = published.findLast(({ tag_name }) => !tag_name.includes("-nightly"));
      const answer = url.endsWith("/latest") ? stable : published.toReversed();
      return answer === undefined
        ? response.writeHead(404).end()
        : response.end(JSON.stringify(answer));
    }
    const file = NodePath.join(files, url.replace(/^\/files\//, ""));
    if (!NodeFS.existsSync(file)) return response.writeHead(404).end();
    response.setHeader("content-length", NodeFS.statSync(file).size);
    return NodeFS.createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const updates = {
    api: `${base}/api`,
    files: `${base}/files`,
    sigstore: { mirror: sigstore.trust.mirror, root: "sigstore-root.json" },
  };

  const treeOf = (version: string, main = `import ${JSON.stringify(MAIN)};\n`) => {
    const tree = NodePath.join(folder, "trees", `unblock-${version}`);
    NodeFS.rmSync(tree, { recursive: true, force: true });
    const write = (name: string, text: string, mode = 0o644) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(tree, name)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(tree, name), text, { mode });
    };
    write("apps/cli/src/main.ts", main);
    write("release.json", JSON.stringify({ version, commit: "0".repeat(40), updates }));
    write("bin/unblock", "#!/bin/sh\n", 0o755);
    write(
      "bin/un",
      NodeFS.readFileSync(NodePath.join(REPO, "scripts/download/un.sh"), "utf8"),
      0o755,
    );
    write("sigstore-root.json", NodeFS.readFileSync(sigstore.trust.root, "utf8"));
    NodeFS.symlinkSync(process.execPath, NodePath.join(tree, "bin/node"));
    for (const name of ["crash.ts", "file-lock.ts", "home-pure.ts"]) {
      NodeFS.copyFileSync(
        NodePath.join(REPO, "apps/cli/src", name),
        NodePath.join(tree, "apps/cli/src", name),
      );
    }
    NodeFS.mkdirSync(NodePath.join(tree, "scripts"));
    for (const name of [
      "attested",
      "copies",
      "desktop",
      "installed",
      "release-notes",
      "release-tags",
      "switch",
    ]) {
      NodeFS.copyFileSync(
        NodePath.join(REPO, "scripts", `${name}.ts`),
        NodePath.join(tree, "scripts", `${name}.ts`),
      );
    }
    write(
      "extensions/machines/src/boot.ts",
      NodeFS.readFileSync(NodePath.join(REPO, "extensions/machines/src/boot.ts"), "utf8"),
    );
    NodeFS.symlinkSync(
      NodePath.join(REPO, "scripts/node_modules"),
      NodePath.join(tree, "scripts/node_modules"),
    );
    return tree;
  };

  const archiveOf = (tree: string) => {
    const version = NodePath.basename(tree).replace("unblock-", "");
    const at = NodePath.join(files, `v${version}`);
    NodeFS.mkdirSync(at, { recursive: true });
    const file = NodePath.join(at, `unblock-${version}-${TARGET}.tar.gz`);
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      file,
      "-C",
      NodePath.dirname(tree),
      NodePath.basename(tree),
    ]);
    return file;
  };

  const publish = async (version: string, main?: string, by: Identity = OURS) => {
    const file = archiveOf(treeOf(version, main));
    const bundle = await sigstore.attest({ [NodePath.basename(file)]: sha256(file) }, by);
    NodeFS.writeFileSync(
      NodePath.join(files, `v${version}`, "provenance.sigstore.json"),
      JSON.stringify(bundle),
    );
    list(version);
    return file;
  };

  const installed = (...args: ReadonlyArray<string>) =>
    spawned(process.execPath, [NodePath.join(root, "current/scripts/installed.ts"), ...args], env);
  const install = (archive: string) =>
    spawned("sh", [NodePath.join(REPO, "scripts/download/install.sh"), archive], env);
  const un = (...args: ReadonlyArray<string>) =>
    spawned(NodePath.join(person, ".local/bin/un"), args, env);
  const status = async () =>
    JSON.parse((await un("status", "--json")).out) as {
      running: boolean;
      pid?: number;
      extensions?: { active: ReadonlyArray<string> };
    };
  cleanups.push(() => {
    NodeChildProcess.spawnSync(process.execPath, [MAIN, "stop"], { env });
    server.close();
    NodeFS.rmSync(folder, { recursive: true, force: true });
  });
  return {
    root,
    home,
    person,
    env,
    published,
    list,
    publish,
    archiveOf,
    treeOf,
    install,
    installed,
    un,
    status,
    versions: () => NodeFS.readdirSync(NodePath.join(root, "versions")).toSorted(),
    leftovers: () => NodeFS.readdirSync(root).filter((name) => name.startsWith(".")),
  };
};

const body = (text: string) => `**v0** · 1 change from 1 contributor\n\n- **Drafts.** ${text}`;
const last = (out: string) => JSON.parse(out.split("\n").at(-1) ?? "") as Record<string, unknown>;

describe.skipIf(process.platform !== "linux")("an installed Unblock", () => {
  it(
    "installs, updates with its data and one version kept, and uninstalls leaving the data",
    SLOW,
    async () => {
      const { root, home, person, publish, install, installed, un, status, versions, leftovers } =
        await world();
      expect(await install(await publish("0.1.0"))).toMatchObject({ code: 0, error: "" });
      expect((await un("serve", "--detach")).code).toBe(0);
      const { pid } = await status();

      for (const [from, to, kept] of [
        ["0.1.0", "0.1.1", ["0.1.0", "0.1.1"]],
        ["0.1.1", "0.2.0", ["0.1.1", "0.2.0"]],
      ] as const) {
        await publish(to);
        const prepared = await installed("prepare");
        expect(prepared.error).toBe("");
        expect(last(prepared.out)).toMatchObject({ available: { version: to }, prepared: true });
        expect(prepared.out).toContain('{"step":"download","percent":100}');
        expect((await installed("switch")).error).toBe("");
        expect(JSON.parse(NodeFS.readFileSync(NodePath.join(root, "update.json"), "utf8"))).toEqual(
          {
            updated: { from, to },
          },
        );
        expect(versions()).toEqual(kept);
      }
      expect((await status()).pid).not.toBe(pid);
      expect(leftovers()).toEqual([]);

      const refused = await spawned(NodePath.join(person, ".local/bin/un"), ["uninstall"], {
        ...process.env,
        HOME: person,
        UNBLOCK_THREAD_SOCKET: "/a/thread",
      });
      expect(refused.error).toBe("Only a person can uninstall Unblock, outside a thread.");
      expect((await un("uninstall")).error).toBe("");
      expect(NodeFS.existsSync(NodePath.dirname(root))).toBe(false);
      expect(NodeFS.readdirSync(NodePath.join(person, ".local/bin"))).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(home, "spaces/default/data.db"))).toBe(true);
    },
  );

  it(
    "goes back when the new version doesn’t start, and offers it again as a download",
    SLOW,
    async () => {
      const { publish, install, installed, un, status, versions } = await world();
      await install(await publish("0.1.0"));
      await un("serve", "--detach");
      await publish("0.2.0", `throw new Error("a native module is missing");\n`);
      // It runs far enough to be unpacked, then fails as a kernel.
      expect((await installed("prepare")).error).toContain("0.2.0 doesn’t run on this system");
      expect(versions()).toEqual(["0.1.0"]);

      await publish(
        "0.3.0",
        `if (process.argv[2] === "serve") throw new Error("a native module is missing");\nawait import(${JSON.stringify(MAIN)});\n`,
      );
      expect((await installed("prepare")).error).toBe("");
      const gone = await installed("switch");
      expect(gone.error).toContain("0.3.0 didn’t start, so Unblock went back to 0.1.0: ");
      expect(gone.error).toContain("a native module is missing");
      expect((await status()).running).toBe(true);
      expect(versions()).toEqual(["0.1.0"]);
      expect(last((await installed("check")).out)).toMatchObject({
        current: { version: "0.1.0" },
        available: { version: "0.3.0" },
        prepared: false,
        failed: { version: "0.3.0" },
      });
    },
  );

  it("runs nothing our release workflow didn’t sign", SLOW, async () => {
    const { list, published, publish, install, installed, versions, leftovers } = await world();
    await install(await publish("0.1.0"));
    const refusals = async () => {
      const { error } = await installed("prepare");
      expect(versions()).toEqual(["0.1.0"]);
      expect(leftovers()).toEqual([]);
      published.pop();
      return error;
    };
    for (const by of [
      { ...OURS, repository: "someone/unblock" },
      { ...OURS, workflow: ".github/workflows/ci.yml" },
      { ...OURS, ref: "refs/heads/main-2" },
      { ...OURS, repositoryId: "1" },
    ]) {
      await publish("0.2.0", undefined, by);
      expect(await refusals()).toBe(
        "Couldn’t prove that 0.2.0 comes from Unblock, so it wasn’t downloaded: someone else built it.",
      );
    }

    const altered = await publish("0.2.0");
    NodeFS.appendFileSync(altered, "x");
    expect(await refusals()).toBe("The download isn’t the file Unblock built, so it was deleted.");

    const unsigned = await publish("0.2.0");
    NodeFS.rmSync(NodePath.join(NodePath.dirname(unsigned), "provenance.sigstore.json"));
    expect(await refusals()).toContain("says nothing about where it was built");

    // A real nightly's archive and attestation, offered under a stable release's tag.
    const nightly = await publish("0.3.0-nightly.1");
    const disguise = NodePath.join(NodePath.dirname(nightly), "../v0.3.0");
    NodeFS.cpSync(NodePath.dirname(nightly), disguise, { recursive: true });
    NodeFS.renameSync(
      NodePath.join(disguise, NodePath.basename(nightly)),
      NodePath.join(disguise, NodePath.basename(nightly).replace("-nightly.1", "")),
    );
    list("0.3.0");
    expect(await refusals()).toContain("the attestation doesn’t name");
  });

  it("offers each track its releases and never an older one", SLOW, async () => {
    const { list, publish, install, installed } = await world();
    await install(await publish("0.2.0"));
    const offered = async (track: string) =>
      last((await installed("check", "--track", track)).out).available;
    list("0.1.9");
    list("0.3.0-nightly.2");
    list("0.3.0-nightly.3", { draft: true });
    list("0.3.0-nightly.4", { files: ["unblock-0.3.0-nightly.4-another-system.tar.gz"] });
    expect(await offered("stable")).toBeNull();
    expect(await offered("nightly")).toMatchObject({ version: "0.3.0-nightly.2" });
  });

  it("tells what each release after the running one changed, newest first", SLOW, async () => {
    const { list, publish, install, installed } = await world();
    await install(await publish("0.2.0"));
    list("0.1.9", { body: body("Too old.") });
    for (let nightly = 1; nightly <= 8; nightly++) {
      list(`0.3.0-nightly.${nightly}`, nightly === 7 ? {} : { body: body(`Kept ${nightly}.`) });
    }
    list("0.3.0-nightly.9", { draft: true, body: body("Not out yet.") });
    const { notes, olderReleases } = last((await installed("check", "--track", "nightly")).out) as {
      notes: ReadonlyArray<{ version: string }>;
      olderReleases: number;
    };
    expect(notes.map(({ version }) => version)).toEqual(
      [8, 6, 5, 4, 3, 2].map((nightly) => `0.3.0-nightly.${nightly}`),
    );
    expect(notes[0]).toMatchObject({
      stats: "1 change from 1 contributor",
      items: [{ label: "Drafts", text: "Kept 8." }],
    });
    expect(olderReleases).toBe(1);
  });

  it(
    "asks for a running Unblock to be stopped, and leaves someone else’s un alone",
    SLOW,
    async () => {
      const { root, person, env, publish, archiveOf, treeOf, install, status } = await world();
      const bin = NodePath.join(person, ".local/bin/un");
      NodeFS.mkdirSync(NodePath.dirname(bin), { recursive: true });
      NodeFS.writeFileSync(bin, "mine");
      const first = await publish("0.1.0");
      expect((await install(first)).error).toContain("is already there and isn’t this app’s");
      expect(NodeFS.readFileSync(bin, "utf8")).toBe("mine");
      NodeFS.rmSync(bin);

      await spawned(process.execPath, [MAIN, "serve", "--detach"], env);
      const beside = await install(first);
      expect(beside).toMatchObject({ code: 0, error: "" });
      expect(beside.out).toContain("Another copy of Unblock is running");
      const { pid } = await status();
      const between = archiveOf(treeOf("0.1.0+0123abcd"));
      const refused = await install(between);
      expect(refused.error).toContain("Unblock is running, and this needs it stopped.");
      expect((await status()).pid).toBe(pid);
      expect(NodeFS.readlinkSync(NodePath.join(root, "current"))).toBe("versions/0.1.0");

      const stop = /^ {2}(\S+) stop$/m.exec(refused.error)?.[1] ?? "";
      expect((await spawned(stop, ["stop"], env)).code).toBe(0);
      expect((await install(between)).code).toBe(0);
      expect(NodeFS.readlinkSync(NodePath.join(root, "current"))).toBe("versions/0.1.0+0123abcd");
    },
  );
});
