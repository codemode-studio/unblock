import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";

const root = path.join(import.meta.dirname, "..");

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)*$/;

const FIXED_NAMES = [
  /^\./,
  /^(README|AGENTS|ARCHITECTURE|CLAUDE|DESIGN|SKILL)\.md$/,
  /^LICENSE/,
  /^(package|extension|port)\.json$/,
  /^tsconfig.*\.json$/,
  /^vite\.config\.ts$/,
  /^pnpm-.*\.yaml$/,
  /^Cargo\.(toml|lock)$/,
];

const RUST_MODULE = /^[a-z0-9]+(_[a-z0-9]+)*(\.rs)?$/;

const NOT_OURS = [/^assets\//, /^crates\//, /\/patches\//];

const stem = (file: string) => path.posix.basename(file).split(".")[0];

it("names every file and folder of ours in kebab-case", () => {
  const files = spawnSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\0")
    .filter((file) => file !== "" && fs.existsSync(path.join(root, file)));

  const ported = new Set<string>();
  for (const manifest of files.filter((file) => path.posix.basename(file) === "port.json")) {
    const folder = path.posix.dirname(manifest);
    const json: {
      files?: { local: string }[];
      standins?: { local: string }[];
    } = JSON.parse(fs.readFileSync(path.join(root, manifest), "utf8"));
    for (const entry of [...(json.files ?? []), ...(json.standins ?? [])]) {
      ported.add(path.posix.join(folder, entry.local));
    }
  }
  const testsAPortedFile = (file: string) =>
    [...ported].some(
      (other) =>
        path.posix.dirname(other) === path.posix.dirname(file) && stem(other) === stem(file),
    );
  const kept = (file: string) =>
    ported.has(file) || NOT_OURS.some((pattern) => pattern.test(file)) || testsAPortedFile(file);

  const keptFolders = new Set<string>();
  for (const file of files.filter(kept)) {
    for (
      let folder = path.posix.dirname(file);
      folder !== ".";
      folder = path.posix.dirname(folder)
    ) {
      keptFolders.add(folder);
    }
  }

  const found = new Set<string>();
  for (const file of files) {
    if (kept(file)) continue;
    const segments = file.split("/");
    segments.forEach((segment, index) => {
      const at = segments.slice(0, index + 1).join("/");
      const isFolder = index < segments.length - 1;
      if (KEBAB.test(segment) || FIXED_NAMES.some((pattern) => pattern.test(segment))) return;
      if (file.endsWith(".rs") && RUST_MODULE.test(segment)) return;
      if (isFolder && keptFolders.has(at)) return;
      found.add(at);
    });
  }
  expect([...found]).toEqual([]);
});
