import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { check, lock } from "./machine-lock.ts";

const STALE = 60_000;

let folder = "";
let file = "";

beforeEach(async () => {
  folder = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "un-lock-"));
  file = NodePath.join(folder, "claude");
});
afterEach(() => NodeFSP.rm(folder, { recursive: true, force: true }));

const take = () =>
  lock(file, { stale: STALE, update: STALE, onCompromised: () => undefined }).catch(
    (cause: { readonly code?: string }) => cause.code,
  );

const goStale = () => {
  const then = new Date(Date.now() - STALE * 2);
  NodeFS.utimesSync(`${file}.lock`, then, then);
};

describe("a machine lock", () => {
  it("keeps others out until it is given back", async () => {
    const release = await take();
    expect(await take()).toBe("ELOCKED");
    expect(await check(file, { stale: STALE })).toBe(true);

    if (typeof release === "function") await release();
    expect(await check(file, { stale: STALE })).toBe(false);
    expect(await take()).toBeTypeOf("function");
  });

  it("passes on from a process that died, which cannot take it back from the new holder", async () => {
    const dead = await take();
    goStale();
    expect(await check(file, { stale: STALE })).toBe(false);
    expect(await take()).toBeTypeOf("function");

    if (typeof dead === "function") await dead();
    expect(await check(file, { stale: STALE })).toBe(true);
  });
});
