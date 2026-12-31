import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it } from "vite-plus/test";

import { launchLockPath, spaceLockPath, tryAcquireExclusive } from "../apps/cli/src/file-lock.ts";
import { compileCache } from "../apps/cli/src/home-pure.ts";
import { type Ran, switchVersion } from "./switch.ts";

const SCRATCH = path.join(import.meta.dirname, "../.scratch/tmp");
const THREADS = "data/threads/userdata/statev2.sqlite";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

const answer = (ran: Partial<Ran>): Ran => ({
  pid: 1,
  output: [],
  stdout: "",
  stderr: "",
  status: 0,
  signal: null,
  ...ran,
});

/** Kernels that only answer the commands a switch gives them, over a real home. */
const world = (starting: (version: string, space: string) => Partial<Ran> | void) => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const home = fs.mkdtempSync(path.join(SCRATCH, "switch-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const running = new Map<string, string>();
  let version = "old";
  const file = (space: string, name: string) => path.join(home, "spaces", space, name);
  const write = (space: string, name: string, note: string) => {
    fs.mkdirSync(path.dirname(file(space, name)), { recursive: true });
    const db = new DatabaseSync(file(space, name));
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS notes (note TEXT)");
    db.prepare("INSERT INTO notes VALUES (?)").run(note);
    db.close();
  };
  const notes = (space: string, name: string) => {
    const db = new DatabaseSync(file(space, name), { readOnly: true });
    const all = db.prepare("SELECT note FROM notes").all();
    db.close();
    return all.map(({ note }) => note);
  };
  const un = (command = "", ...args: ReadonlyArray<string>) => {
    const space = args.at(-1) ?? "";
    if (command === "status") {
      if (!running.has(space)) return answer({ status: 3 });
      return answer({
        stdout: JSON.stringify({ extensions: { active: ["threads"], failed: [] } }),
      });
    }
    if (command === "stop") {
      running.delete(space);
      return answer({});
    }
    const ran = starting(version, space);
    if (ran?.status) return answer(ran);
    running.set(space, version);
    return answer({ stdout: JSON.stringify({ pid: 2 ** 30 }), ...ran });
  };
  return {
    home,
    file,
    write,
    notes,
    running,
    versions: {
      home,
      un,
      space: undefined,
      point: () => {
        version = "new";
      },
      back: () => {
        version = "old";
      },
    },
  };
};

it("puts every running space’s data back, and removes what only one version made", async () => {
  const { write, notes, file, running, versions, home } = world((version, space) => {
    if (version === "old") return;
    write(space, "data.db", "new");
    write(space, THREADS, "new");
    return space === "two" ? { status: 1, stderr: "broken" } : undefined;
  });
  write("one", "data.db", "old");
  write("one", THREADS, "old");
  write("two", "data.db", "old");
  write("stopped", "data.db", "old");
  running.set("one", "old").set("two", "old");
  fs.mkdirSync(compileCache(home), { recursive: true });

  expect(await switchVersion(versions)).toEqual({ reason: "broken", recovered: true });
  expect(fs.existsSync(compileCache(home))).toBe(false);
  expect(Object.fromEntries(running)).toEqual({ one: "old", two: "old" });
  expect(notes("one", "data.db")).toEqual(["old"]);
  expect(notes("one", THREADS)).toEqual(["old"]);
  expect(notes("two", "data.db")).toEqual(["old"]);
  expect(fs.existsSync(file("two", THREADS))).toBe(false);
  expect(fs.existsSync(path.join(home, "before-update"))).toBe(false);
});

it("keeps the old data for a downgrade when the version before is gone", async () => {
  const { write, notes, running, versions, home } = world((_version, space) => {
    write(space, "data.db", "new");
    return { status: 1, stderr: "broken" };
  });
  write("one", "data.db", "old");
  running.set("one", "old");
  const { back: _gone, ...packaged } = versions;

  expect(await switchVersion(packaged)).toEqual({ reason: "broken", recovered: false });
  expect(running.size).toBe(0);
  expect(notes("one", "data.db")).toEqual(["old"]);
  expect(fs.existsSync(path.join(home, "before-update"))).toBe(false);
});

it("lets nobody open a space while versions change", async () => {
  const seen: Array<unknown> = [];
  const { write, running, versions, home } = world(() => {
    for (const file of [
      launchLockPath(home, "one"),
      launchLockPath(home, "stopped"),
      spaceLockPath(home, "stopped"),
    ]) {
      const lock = tryAcquireExclusive(file);
      seen.push(lock);
      if (lock !== "busy") lock.close();
    }
  });
  write("one", "data.db", "old");
  write("stopped", "data.db", "old");
  running.set("one", "old");
  expect(await switchVersion(versions)).toBeUndefined();
  expect(seen).toEqual(["busy", "busy", "busy"]);
});

it(
  "ends a new kernel that won’t stop before it puts the data back",
  { timeout: 40_000 },
  async () => {
    const { home, write, notes, running, versions } = world((version) =>
      version === "new" ? { stdout: JSON.stringify({ pid: stuck.pid }) } : undefined,
    );
    write("one", "data.db", "old");
    running.set("one", "old");
    const go = path.join(home, "go");
    const stuck = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs");
     fs.watch(${JSON.stringify(home)}, () => { if (!fs.existsSync(${JSON.stringify(go)}) || globalThis.db) return;
       globalThis.db = new DatabaseSync(${JSON.stringify(spaceLockPath(home, "one"))}); db.exec("BEGIN EXCLUSIVE"); fs.writeFileSync(${JSON.stringify(`${go}-held`)}, ""); });
     console.log("up"); setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => stuck.kill("SIGKILL"));
    const exited = once(stuck, "exit");
    await once(stuck.stdout!, "data");
    const { un } = versions;
    const wentBack = await switchVersion({
      ...versions,
      un: (...args) => {
        const isNew = running.get("one") === "new";
        if (args[0] === "stop" && isNew) return { ...un("status"), status: 1, stderr: "hung" };
        const ran = un(...args);
        if (args[0] === "status" && isNew) {
          write("one", "data.db", "new");
          fs.writeFileSync(go, "");
          const deadline = Date.now() + 10_000;
          while (!fs.existsSync(`${go}-held`) && Date.now() < deadline);
          const failed = [{ id: "threads", state: "failed", error: "it can’t read this" }];
          return { ...ran, stdout: JSON.stringify({ extensions: { active: [], failed } }) };
        }
        return ran;
      },
    });
    expect(wentBack).toEqual({
      reason: "threads didn’t load: it can’t read this",
      recovered: true,
    });
    expect((await exited)[1]).toBe("SIGKILL");
    expect(notes("one", "data.db")).toEqual(["old"]);
  },
);

it("starts nothing on data it couldn’t put back, and keeps the copy, also through the next update", async () => {
  let blocked = true;
  const { home, write, file, running, versions } = world((version) => {
    if (version === "old" || !blocked) return;
    fs.rmSync(file("one", "data.db"));
    fs.mkdirSync(path.join(file("one", "data.db"), "in the way"), { recursive: true });
    return { status: 1, stderr: "broken" };
  });
  write("one", "data.db", "old");
  running.set("one", "old");
  const wentBack = await switchVersion(versions);
  expect(wentBack?.recovered).toBe(false);
  expect(wentBack?.reason).toContain(`It is in ${path.join(home, "before-update")}.`);
  expect(running.size).toBe(0);

  blocked = false;
  fs.rmSync(file("one", "data.db"), { recursive: true });
  write("one", "data.db", "later");
  await switchVersion(versions);
  const [kept] = fs.readdirSync(home).filter((name) => name.startsWith("before-update-"));
  expect(fs.existsSync(path.join(home, kept!, "one/data.db"))).toBe(true);
});
