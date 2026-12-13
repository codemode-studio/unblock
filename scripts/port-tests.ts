import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

interface PortManifest {
  files: { local: string }[];
  standins?: { local: string }[];
}

const root = path.join(import.meta.dirname, "..");

const git = (args: string[]) => {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 26 });
  return result.status === 0 ? result.stdout : undefined;
};

const findBase = () => {
  const given = process.env.PORT_TESTS_BASE;
  if (given !== undefined && given !== "") return { ref: given, from: "the given base" };
  const mergeBase = git(["merge-base", "origin/main", "HEAD"])?.trim();
  return mergeBase === undefined ? undefined : { ref: mergeBase, from: "origin/main" };
};

const portedPaths = () =>
  new Set(
    fs.globSync("packages/*/port.json", { cwd: root }).flatMap((file) => {
      const manifest: PortManifest = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
      const dir = path.posix.dirname(file);
      return [...manifest.files, ...(manifest.standins ?? [])].map((entry) =>
        path.posix.join(dir, entry.local),
      );
    }),
  );

const isPortChange = (ported: Set<string>) => (file: string) =>
  /^packages\/[^/]+\/port\.json$/.test(file) ||
  /^packages\/[^/]+\/patches\//.test(file) ||
  ported.has(file);

const decide = () => {
  const base = findBase();
  const commit =
    base === undefined
      ? undefined
      : git(["rev-parse", "--verify", "--quiet", `${base.ref}^{commit}`]);
  if (base === undefined || commit === undefined) {
    return {
      run: true,
      why: `no base to compare with${base === undefined ? "" : ` (${base.ref})`}`,
    };
  }
  const short = commit.trim().slice(0, 12);
  const tracked = git(["diff", "--name-only", "--no-renames", "-z", commit.trim(), "--"]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (tracked === undefined || untracked === undefined) {
    return { run: true, why: `could not list the changes since ${short}` };
  }
  const changed = [...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean);
  const portChanges = changed.filter(isPortChange(portedPaths()));
  if (portChanges.length === 0) {
    return { run: false, why: `nothing ported changed since ${short} (${base.from})` };
  }
  const more = portChanges.length > 1 ? ` and ${portChanges.length - 1} more` : "";
  return { run: true, why: `${portChanges[0]}${more} changed since ${short} (${base.from})` };
};

const decision = decide();
console.log(`Port-only tests ${decision.run ? "run" : "skipped"}: ${decision.why}.`);
if (decision.run) {
  const result = spawnSync("vp", ["run", "test:port"], { cwd: root, stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}
