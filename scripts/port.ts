import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

interface Entry {
  upstream: string;
  local: string;
  commit: string;
  patch?: string;
}

interface Rename {
  from: string;
  to: string;
}

interface Manifest {
  upstream: { name: string; url: string; notice: string; license: string; clone: string };
  specifiers: Record<string, string>;
  renames?: Rename[];
  files: Entry[];
  standins?: Omit<Entry, "patch">[];
  portOnly?: string[];
}

interface Loaded {
  file: string;
  dir: string;
  manifest: Manifest;
}

class PortError extends Error {}

const USAGE = `Usage: vp run port <command>
  add <upstream path>... [--to <local dir>] [--at <commit>]
                                              copy, transform and record files at <commit> (default: the clone's HEAD;
                                              data files are copied unchanged)
  verify                                      check every ported file against upstream, that stand-ins exist, and
                                              that "portOnly" names only ported tests
  status --against <commit>                   list ported files and stand-in sources that changed upstream since their commit
  update <file>... --to <commit>              re-copy files at a newer commit and re-apply their patches; for a
                                              stand-in, only record that it was reviewed against <commit>
  remove <file>...                            delete ported files or stand-ins with their entries and patches
  patch <file> --reason <text>                record the file's difference from upstream as its patch
  fetch                                       fetch each upstream at the commits its files record, where no clone is yet
Options: --clone <path> (or PORT_CLONE) points at the upstream clone. Without either, verify looks
in the main checkout too and fails when there is none, unless --skip-missing-clone
(or PORT_SKIP_MISSING_CLONE=1) says to skip. PORT_REFS names a folder that holds every clone.`;

const root = process.cwd();
const MANIFEST = "port.json";
const COMMIT = /^[0-9a-f]{40}$/;
const PACKAGE_GROUPS = ["apps", "packages", "extensions"];

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    to: { type: "string" },
    at: { type: "string" },
    clone: { type: "string" },
    against: { type: "string" },
    reason: { type: "string" },
    "skip-missing-clone": { type: "boolean" },
  },
});

const rel = (file: string) => path.relative(root, file).split(path.sep).join("/");
const read = (file: string) => fs.readFileSync(file, "utf8");
const localPath = (l: Loaded, e: { local: string }) => path.join(l.dir, e.local);
const patchPath = (l: Loaded, e: Entry) => path.join(l.dir, "patches", `${e.local}.patch`);
const isBarrel = (e: Entry) => e.upstream.endsWith("/index.ts");
const isSource = (e: Entry) => /\.[cm]?[jt]sx?$/.test(e.upstream);
const isTest = (local: string) => /\.test\.[cm]?[jt]sx?$/.test(local);

/** The main checkout, when this is one of its Git worktrees. */
const mainCheckout = () => {
  const common = spawnSync(
    "git",
    ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  );
  return common.status === 0 ? path.dirname(common.stdout.trim()) : undefined;
};

const cloneOf = (m: Manifest) => {
  const chosen = flags.clone ?? process.env.PORT_CLONE;
  if (chosen !== undefined) return path.resolve(root, chosen);
  const refs = process.env.PORT_REFS;
  if (refs !== undefined) return path.resolve(refs, path.basename(m.upstream.clone));
  const here = path.resolve(root, m.upstream.clone);
  const main = mainCheckout();
  const there = main === undefined ? undefined : path.resolve(main, m.upstream.clone);
  return !fs.existsSync(here) && there !== undefined && fs.existsSync(there) ? there : here;
};

