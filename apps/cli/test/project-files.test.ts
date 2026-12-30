import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as KernelClient from "@unblock/client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import * as Identity from "../src/identity.ts";
import * as Remote from "../src/remote.ts";
import { gitIn, invoke, invokeAs, repository, scripted, start, why } from "./scripted-kernel.ts";
import { SLOW, type Project, kernel, at } from "./projects-kernel.ts";

interface Entries {
  readonly entries: ReadonlyArray<{ path: string; kind: string; ignored?: boolean }>;
  readonly truncated: boolean;
  readonly nextCursor?: string;
}

interface Read {
  readonly relativePath: string;
  readonly byteLength: number;
  readonly modifiedAt: number;
  readonly nextOffset?: number;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly contents?: string;
}

const pathsOn = (pages: ReadonlyArray<Entries>) =>
  pages.flatMap(({ entries }) => entries.map(({ path }) => path));

describe("a project's files", () => {
  it(
    "lists and searches a repository whose fsmonitor never answers, and ends what git started",
    SLOW,
    async () => {
      const root = repository(at("monodrive-held"), { "src/main.ts": "export const main = 1;\n" });
      const fifo = at("monitor-waits");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      const monitor = at("monitor");
      NodeFS.writeFileSync(monitor, `#!/bin/sh\nread line < "${fifo}"\n`, { mode: 0o755 });
      gitIn(root, "config", "core.fsmonitor", monitor);
      try {
        const result = await kernel.run(
          Effect.gen(function* () {
            yield* invoke("projects.add", { folder: root });
            return {
              listed: yield* invoke<Entries>("projects.listEntries", { cwd: root }),
              found: yield* invoke<Entries>("projects.searchEntries", {
                cwd: root,
                query: "main",
              }),
            };
          }),
        );
        expect(result.listed.entries).toEqual([{ path: "src", kind: "directory" }]);
        expect(result.found.entries).toEqual([{ path: "src/main.ts", kind: "file" }]);
        expect(() =>
          NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
        ).toThrow(expect.objectContaining({ code: "ENXIO" }));
      } finally {
        try {
          NodeFS.closeSync(
            NodeFS.openSync(fifo, NodeFS.constants.O_WRONLY | NodeFS.constants.O_NONBLOCK),
          );
        } catch {}
      }
    },
  );

  it(
    "lists, searches, reads and writes them, leaving out what Git ignores from search",
    SLOW,
    async () => {
      const root = repository(at("bot-box"), {
        ".gitignore": "dist/\n",
        "src/main.ts": "export const main = 1;\n",
        "src/telegram/bot.ts": "export const bot = 2;\n",
        "README.md": "# bot-box\n",
      });
      NodeFS.mkdirSync(NodePath.join(root, "dist"));
      NodeFS.writeFileSync(NodePath.join(root, "dist", "bot.js"), "built\n");
      NodeFS.writeFileSync(NodePath.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
      NodeFS.writeFileSync(NodePath.join(root, "big.txt"), "a".repeat(1024 * 1024 + 10));
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("projects.add", { folder: root });
          return {
            top: yield* invoke<Entries>("projects.listEntries", { cwd: root }),
            inner: yield* invoke<Entries>("projects.listEntries", {
              cwd: root,
              directoryPath: "src",
            }),
            missingFolder: yield* why(
              invoke("projects.listEntries", { cwd: root, directoryPath: "src/removed" }),
            ),
            found: yield* invoke<Entries>("projects.searchEntries", { cwd: root, query: "bot" }),
            folders: yield* invoke<Entries>("projects.searchEntries", {
              cwd: root,
              query: "tel",
              kind: "directory",
            }),
            capped: yield* invoke<Entries>("projects.searchEntries", {
              cwd: root,
              query: "",
              limit: 2,
            }),
            text: yield* invoke<Read>("projects.readFile", {
              cwd: root,
              relativePath: "src/main.ts",
            }),
            binary: yield* invoke<Read>("projects.readFile", {
              cwd: root,
              relativePath: "logo.png",
            }),
            big: yield* invoke<Read>("projects.readFile", { cwd: root, relativePath: "big.txt" }),
            missing: yield* why(
              invoke("projects.readFile", { cwd: root, relativePath: "nothing.ts" }),
            ),
            written: yield* invoke<{ relativePath: string }>("projects.writeFile", {
              cwd: root,
              relativePath: "src/new/notes.md",
              contents: "# notes\n",
            }),
          };
        }),
      );
      expect(result.top.entries.slice(0, 2)).toEqual([
        { path: "dist", kind: "directory", ignored: true },
        { path: "src", kind: "directory" },
      ]);
      expect(result.top.entries.map((entry) => entry.path)).not.toContain(".git");
      expect(result.inner.entries).toEqual([
        { path: "src/telegram", kind: "directory" },
        { path: "src/main.ts", kind: "file" },
      ]);
      expect(result.found.entries[0]).toEqual({ path: "src/telegram/bot.ts", kind: "file" });
      expect(result.found.entries.map((entry) => entry.path)).not.toContain("dist/bot.js");
      expect(result.folders.entries).toEqual([{ path: "src/telegram", kind: "directory" }]);
      expect(result.capped).toMatchObject({ truncated: true });
      expect(result.capped.entries).toHaveLength(2);
      expect(result.text).toEqual({
        relativePath: "src/main.ts",
        byteLength: 23,
        modifiedAt: expect.any(Number),
        binary: false,
        truncated: false,
        contents: "export const main = 1;\n",
      });
      expect(result.binary).toEqual({
        relativePath: "logo.png",
        byteLength: 4,
        modifiedAt: expect.any(Number),
        binary: true,
        truncated: false,
      });
      expect(result.big).toMatchObject({ byteLength: 1024 * 1024 + 10, truncated: true });
      expect(result.big.contents).toHaveLength(1024 * 1024);
      expect(result.missing).toContain("nothing.ts");
      expect(result.missing).not.toContain(root);
      expect(result.missingFolder).toContain("src/removed");
      expect(result.missingFolder).not.toContain(root);
      expect(result.written.relativePath).toBe("src/new/notes.md");
      expect(NodeFS.readFileSync(NodePath.join(root, "src/new/notes.md"), "utf8")).toBe(
        "# notes\n",
      );
    },
  );

  it("pages through a folder and a search longer than one answer", SLOW, async () => {
    const root = repository(at("wide-folder"));
    NodeFS.mkdirSync(NodePath.join(root, "shots"));
    const files = Array.from({ length: 2_050 }, (_, index) => `shots/shot-${index}.txt`);
    for (const file of files) NodeFS.writeFileSync(NodePath.join(root, file), "");
    NodeFS.mkdirSync(NodePath.join(root, "shots", "zoom"));
    const { listed, found, refused } = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        const every = (command: string, input: object) =>
          Effect.gen(function* () {
            const pages = [yield* invoke<Entries>(command, { cwd: root, ...input })];
            for (let cursor = pages[0]!.nextCursor; cursor; cursor = pages.at(-1)!.nextCursor) {
              pages.push(yield* invoke<Entries>(command, { cwd: root, ...input, cursor }));
            }
            return pages;
          });
        const folder = { directoryPath: "shots" };
        return {
          listed: yield* every("projects.listEntries", folder),
          found: yield* every("projects.searchEntries", { query: "shot-20", limit: 40 }),
          refused: yield* Effect.all([
            why(invoke("projects.listEntries", { cwd: root, ...folder, cursor: "2000" })),
            why(invoke("projects.searchEntries", { cwd: root, query: "a", cursor: "file/a" })),
          ]),
        };
      }),
    );
    expect(listed.map(({ entries }) => entries.length)).toEqual([2_000, 51]);
    expect(listed.map(({ truncated }) => truncated)).toEqual([true, false]);
    expect(pathsOn(listed)[0]).toBe("shots/zoom");
    expect(pathsOn(listed).toSorted()).toEqual([...files, "shots/zoom"].toSorted());
    const matches = files.filter((path) => path.includes("shot-20"));
    expect(found.length).toBeGreaterThan(1);
    expect(
      pathsOn(found)
        .filter((path) => path.includes("shot-20"))
        .toSorted(),
    ).toEqual(matches.toSorted());
    for (const reason of refused) expect(reason).toContain("That cursor is not one");
  });

  it("reads a long file in parts that cut no character", SLOW, async () => {
    const root = repository(at("long-file"));
    const text = `a${"é—🦀\n".repeat(300_000)}the last line`;
    NodeFS.writeFileSync(NodePath.join(root, "long.txt"), text);
    const parts = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        const read = (offset?: number) =>
          invoke<Read>("projects.readFile", {
            cwd: root,
            relativePath: "long.txt",
            ...(offset && { offset }),
          });
        const all = [yield* read()];
        for (let offset = all[0]!.nextOffset; offset; offset = all.at(-1)!.nextOffset) {
          all.push(yield* read(offset));
        }
        return all;
      }),
    );
    expect(parts).toHaveLength(3);
    for (const { contents, modifiedAt } of parts) {
      expect(Buffer.byteLength(contents!)).toBeLessThanOrEqual(1024 * 1024);
      expect(modifiedAt).toBe(parts[0]!.modifiedAt);
    }
    expect(parts.map(({ contents }) => contents).join("") === text).toBe(true);
  });

  it("stops walking a folder outside a repository after 10,000 folders", SLOW, async () => {
    const root = at("configs-wide");
    for (let index = 0; index <= 10_000; index += 1) {
      NodeFS.mkdirSync(NodePath.join(root, `folder-${index}`), { recursive: true });
    }
    NodeFS.writeFileSync(NodePath.join(root, "notes.md"), "# notes\n");
    const found = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        return yield* invoke<Entries>("projects.searchEntries", { cwd: root, query: "notes" });
      }),
    );
    expect(found).toEqual({ entries: [{ path: "notes.md", kind: "file" }], truncated: true });
  });

  it("keeps every path inside its folder, through .. or a symbolic link", SLOW, async () => {
    const root = repository(at("vorea-escape"), { "inside.txt": "in\n" });
    const outside = at("outside");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "secret\n");
    NodeFS.symlinkSync(outside, NodePath.join(root, "away"));
    NodeFS.symlinkSync(NodePath.join(outside, "secret.txt"), NodePath.join(root, "secret.txt"));
    NodeFS.symlinkSync(NodePath.join(outside, "planted.txt"), NodePath.join(root, "dangling.txt"));
    NodeFS.symlinkSync(NodePath.join(root, "inside.txt"), NodePath.join(root, "alias.txt"));
    const result = await kernel.run(
      Effect.gen(function* () {
        yield* invoke("projects.add", { folder: root });
        const read = (relativePath: string) =>
          why(invoke("projects.readFile", { cwd: root, relativePath }));
        const write = (relativePath: string) =>
          why(invoke("projects.writeFile", { cwd: root, relativePath, contents: "x" }));
        return {
          readUp: yield* read("../outside/secret.txt"),
          readAbsolute: yield* read(NodePath.join(outside, "secret.txt")),
          readThroughFolder: yield* read("away/secret.txt"),
          readThroughFile: yield* read("secret.txt"),
          listThroughFolder: yield* why(
            invoke("projects.listEntries", { cwd: root, directoryPath: "away" }),
          ),
          writeUp: yield* write("../outside/planted.txt"),
          writeThroughFolder: yield* write("away/planted.txt"),
          writeThroughDangling: yield* write("dangling.txt"),
          alias: yield* invoke<Read>("projects.readFile", { cwd: root, relativePath: "alias.txt" }),
        };
      }),
    );
    for (const refusal of [
      result.readUp,
      result.readThroughFolder,
      result.readThroughFile,
      result.listThroughFolder,
      result.writeUp,
      result.writeThroughFolder,
      result.writeThroughDangling,
    ]) {
      expect(refusal).toContain("leads outside");
    }
    expect(result.readAbsolute).toContain("relative to");
    expect(NodeFS.readdirSync(outside)).toEqual(["secret.txt"]);
    expect(result.alias.contents).toBe("in\n");
  });

  it(
    "lets a person below full access reach only projects and worktrees, and an agent read only its own thread's folder",
    SLOW,
    async () => {
      const own = repository(at("configs-own"));
      const other = repository(at("configs-other"));
      NodeFS.mkdirSync(at("loose"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const thread = yield* invoke<{ threadId: string; worktreePath: string | null }>(
            "threads.create",
            { folder: own, modelSelection: scripted, accessMode: "auto-accept-edits" },
          );
          const { project } = yield* invoke<{ project: Project }>("projects.add", {
            folder: other,
          });
          const person = { who: "person", level: "auto-accept-edits" } as const;
          const agent = {
            who: "agent",
            level: "auto-accept-edits",
            thread: thread.threadId,
          } as const;
          const readOnly = { who: "person", level: "read-only" } as const;
          const readOnlyAgent = { ...agent, level: "read-only" } as const;
          const readme = { relativePath: "README.md" };
          return {
            worktree: thread.worktreePath!,
            editScripts: yield* why(
              invokeAs(person, "projects.update", { projectId: project.id, scripts: [] }),
            ),
            editFolders: yield* why(
              invokeAs(person, "projects.update", {
                projectId: project.id,
                addedFolders: [{ name: "Extra", path: at("loose") }],
              }),
            ),
            personInProject: yield* invokeAs<Read>(person, "projects.readFile", {
              cwd: other,
              ...readme,
            }),
            personLoose: yield* why(invokeAs(person, "projects.listEntries", { cwd: at("loose") })),
            agentOwn: yield* invokeAs<Read>(agent, "projects.readFile", {
              cwd: thread.worktreePath!,
              ...readme,
            }),
            agentWrites: yield* why(
              invokeAs(agent, "projects.writeFile", {
                cwd: thread.worktreePath!,
                relativePath: "notes.md",
                contents: "mine\n",
              }),
            ),
            agentOther: yield* why(invokeAs(agent, "projects.readFile", { cwd: other, ...readme })),
            agentProjectFolder: yield* why(
              invokeAs(agent, "projects.searchEntries", { cwd: own, query: "read" }),
            ),
            readOnly: {
              reads: yield* invokeAs<Read>(readOnly, "projects.readFile", {
                cwd: other,
                ...readme,
              }),
              lists: yield* invokeAs<Entries>(readOnly, "projects.listEntries", { cwd: other }),
              searches: yield* invokeAs<Entries>(readOnly, "projects.searchEntries", {
                cwd: other,
                query: "readme",
              }),
              writes: yield* why(
                invokeAs(readOnly, "projects.writeFile", {
                  cwd: other,
                  relativePath: "notes.md",
                  contents: "mine\n",
                }),
              ),
            },
            readOnlyAgent: {
              own: yield* invokeAs<Read>(readOnlyAgent, "projects.readFile", {
                cwd: thread.worktreePath!,
                ...readme,
              }),
              other: yield* why(invokeAs(readOnlyAgent, "projects.listEntries", { cwd: other })),
            },
          };
        }),
      );
      expect(result.editScripts).toContain("full-access");
      expect(result.editFolders).toContain("full-access");
      expect(result.personInProject.contents).toBe("# repo\n");
      expect(result.personLoose).toContain("not a project folder");
      expect(result.agentOwn.contents).toBe("# repo\n");
      expect(result.agentWrites).toContain("not available to agents");
      expect(NodeFS.existsSync(NodePath.join(result.worktree, "notes.md"))).toBe(false);
      expect(result.agentOther).toContain("its own thread's folder");
      expect(result.agentProjectFolder).toContain("its own thread's folder");
      expect(result.readOnly.reads.contents).toBe("# repo\n");
      expect(result.readOnly.lists.entries).toContainEqual({ path: "README.md", kind: "file" });
      expect(result.readOnly.searches.entries).toEqual([{ path: "README.md", kind: "file" }]);
      expect(result.readOnly.writes).toContain("needs the auto-accept-edits level");
      expect(NodeFS.existsSync(NodePath.join(other, "notes.md"))).toBe(false);
      expect(result.readOnlyAgent.own.contents).toBe("# repo\n");
      expect(result.readOnlyAgent.other).toContain("its own thread's folder");
    },
  );
});

