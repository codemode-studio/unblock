import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { changedSince, cliTests, DESKTOP_FILES, touches } from "./affected.ts";

const test = (name: string) => `apps/cli/test/${name}.test.ts`;

describe("what a change affects", () => {
  let root: string;
  let base: string;

  const write = (files: Readonly<Record<string, string>>) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  };
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const commit = (files: Readonly<Record<string, string>>) => {
    write(files);
    git("add", "--all");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "x");
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "affected-"));
    git("init", "--quiet");
    commit({
      [test("kernel")]: "",
      [test("inbox")]: "",
      [test("snooze")]: `run("inbox.snooze")`,
      "extensions/inbox/src/main.ts": `Command.make("inbox.snooze")`,
    });
    commit({
      [test("inbox")]: "1",
      "extensions/inbox/src/main.ts": `Command.make("inbox.snooze") `,
    });
    base = git("rev-parse", "HEAD");
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("runs no kernel for a view, and compiles the desktop app that embeds it", () => {
    write({ "extensions/inbox/views/list.js": "" });
    const changed = changedSince(root, base);
    expect(changed).toEqual(["extensions/inbox/views/list.js"]);
    expect(cliTests(root, base, changed, 6)).toEqual([]);
    expect(touches(changed, DESKTOP_FILES)).toBe(true);
  });

  it("runs the tests that changed with a server file, and those of a command it renames", () => {
    write({ "extensions/inbox/src/main.ts": `Command.make("inbox.sleep")` });
    const changed = changedSince(root, base, ["extensions/inbox/src"]);
    expect(cliTests(root, base, changed, 2).toSorted()).toEqual([test("inbox"), test("snooze")]);
    expect(touches(changed, DESKTOP_FILES)).toBe(false);
  });

  it("starts a kernel for a server file no test is known for", () => {
    write({ "packages/kernel/src/new.ts": "" });
    expect(cliTests(root, base, ["packages/kernel/src/new.ts"], 6)).toEqual([test("kernel")]);
  });
});

it("runs the tests of every package that has some", () => {
  const cwd = path.join(import.meta.dirname, "..");
  const silent = fs
    .globSync("{apps,packages,extensions}/*/package.json", { cwd })
    .filter((file) => {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(cwd, file), "utf8"));
      return (
        scripts?.test === undefined &&
        !fs.existsSync(path.join(cwd, path.dirname(file), "vite.config.ts")) &&
        fs.globSync(`${path.dirname(file)}/{src,test}/**/*.test.ts`, { cwd }).length > 0
      );
    });
  expect(silent).toEqual([]);
});
