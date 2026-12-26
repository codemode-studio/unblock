import * as fs from "node:fs";
import * as path from "node:path";

import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { apps } from "./copies.ts";

let folder: string;
beforeEach(() => {
  const scratch = path.join(import.meta.dirname, "../.scratch/tmp");
  fs.mkdirSync(scratch, { recursive: true });
  folder = fs.mkdtempSync(path.join(scratch, "copies-"));
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

const made = (at: string, version: string) => {
  const tree = path.join(at, "Contents/Resources/app");
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, "release.json"), JSON.stringify({ version }));
  return tree;
};

const versionAt = (tree: string) => {
  const file = path.join(tree, "release.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : undefined;
};

/** An app in use at 1 and a 2 beside it, each saying which it is. */
const world = () => {
  const app = path.join(folder, "Applications", "Unblock.app");
  const copies = apps(path.join(folder, "Unblock"), app);
  made(app, "1");
  copies.keep(made(path.join(folder, "staging", "Unblock.app"), "2"), "2");
  const seen = () => ({
    inUse: versionAt(copies.current),
    one: versionAt(copies.treeOf("1")),
    two: versionAt(copies.treeOf("2")),
  });
  return { app, copies, seen };
};

it("replaces the whole app, keeps the one before outside it and brings it back", () => {
  const { copies, seen } = world();
  copies.use("2");
  expect(seen()).toEqual({ inUse: "2", one: "1", two: undefined });
  copies.use("1");
  copies.use("1");
  expect(seen()).toEqual({ inUse: "1", one: undefined, two: "2" });
});

it("updates after a person put the version before back by hand", () => {
  const { app, copies, seen } = world();
  copies.use("2");
  fs.rmSync(app, { recursive: true });
  fs.cpSync(path.join(folder, "Unblock/versions/1/Unblock.app"), app, { recursive: true });
  copies.keep(made(path.join(folder, "staging", "Unblock.app"), "2"), "2");
  copies.use("2");
  expect(seen()).toEqual({ inUse: "2", one: "1", two: undefined });
});

it("doesn’t claim to be back when the version before is gone", () => {
  const { copies, seen } = world();
  copies.use("2");
  fs.rmSync(path.join(folder, "Unblock/versions/1"), { recursive: true });
  expect(() => copies.use("1")).toThrow("no longer in");
  expect(seen().inUse).toBe("2");
});

it("leaves the app where it was when it can’t be replaced", () => {
  const { app, copies, seen } = world();
  fs.chmodSync(path.dirname(app), 0o500);
  try {
    expect(() => copies.use("2")).toThrow();
    expect(copies.stuck()).toContain("can’t change");
  } finally {
    fs.chmodSync(path.dirname(app), 0o700);
  }
  expect(seen()).toEqual({ inUse: "1", one: undefined, two: "2" });
});

it("never replaces the copy it keeps to go back to with itself", () => {
  const { copies, seen } = world();
  copies.use("2");
  const kept = path.join(folder, "Unblock/versions/1/Unblock.app");
  const link = path.join(folder, "link");
  fs.symlinkSync(path.join(folder, "Unblock"), link);
  const opened = apps(link, kept);
  copies.keep(made(path.join(folder, "staging", "Unblock.app"), "3"), "3");
  expect(opened.stuck()).toContain("Drag it to Applications");
  expect(() => opened.use("3")).toThrow("Drag it to Applications");
  expect(seen()).toEqual({ inUse: "2", one: "1", two: undefined });
});

it("says to leave the disk image before it updates", () => {
  expect(apps(folder, "/Volumes/Unblock/Unblock.app").stuck()).toContain("Drag it to Applications");
  expect(world().copies.stuck()).toBeUndefined();
});