const git = (cwd: string, args: string[]) => {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new PortError(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
};

const resolveCommit = (clone: string, commit: string) =>
  git(clone, ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`]).trim();

const loadManifests = (): Loaded[] =>
  PACKAGE_GROUPS.flatMap((group) => {
    const groupDir = path.join(root, group);
    if (!fs.existsSync(groupDir)) return [];
    return fs
      .readdirSync(groupDir)
      .map((name) => path.join(groupDir, name, MANIFEST))
      .filter((file) => fs.existsSync(file))
      .map((file) => {
        const manifest: Manifest = JSON.parse(read(file));
        for (const e of [...manifest.files, ...(manifest.standins ?? [])]) {
          if (!COMMIT.test(e.commit)) {
            throw new PortError(
              `${rel(file)} records ${e.upstream} at ${JSON.stringify(e.commit)}, which is not a commit hash.`,
            );
          }
        }
        return { file, dir: path.dirname(file), manifest };
      });
  });

const saveManifest = (l: Loaded) => {
  l.manifest.files.sort((a, b) => (a.local < b.local ? -1 : 1));
  l.manifest.standins?.sort((a, b) => (a.local < b.local ? -1 : 1));
  l.manifest.portOnly?.sort();
  fs.writeFileSync(l.file, `${JSON.stringify(l.manifest, null, 2)}\n`);
};

const withScratchDir = <A>(use: (dir: string) => A): A => {
  const base = path.join(root, ".scratch", "tmp");
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "port-"));
  try {
    return use(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const header = (l: Loaded, upstreamPath: string, commit: string) => {
  const u = l.manifest.upstream;
  return [
    `// Ported from ${u.name} (${u.url}), ${upstreamPath}`,
    `// at commit ${commit}.`,
    `// ${u.notice}: see ${rel(path.join(l.dir, u.license))}.`,
    "",
    "",
  ].join("\n");
};

const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\n]+)\2/g;

const rewriteSpecifiers = (text: string, table: Record<string, string>, source: string) => {
  const rules = Object.entries(table).toSorted(([a], [b]) => b.length - a.length);
  const scopes = new Set(rules.map(([name]) => name.split("/")[0]));
  return text.replace(SPECIFIER, (match: string, lead: string, quote: string, spec: string) => {
    const rule = rules.find(([name]) => spec === name || spec.startsWith(`${name}/`));
    if (rule !== undefined) {
      const [name, target] = rule;
      return `${lead}${quote}${target}${spec.slice(name.length)}${quote}`;
    }
    if (scopes.has(spec.split("/")[0])) {
      throw new PortError(`${source} imports "${spec}", which no rule in "specifiers" maps.`);
    }
    return match;
  });
};

const BARREL_EXPORT = /^export .* from "(\.\/[^"]+)";?$/;

const applyRenames = (text: string, renames: Rename[] = []) =>
  renames.reduce((out, rule) => out.replace(new RegExp(rule.from, "g"), rule.to), text);

/** The file the renames give `upstreamPath` in `dir`, refused unless it is a file name in the package. */
const renamedFile = (l: Loaded, dir: string, upstreamPath: string) => {
  const name = applyRenames(path.posix.basename(upstreamPath), l.manifest.renames);
  const file = path.resolve(dir, name);
  if (/[/\\]/.test(name) || name === ".." || !file.startsWith(`${l.dir}${path.sep}`)) {
    throw new PortError(
      `The renames turn ${upstreamPath} into ${name}, which is not a file name inside ${rel(l.dir)}.`,
    );
  }
  return file;
};

const renamedLocal = (l: Loaded, e: Entry) =>
  path
    .relative(l.dir, renamedFile(l, path.dirname(localPath(l, e)), e.upstream))
    .split(path.sep)
    .join("/");

const filterBarrel = (text: string, barrel: Entry, m: Manifest) => {
  const ported = new Set(m.files.map((e) => e.upstream));
  const dir = path.posix.dirname(barrel.upstream);
  return text
    .split("\n")
    .filter((line) => {
      const target = BARREL_EXPORT.exec(line)?.[1];
      return target === undefined || ported.has(path.posix.join(dir, target));
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "\n");
};

const applyPatch = (l: Loaded, e: Entry, text: string) =>
  withScratchDir((dir) => {
    const target = path.join(dir, e.local);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    const result = spawnSync("git", ["apply", "--whitespace=nowarn", patchPath(l, e)], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    });
    if (result.status !== 0) {
      throw new PortError(
        `The patch ${rel(patchPath(l, e))} ("${e.patch}") no longer applies to ${rel(localPath(l, e))}:\n${result.stderr.trim()}`,
      );
    }
    return read(target);
  });

