import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

import * as S from "effect/Schema";

import { GIT_ENV, SCRATCH } from "./git-isolation.ts";

const root = path.dirname(import.meta.dirname);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const launch = S.decodeUnknownSync(
  S.Struct({ socket: S.NonEmptyString, env: S.Record(S.String, S.String) }),
);
const scriptedTurn = S.decodeUnknownSync(
  S.Struct({
    turn: S.Number,
    threadId: S.String,
    runId: S.String,
    text: S.String,
    cwd: S.String,
    instanceId: S.String,
    model: S.String,
    accessMode: S.String,
    attachments: S.Array(
      S.Struct({ name: S.String, sizeBytes: S.Number, sha256: S.NullOr(S.String) }),
    ),
  }),
);
const agentShell = S.decodeUnknownSync(S.Struct({ environment: S.Record(S.String, S.String) }));

export const verification = (prefix: string) => {
  const name = prefix + "-" + randomUUID().slice(0, 8);
  const folder = path.join(SCRATCH, "tmp", name);
  const home = path.join(folder, "home");
  const repo = path.join(folder, "repo");
  const evidence = path.join(SCRATCH, "proof", name + ".json");
  const revision = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain") !== "";
  const steps: Array<{ action: string; result: unknown }> = [];
  const checks: string[] = [];
  const passed = (check: string) => {
    checks.push(check);
    console.log("PASS", check);
  };

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(UNBLOCK_|GIT_|GH_|GITHUB_)/.test(key)) delete env[key];
  }
  Object.assign(env, GIT_ENV, {
    GIT_ALLOW_PROTOCOL: "file",
    HOME: folder,
    XDG_CONFIG_HOME: path.join(folder, ".config"),
    UNBLOCK_HOME: home,
  });
  const execute = async (file: string, args: string[], more: Record<string, string> = {}) => {
    const { stdout } = await promisify(execFile)(process.execPath, [file, ...args], {
      cwd: root,
      env: { ...env, ...more },
      timeout: 60_000,
    });
    return stdout.trim();
  };
  const scratch = (...args: string[]) => execute("scripts/scratch.ts", args);
  const un = async (...args: string[]) => {
    const output = await execute("apps/cli/src/main.ts", args);
    const result: unknown = output.startsWith("{") ? JSON.parse(output) : output;
    steps.push({ action: "un " + args.join(" "), result });
    return result;
  };
  const run = (id: string, input: object = {}) => un("run", id, "--input", JSON.stringify(input));
  const nextTurn = async (threadId?: string) => {
    const args = ["run", "scripted.next-turn", "--input", JSON.stringify({ threadId })];
    const answer: unknown = JSON.parse(await execute("apps/cli/src/main.ts", args));
    const turn = scriptedTurn(answer);
    steps.push({ action: "scripted.next-turn (selected fields)", result: turn });
    const { environment } = agentShell(answer);
    /** Runs a command as this turn's agent, with its thread's credential. */
    const asAgent = async (id: string, input: object = {}): Promise<unknown> =>
      JSON.parse(
        await execute(
          "apps/cli/src/main.ts",
          ["run", id, "--input", JSON.stringify(input)],
          environment,
        ),
      );
    return { ...turn, run: asAgent };
  };
  const status = async (...required: string[]) => {
    const state = S.decodeUnknownSync(
      S.Struct({ pid: S.Number, extensions: S.Struct({ active: S.Array(S.String) }) }),
    )(await un("status", "--json"));
    for (const id of ["projects", "threads", "scripted", ...required]) {
      assert.ok(state.extensions.active.includes(id), id + " failed to load");
    }
    return state.pid;
  };

  const verify = async (
    check: (socket: string) => Promise<void>,
    extra?: () => object,
    /** Bare repositories that Git reaches by an address, as `<url>=<folder>`. */
    remotes: ReadonlyArray<string> = [],
  ) => {
    fs.mkdirSync(path.dirname(evidence), { recursive: true });
    assert.ok(!fs.existsSync(folder));
    let complete = false;
    try {
      const kernel = launch(
        JSON.parse(
          await scratch(
            "up",
            name,
            "--scripted",
            "--fake-agents",
            "--repo",
            ...remotes.flatMap((remote) => ["--remote", remote]),
          ),
        ),
      );
      assert.equal(kernel.env.UNBLOCK_HOME, home);
      Object.assign(env, kernel.env);
      await check(kernel.socket);
      complete = true;
    } finally {
      try {
        if (fs.existsSync(path.join(folder, "scratch.json"))) await scratch("down", name);
        assert.ok(!fs.existsSync(folder));
        passed("Scratch kernel and checkout removed");
      } finally {
        const report = {
          revision,
          dirty:
            dirty || git("rev-parse", "HEAD") !== revision || git("status", "--porcelain") !== "",
          at: new Date().toISOString(),
          node: process.version,
          complete: complete && !fs.existsSync(folder),
          checks,
          steps,
          ...extra?.(),
        };
        fs.writeFileSync(evidence, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
        console.log("Evidence", evidence);
      }
    }
  };
  return { verify, name, home, repo, env, scratch, status, run, un, nextTurn, steps, passed };
};