describe("a project folder that holds the kernel's home", () => {
  it(
    "keeps the home's files from every caller below full access, and leaves it out of lists and search",
    SLOW,
    async () => {
      const scratch = NodePath.dirname(kernel.home);
      const folder = NodeFS.mkdtempSync(NodePath.join(scratch, "configs-"));
      NodeFS.writeFileSync(NodePath.join(folder, "notes.md"), "# configs\n");
      const inner = await start(`${NodePath.basename(folder)}/home-`);
      try {
        const home = NodePath.basename(inner.home);
        const manifest = `${home}/spaces/default/extensions/scripted/extension.json`;
        const readOnly = { who: "person", level: "read-only" } as const;
        const result = await inner.run(
          Effect.gen(function* () {
            yield* invoke("projects.add", { folder });
            return {
              reads: yield* why(
                invokeAs(readOnly, "projects.readFile", { cwd: folder, relativePath: manifest }),
              ),
              listsInside: yield* why(
                invokeAs(readOnly, "projects.listEntries", { cwd: folder, directoryPath: home }),
              ),
              searchesInside: yield* why(
                invokeAs(readOnly, "projects.searchEntries", {
                  cwd: inner.home,
                  query: "extension",
                }),
              ),
              lists: yield* invokeAs<Entries>(readOnly, "projects.listEntries", { cwd: folder }),
              searches: yield* invokeAs<Entries>(readOnly, "projects.searchEntries", {
                cwd: folder,
                query: "",
              }),
              writes: yield* why(
                invokeAs({ who: "person", level: "auto" }, "projects.writeFile", {
                  cwd: folder,
                  relativePath: `${home}/notes.md`,
                  contents: "mine\n",
                }),
              ),
              personReads: yield* invoke<Read>("projects.readFile", {
                cwd: folder,
                relativePath: manifest,
              }),
              personLists: yield* invoke<Entries>("projects.listEntries", { cwd: folder }),
            };
          }),
        );
        expect(result.reads).toContain("inside Unblock's home");
        expect(result.listsInside).toContain("inside Unblock's home");
        expect(result.searchesInside).toContain("inside Unblock's home");
        expect(result.lists.entries).toEqual([{ path: "notes.md", kind: "file" }]);
        expect(result.searches.entries).toEqual([{ path: "notes.md", kind: "file" }]);
        expect(result.writes).toContain("inside Unblock's home");
        expect(NodeFS.existsSync(NodePath.join(inner.home, "notes.md"))).toBe(false);
        expect(result.personReads.contents).toContain('"name"');
        expect(result.personLists.entries).toContainEqual({ path: home, kind: "directory" });
      } finally {
        await inner.stop();
        NodeFS.rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});

const writeConfig = (cwd: string, relativePath: string) =>
  why(invoke("projects.writeFile", { cwd, relativePath, contents: "[core]\n" }));

describe("a repository's .git folder", () => {
  it(
    "is written by no one, through a path or a symbolic link, and read by a person but not a thread's agent",
    SLOW,
    async () => {
      const own = repository(at("unblock-git"));
      const result = await kernel.run(
        Effect.gen(function* () {
          const thread = yield* invoke<{ threadId: string; worktreePath: string }>(
            "threads.create",
            { folder: own, modelSelection: scripted, accessMode: "full-access" },
          );
          const worktree = thread.worktreePath;
          NodeFS.symlinkSync(NodePath.join(own, ".git", "config"), NodePath.join(own, "config"));
          const agent = { who: "agent", level: "full-access", thread: thread.threadId } as const;
          return {
            config: yield* writeConfig(own, ".git/config"),
            hook: yield* writeConfig(own, ".git/hooks/pre-commit"),
            fromInside: yield* writeConfig(NodePath.join(own, ".git"), "config"),
            throughLink: yield* writeConfig(own, "config"),
            worktreeFile: yield* writeConfig(worktree, ".git"),
            personReads: yield* invoke<Read>("projects.readFile", {
              cwd: own,
              relativePath: ".git/HEAD",
            }),
            agentReads: yield* why(
              invokeAs(agent, "projects.readFile", { cwd: worktree, relativePath: ".git" }),
            ),
            agentLists: yield* why(
              invokeAs(agent, "projects.listEntries", { cwd: worktree, directoryPath: ".git" }),
            ),
          };
        }),
      );
      for (const refusal of [
        result.config,
        result.hook,
        result.fromInside,
        result.throughLink,
        result.worktreeFile,
      ]) {
        expect(refusal).toContain("inside a repository's .git");
      }
      expect(NodeFS.readFileSync(NodePath.join(own, ".git", "config"), "utf8")).not.toBe(
        "[core]\n",
      );
      expect(NodeFS.existsSync(NodePath.join(own, ".git", "hooks", "pre-commit"))).toBe(false);
      expect(result.personReads.contents).toMatch(/^ref: /);
      expect(result.agentReads).toContain("inside a repository's .git");
      expect(result.agentLists).toContain("inside a repository's .git");
    },
  );
});

/** A new key paired as a link below full access, through a link code redeemed over the channel. */
const linkAs = (name: string, level = "auto-accept-edits") =>
  Effect.gen(function* () {
    yield* invoke("settings.set", {
      id: "machines.listen",
      value: { enabled: true, host: "127.0.0.1", port: 0 },
    });
    const { listen } = yield* invoke<{ listen: { url?: string } }>("machines.status", {});
    const { code } = yield* invoke<{ code: string }>("machines.pair", {
      kind: "link",
      level,
    });
    const key = yield* Effect.orDie(Identity.load(at("links", `${name}.key`)));
    const linked = yield* Effect.orDie(
      Remote.connect({
        url: listen.url ?? "",
        key,
        pin: { _tag: "Code", fingerprint: code.split("-")[1] ?? "" },
        open: { _tag: "Redeem", code, name },
      }),
    );
    const client = Context.get(linked.client, KernelClient.KernelClient);
    return <A>(id: string, input: object) =>
      // The command's output Schema decided this shape on the kernel's side.
      client["command.invoke"]({ id, input }) as Effect.Effect<
        A,
        Effect.Error<ReturnType<(typeof client)["command.invoke"]>>
      >;
  });

describe("a project's files from a link below full access", () => {
  it(
    "reads only in the threads that link started, at any level, not in threads.linkFolders, and writes nowhere",
    SLOW,
    async () => {
      const listed = at("linked");
      const repo = repository(NodePath.join(listed, "monodrive"));
      const elsewhere = repository(at("fsearch-own"));
      const readme = { relativePath: "README.md" };
      const result = await kernel.run(
        Effect.gen(function* () {
          yield* invoke("settings.set", { id: "threads.linkFolders", value: [listed] });
          const local = yield* invoke<{ worktreePath: string }>("threads.create", {
            folder: elsewhere,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const call = yield* linkAs("monodrive");
          const started = yield* call<{ worktreePath: string }>("threads.create", {
            folder: repo,
            modelSelection: scripted,
            accessMode: "auto-accept-edits",
          });
          const reader = yield* linkAs("vorea", "read-only");
          return {
            readOnlyLink: yield* why(
              reader("projects.readFile", { cwd: started.worktreePath, ...readme }),
            ),
            listedFolder: yield* why(call("projects.readFile", { cwd: repo, ...readme })),
            ownThread: yield* call<Entries>("projects.searchEntries", {
              cwd: started.worktreePath,
              query: "readme",
            }),
            otherProject: yield* why(call("projects.readFile", { cwd: elsewhere, ...readme })),
            otherThread: yield* why(call("projects.listEntries", { cwd: local.worktreePath })),
            writes: yield* why(
              call("projects.writeFile", {
                cwd: started.worktreePath,
                relativePath: "x.md",
                contents: "x",
              }),
            ),
          };
        }),
      );
      expect(result.readOnlyLink).toContain("vorea's link reads files only");
      expect(result.listedFolder).toContain("monodrive's link reads files only");
      expect(result.ownThread.entries).toEqual([{ path: "README.md", kind: "file" }]);
      expect(result.otherProject).toContain("monodrive's link reads files only");
      expect(result.otherThread).toContain("monodrive's link reads files only");
      expect(result.writes).toContain("projects.writeFile is not available");
    },
  );
});