const build = (l: Loaded, e: Entry, commit: string) => {
  let text = git(cloneOf(l.manifest), ["show", `${commit}:${e.upstream}`]);
  if (isBarrel(e)) text = filterBarrel(text, e, l.manifest);
  const shebang = isSource(e) ? (/^#!.*\n/.exec(text)?.[0] ?? "") : "";
  const transformed = isSource(e)
    ? shebang +
      header(l, e.upstream, commit) +
      applyRenames(
        rewriteSpecifiers(text.slice(shebang.length), l.manifest.specifiers, e.upstream),
        l.manifest.renames,
      )
    : text;
  return e.patch === undefined ? transformed : applyPatch(l, e, transformed);
};

const findEntry = (loaded: Loaded[], arg: string) => {
  const local = rel(path.resolve(root, arg));
  for (const l of loaded) {
    const matches = (f: Entry) => rel(localPath(l, f)) === local || f.upstream === arg;
    const e = l.manifest.files.find(matches);
    if (e !== undefined) return { l, e, standin: false };
    const s: Entry | undefined = l.manifest.standins?.find(matches);
    if (s !== undefined) return { l, e: s, standin: true };
  }
  throw new PortError(`${arg} is not in any ${MANIFEST}.`);
};

const manifestFor = (loaded: Loaded[], dir: string) => {
  const l = loaded.find((m) => dir === m.dir || dir.startsWith(`${m.dir}${path.sep}`));
  if (l === undefined) {
    throw new PortError(
      `No ${MANIFEST} at or above ${rel(dir)}. Create one beside the package's package.json, copying "upstream" and "specifiers" from an existing ${MANIFEST}.`,
    );
  }
  return l;
};

const inferDir = (loaded: Loaded[], upstreamPath: string) => {
  const upstreamDir = path.posix.dirname(upstreamPath);
  for (const l of loaded) {
    const sibling = l.manifest.files.find((e) => path.posix.dirname(e.upstream) === upstreamDir);
    if (sibling !== undefined) return path.dirname(localPath(l, sibling));
  }
  throw new PortError(`Nothing from ${upstreamDir} is ported yet. Pass --to <local dir>.`);
};

const add = (paths: string[]) => {
  if (paths.length === 0) throw new PortError(USAGE);
  const loaded = loadManifests();
  const added: { l: Loaded; e: Entry }[] = [];
  for (const upstreamPath of paths) {
    for (const l of loaded) {
      const existing = l.manifest.files.find((e) => e.upstream === upstreamPath);
      if (existing !== undefined) {
        throw new PortError(
          `${upstreamPath} is already ported as ${rel(localPath(l, existing))}. Use update.`,
        );
      }
    }
    const dir =
      flags.to === undefined ? inferDir(loaded, upstreamPath) : path.resolve(root, flags.to);
    const l = manifestFor(loaded, dir);
    const local = path.relative(l.dir, renamedFile(l, dir, upstreamPath));
    const e = {
      upstream: upstreamPath,
      local: local.split(path.sep).join("/"),
      commit: resolveCommit(cloneOf(l.manifest), flags.at ?? "HEAD"),
    };
    l.manifest.files.push(e);
    added.push({ l, e });
  }
  const touched = new Set(added.map((a) => a.l));
  const barrels = [...touched].flatMap((l) =>
    l.manifest.files
      .filter((e) => isBarrel(e) && !added.some((a) => a.e === e))
      .map((e) => ({ l, e })),
  );
  const builtAdded = added.map(({ l, e }) => ({ l, e, text: build(l, e, e.commit) }));
  for (const { l, e, text } of builtAdded) {
    const file = localPath(l, e);
    if (fs.existsSync(file) && read(file) !== text) {
      throw new PortError(
        `${rel(file)} already exists and differs from upstream. Move it aside, add, then restore it and record the difference with patch.`,
      );
    }
  }
  const builtBarrels = barrels.map(({ l, e }) => ({ l, e, text: build(l, e, e.commit) }));
  for (const { l, e, text } of [...builtAdded, ...builtBarrels]) {
    fs.mkdirSync(path.dirname(localPath(l, e)), { recursive: true });
    fs.writeFileSync(localPath(l, e), text);
  }
  for (const { l, e } of builtAdded) console.log(`added ${rel(localPath(l, e))}`);
  for (const { l, e } of builtBarrels) console.log(`regenerated ${rel(localPath(l, e))}`);
  for (const l of touched) saveManifest(l);
};

const verify = () => {
  let checked = 0;
  let drifted = 0;
  let badMarks = 0;
  for (const l of loadManifests()) {
    const clone = cloneOf(l.manifest);
    if (!fs.existsSync(clone)) {
      if (flags["skip-missing-clone"] === true || process.env.PORT_SKIP_MISSING_CLONE === "1") {
        console.log(`port verify skipped ${rel(l.file)}: no upstream clone at ${rel(clone)}.`);
        continue;
      }
      throw new PortError(
        `port verify: no upstream clone at ${rel(clone)}. Clone ${l.manifest.upstream.url} there (or in the main checkout), set PORT_CLONE, or skip with --skip-missing-clone.`,
      );
    }
    for (const e of l.manifest.files) {
      checked += 1;
      const file = localPath(l, e);
      let problem: string | undefined;
      try {
        const expected = build(l, e, e.commit);
        if (renamedLocal(l, e) !== e.local)
          problem = `the renames name it ${path.posix.basename(renamedLocal(l, e))}`;
        else if (!fs.existsSync(file)) problem = "missing";
        else if (read(file) !== expected)
          problem = "differs from upstream after the transform and its patch";
      } catch (error) {
        if (!(error instanceof PortError)) throw error;
        problem = error.message;
      }
      if (problem !== undefined) {
        drifted += 1;
        console.log(`drifted ${rel(file)}: ${problem}`);
      }
    }
    for (const s of l.manifest.standins ?? []) {
      checked += 1;
      if (!fs.existsSync(localPath(l, s))) {
        drifted += 1;
        console.log(`drifted ${rel(localPath(l, s))}: missing stand-in for ${s.upstream}`);
      }
    }
    for (const local of l.manifest.portOnly ?? []) {
      if (!isTest(local) || !l.manifest.files.some((e) => e.local === local)) {
        badMarks += 1;
        console.log(
          `bad mark in ${rel(l.file)}: "portOnly" names ${local}, which is not a ported test`,
        );
      }
    }
  }
  if (drifted > 0 || badMarks > 0) {
    const problems = [
      ...(drifted > 0 ? [`${drifted} of ${checked} ported files and stand-ins drifted`] : []),
      ...(badMarks > 0 ? [`${badMarks} "portOnly" entries are not ported tests`] : []),
    ];
    console.log(`port verify: ${problems.join("; ")}.`);
    process.exitCode = 1;
  } else if (checked > 0) {
    console.log(`port verify: ${checked} ported files and stand-ins match upstream.`);
  }
};

const status = (against: string | undefined) => {
  if (against === undefined) throw new PortError(USAGE);
  let changed = 0;
  for (const l of loadManifests()) {
    const clone = cloneOf(l.manifest);
    const target = resolveCommit(clone, against);
    const standins = new Set<Entry>(l.manifest.standins);
    const tracked: Entry[] = [...l.manifest.files, ...standins];
    const byCommit = Map.groupBy(tracked, (e) => e.commit);
    for (const [commit, entries] of byCommit) {
      const numstat = git(clone, [
        "diff",
        "--numstat",
        "--no-renames",
        commit,
        target,
        "--",
        ...entries.map((e) => e.upstream),
      ]);
      for (const line of numstat.split("\n").filter(Boolean)) {
        const [added, removed, upstreamPath] = line.split("\t");
        const e = entries.find((f) => f.upstream === upstreamPath);
        if (e === undefined) continue;
        changed += 1;
        const patched = e.patch === undefined ? "" : `  patched: ${e.patch}`;
        const standin = standins.has(e) ? "  stand-in" : "";
        console.log(
          `+${added} -${removed}  ${rel(localPath(l, e))}  (${e.upstream} since ${commit.slice(0, 12)})${standin}${patched}`,
        );
      }
    }
  }
  if (changed === 0)
    console.log(`No ported file or stand-in source changed upstream up to ${against}.`);
};

const existsAt = (clone: string, commit: string, upstreamPath: string) =>
  spawnSync("git", ["-C", clone, "cat-file", "-e", `${commit}:${upstreamPath}`]).status === 0;

const deletedBy = (clone: string, commit: string, upstreamPath: string) =>
  git(clone, ["log", "-1", "--format=%h", "--diff-filter=D", commit, "--", upstreamPath]).trim();

const update = (files: string[], to: string | undefined) => {
  if (files.length === 0 || to === undefined) throw new PortError(USAGE);
  const loaded = loadManifests();
  const failures: string[] = [];
  const writes: { l: Loaded; e: Entry; commit: string; text: string }[] = [];
  const reviewed: { l: Loaded; e: Entry; commit: string }[] = [];
  for (const arg of files) {
    const { l, e, standin } = findEntry(loaded, arg);
    const clone = cloneOf(l.manifest);
    const commit = resolveCommit(clone, to);
    if (!existsAt(clone, commit, e.upstream)) {
      console.log(
        `skipped ${rel(localPath(l, e))}: ${e.upstream} was deleted upstream by ${deletedBy(clone, commit, e.upstream)}. Use remove, or keep it at ${e.commit.slice(0, 12)}.`,
      );
      continue;
    }
    if (standin) {
      reviewed.push({ l, e, commit });
      continue;
    }
    try {
      writes.push({ l, e, commit, text: build(l, e, commit) });
    } catch (error) {
      if (!(error instanceof PortError)) throw error;
      failures.push(error.message);
    }
  }
  if (failures.length > 0) throw new PortError(`Nothing was updated.\n${failures.join("\n")}`);
  for (const { l, e, commit, text } of writes) {
    const local = renamedLocal(l, e);
    if (local !== e.local) {
      const moved = { ...e, local };
      fs.rmSync(localPath(l, e), { force: true });
      if (e.patch !== undefined) {
        fs.mkdirSync(path.dirname(patchPath(l, moved)), { recursive: true });
        fs.renameSync(patchPath(l, e), patchPath(l, moved));
      }
      const marks = l.manifest.portOnly;
      if (marks !== undefined) l.manifest.portOnly = marks.map((m) => (m === e.local ? local : m));
      e.local = local;
    }
    fs.mkdirSync(path.dirname(localPath(l, e)), { recursive: true });
    fs.writeFileSync(localPath(l, e), text);
    e.commit = commit;
    console.log(`updated ${rel(localPath(l, e))} to ${commit}`);
  }
  for (const { l, e, commit } of reviewed) {
    e.commit = commit;
    console.log(`recorded stand-in ${rel(localPath(l, e))} as reviewed against ${commit}`);
  }
  for (const l of new Set([...writes, ...reviewed].map((w) => w.l))) saveManifest(l);
};

const remove = (files: string[]) => {
  if (files.length === 0) throw new PortError(USAGE);
  const loaded = loadManifests();
  const removed = files.map((arg) => findEntry(loaded, arg));
  for (const { l, e, standin } of removed) {
    if (standin) l.manifest.standins = (l.manifest.standins ?? []).filter((s) => s !== e);
    else l.manifest.files = l.manifest.files.filter((f) => f !== e);
    const marks = l.manifest.portOnly;
    if (marks !== undefined) l.manifest.portOnly = marks.filter((local) => local !== e.local);
  }
  const touched = new Set(removed.map((r) => r.l));
  const barrels = [...touched].flatMap((l) =>
    l.manifest.files.filter(isBarrel).map((e) => ({ l, e, text: build(l, e, e.commit) })),
  );
  for (const { l, e } of removed) {
    fs.rmSync(localPath(l, e), { force: true });
    if (e.patch !== undefined) fs.rmSync(patchPath(l, e), { force: true });
    console.log(`removed ${rel(localPath(l, e))}`);
  }
  for (const { l, e, text } of barrels) {
    if (read(localPath(l, e)) === text) continue;
    fs.writeFileSync(localPath(l, e), text);
    console.log(`regenerated ${rel(localPath(l, e))}`);
  }
  for (const l of touched) saveManifest(l);
};

const recordPatch = (files: string[], reason: string | undefined) => {
  const [arg] = files;
  if (arg === undefined || files.length > 1) throw new PortError(USAGE);
  const loaded = loadManifests();
  const { l, e, standin } = findEntry(loaded, arg);
  if (standin) throw new PortError(`${arg} is a stand-in, written by hand; it has no patch.`);
  const { patch: _previous, ...plain } = e;
  const base = build(l, plain, e.commit);
  const current = read(localPath(l, e));
  if (base === current) {
    fs.rmSync(patchPath(l, e), { force: true });
    delete e.patch;
    saveManifest(l);
    console.log(`${rel(localPath(l, e))} matches upstream; no patch recorded.`);
    return;
  }
  if (reason === undefined || reason.trim() === "") {
    throw new PortError("A patch needs a one-line --reason.");
  }
  const hunks = withScratchDir((dir) => {
    fs.writeFileSync(path.join(dir, "a"), base);
    fs.writeFileSync(path.join(dir, "b"), current);
    const diff = spawnSync(
      "git",
      ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", "a", "b"],
      {
        cwd: dir,
        encoding: "utf8",
      },
    ).stdout;
    return diff.slice(diff.indexOf("\n@@") + 1);
  });
  fs.mkdirSync(path.dirname(patchPath(l, e)), { recursive: true });
  fs.writeFileSync(patchPath(l, e), `--- a/${e.local}\n+++ b/${e.local}\n${hunks}`);
  e.patch = reason.trim();
  if (build(l, e, e.commit) !== current) {
    throw new PortError(`The recorded patch does not reproduce ${rel(localPath(l, e))}.`);
  }
  saveManifest(l);
  console.log(`recorded ${rel(patchPath(l, e))}: ${e.patch}`);
};

const fetch = () => {
  const loaded = loadManifests();
  for (const [clone, using] of Map.groupBy(loaded, (l) => cloneOf(l.manifest))) {
    if (fs.existsSync(clone)) continue;
    const commits = using.flatMap(({ manifest }) =>
      [...manifest.files, ...(manifest.standins ?? [])].map((e) => e.commit),
    );
    fs.mkdirSync(clone, { recursive: true });
    git(clone, ["init", "-q"]);
    git(clone, ["remote", "add", "origin", using[0]!.manifest.upstream.url]);
    git(clone, ["fetch", "-q", "--no-tags", "--depth=1", "origin", ...new Set(commits)]);
    console.log(`fetched ${rel(clone)}`);
  }
};

const main = () => {
  const [command, ...args] = positionals;
  switch (command) {
    case "add":
      return add(args);
    case "verify":
      return verify();
    case "fetch":
      return fetch();
    case "status":
      return status(flags.against);
    case "update":
      return update(args, flags.to);
    case "remove":
      return remove(args);
    case "patch":
      return recordPatch(args, flags.reason);
    default:
      throw new PortError(USAGE);
  }
};

try {
  main();
} catch (error) {
  if (!(error instanceof PortError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
