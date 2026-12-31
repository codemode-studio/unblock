import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";

import { addSounds, compileIcon, infoPlist, OLDEST_MACOS } from "../mac-app.ts";
import { compare, format, parse, releases, REPOSITORY } from "../release-tags.ts";
import { crateParts, noticesIn, noticesOf, npmParts } from "./notices.ts";

const REPO = path.join(import.meta.dirname, "../..");
const CACHE = path.join(REPO, ".scratch", "download");
const BUILDER = "unblock-download";
const NODE = "26.15.1";
const PATCHELF = "0.18.0";
const PNPM = "12.28.0";
const RUSTUP = "1.29.0";

const USAGE = `Usage: node scripts/download/build.ts [--commit <commit>] [--version X.Y.Z] [--out <folder>]
Builds the download of a commit, HEAD by default, for this machine's system and processor: an
archive on Linux, compiled with podman, and an app signed for this Mac alone on macOS.
Without --version it is a build between releases, named after the newest release and the commit.`;

/** Everything a build fetches by name, with the only contents it accepts. The lockfiles pin the rest. */
const TARGETS = {
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    node: "6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20",
    pnpm: "26ee65dcb2c3ded785716e233f5f4a7b8256b275aef0867c565eb897f7b0dbd3",
  },
  "darwin-x64": {
    triple: "x86_64-apple-darwin",
    node: "ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9",
    pnpm: "f248acff39e2c298d48e961889906ba4b8f082a40b1ce7fdecbf82569c31717d",
  },
  "linux-x64": {
    triple: "x86_64-unknown-linux-gnu",
    node: "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae",
    patchelf: ["x86_64", "ce84f2447fb7a8679e58bc54a20dc2b01b37b5802e12c57eece772a6f14bf3f0"],
    pnpm: "2ba135c7cf9c8d7f07760309b153ccc38be7c9048501bc907d8db1206ab813a5",
    rustup: "4acc9acc76d5079515b46346a485974457b5a79893cfb01112423c89aeb5aa10",
  },
  "linux-arm64": {
    triple: "aarch64-unknown-linux-gnu",
    node: "47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420",
    patchelf: ["aarch64", "ae13e2effe077e829be759182396b931d8f85cfb9cfe9d49385516ea367ef7b2"],
    pnpm: "b3bcf0066137a886e97ff3becd76043faaaa329f4c40a2f8525493bfa8568c5a",
    rustup: "9732d6c5e2a098d3521fca8145d826ae0aaa067ef2385ead08e6feac88fa5792",
  },
} as const;

/** What a running Unblock reads from the repository. */
const SHIPPED = [
  "LICENSE",
  "apps/cli/LICENSE-EFFECT",
  "apps/cli/package.json",
  "apps/cli/src",
  "docs",
  "extensions",
  "package.json",
  "packages",
  "scripts/attested.ts",
  "scripts/copies.ts",
  "scripts/desktop.ts",
  "scripts/installed.ts",
  "scripts/package.json",
  "scripts/packaged.ts",
  "scripts/release-notes.ts",
  "scripts/release-tags.ts",
  "scripts/switch.ts",
  "tsconfig.base.json",
];
/** What installing its packages needs besides. */
const FOR_INSTALL = ["pnpm-lock.yaml", "pnpm-workspace.yaml"];
/** Left out of the packages: Claude's SDK for its licence, and a client for a database Unblock doesn't use. */
const DROPPED = new Set(["@anthropic-ai/claude-agent-sdk", "redis"]);

class BuildError extends Error {}

const run = (
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd?: string; env?: Record<string, string> } = {},
) => {
  const ran = spawnSync(command, args, {
    cwd: options.cwd ?? REPO,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (ran.error) throw new BuildError(`${command} could not run: ${ran.error.message}`);
  if (ran.status !== 0) throw new BuildError(`${command} ${args.slice(0, 4).join(" ")} … failed.`);
  return ran.stdout;
};

const digest = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
const read = (file: string) => fs.readFileSync(file, "utf8").trim();

const downloaded = async (url: string, triesLeft = 4): Promise<Buffer> => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`it answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (triesLeft === 0) throw new BuildError(`${url} could not be downloaded: ${reason}.`);
    console.error(`${url} failed (${reason}), trying again.`);
    await setTimeout((5 - triesLeft) * 5_000);
    return downloaded(url, triesLeft - 1);
  }
};

const fetched = async (url: string, sha256: string) => {
  const file = path.join(CACHE, "fetched", `${sha256.slice(0, 12)}-${path.basename(url)}`);
  if (fs.existsSync(file) && digest(fs.readFileSync(file)) === sha256) return file;
  const bytes = await downloaded(url);
  if (digest(bytes) !== sha256) throw new BuildError(`${url} isn’t the file this build expects.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
};

/** A build of `commit` between releases, named after the newest release before it. */
const versionBetween = (commit: string) => {
  const list = releases(
    run("git", ["tag", "--merged", commit])
      .split("\n")
      .filter(Boolean)
      .map((tag) => ({ tag, commit: "" })),
  );
  const last = list.toSorted((a, b) => compare(a.version, b.version)).at(-1);
  return `${last ? format(last.version) : "0.0.0"}+${commit.slice(0, 8)}`;
};

const exportTree = (
  commit: string,
  folder: string,
  archive: string,
  paths: ReadonlyArray<string> = [],
) => {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  run("git", ["archive", "-o", archive, commit, "--", ...paths]);
  run("tar", ["-xf", archive, "-C", folder]);
};

const executable = (from: string, to: string) => {
  fs.copyFileSync(from, to);
  fs.chmodSync(to, 0o755);
};

interface Compiled {
  /** Where a file the compiler left is, by name. */
  readonly file: (name: string) => string;
  /** Where a path in cargo's metadata is on this machine. */
  readonly hostPath: (inside: string) => string;
}

const compileOnMac = (source: string, triple: string): Compiled => {
  const out = path.join(CACHE, "compiled");
  const target = path.join(CACHE, "target");
  fs.mkdirSync(out, { recursive: true });
  const cwd = path.join(source, "apps/app");
  run("cargo", ["build", "--locked", "--release", "--bin", "unblock"], {
    cwd,
    env: {
      CARGO_TARGET_DIR: target,
      CARGO_PROFILE_RELEASE_STRIP: "symbols",
      MACOSX_DEPLOYMENT_TARGET: OLDEST_MACOS,
    },
  });
  const metadata = ["metadata", "--locked", "--format-version", "1", "--filter-platform", triple];
  fs.writeFileSync(path.join(out, "metadata.json"), run("cargo", metadata, { cwd }));
  executable(path.join(target, "release/unblock"), path.join(out, "unblock"));
  return { file: (name) => path.join(out, name), hostPath: (inside) => inside };
};

const compileOnLinux = async (
  source: string,
  target: (typeof TARGETS)["linux-x64" | "linux-arm64"],
): Promise<Compiled> => {
  const { triple } = target;
  const rust = /channel = "([\d.]+)"/.exec(
    fs.readFileSync(path.join(source, "apps/app/rust-toolchain.toml"), "utf8"),
  )?.[1];
  if (rust === undefined) throw new BuildError("apps/app/rust-toolchain.toml names no version.");
  const image = `${BUILDER}:${rust}`;
  const context = path.join(CACHE, "image");
  fs.mkdirSync(context, { recursive: true });
  executable(
    await fetched(
      `https://static.rust-lang.org/rustup/archive/${RUSTUP}/${triple}/rustup-init`,
      target.rustup,
    ),
    path.join(context, "rustup-init"),
  );
  fs.copyFileSync(
    path.join(source, "scripts/download/Containerfile"),
    path.join(context, "Containerfile"),
  );
  run("podman", ["build", "--quiet", "--build-arg", `RUST=${rust}`, "-t", image, context]);
  const folders = {
    cargo: path.join(CACHE, "cargo"),
    target: path.join(CACHE, "target"),
    out: path.join(CACHE, "compiled"),
  };
  for (const folder of Object.values(folders)) fs.mkdirSync(folder, { recursive: true });
  const script = [
    "set -e",
    "cargo build --locked --release --bin unblock",
    "rm -rf /target/ghostty-vt/zig-*",
    `cargo metadata --locked --format-version 1 --filter-platform ${triple} >/out/metadata.json`,
    "cp /target/release/unblock /out/unblock",
    'cp -L "$(dpkg -L libatomic1 | grep "/libatomic.so.1$")" /out/libatomic.so.1',
    "cp /usr/share/doc/libatomic1/copyright /out/libatomic-copyright",
    "cp /usr/share/common-licenses/GPL-3 /out/GPL-3",
    "dpkg-query -W -f='${source:Package} ${source:Version}' libatomic1 >/out/libatomic-source",
    "ldd --version | head -n 1",
  ].join("\n");
  run("podman", [
    "run",
    "--rm",
    "--name",
    `${BUILDER}-${process.pid}`,
    "-v",
    `${source}:/src:ro`,
    "-v",
    `${folders.cargo}:/cargo`,
    "-v",
    `${folders.target}:/target`,
    "-v",
    `${folders.out}:/out`,
    "-e",
    "CARGO_HOME=/cargo",
    "-e",
    "CARGO_TARGET_DIR=/target",
    "-e",
    "GHOSTTY_VT_CACHE_DIR=/target/ghostty-vt",
    "-e",
    "CARGO_PROFILE_RELEASE_STRIP=symbols",
    "-w",
    "/src/apps/app",
    image,
    "sh",
    "-c",
    script,
  ]);
  return {
    file: (name: string) => path.join(folders.out, name),
    hostPath: (inside: string) =>
      inside.replace(/^\/cargo\//, `${folders.cargo}/`).replace(/^\/src\//, `${source}/`),
  };
};

/** Removes every package only the dropped ones led to, and what no program loads. */
const prune = (tree: string) => {
  const store = path.join(tree, "node_modules/.pnpm");
  const reached = new Set<string>();
  const visit = (modules: string) => {
    if (!fs.existsSync(modules)) return;
    for (const entry of fs.readdirSync(modules)) {
      for (const name of entry.startsWith("@")
        ? fs.readdirSync(path.join(modules, entry)).map((each) => `${entry}/${each}`)
        : [entry]) {
        const link = path.join(modules, name);
        if (entry === ".bin" || DROPPED.has(name)) {
          fs.rmSync(link, { recursive: true, force: true });
          continue;
        }
        if (!fs.lstatSync(link).isSymbolicLink()) continue;
        const real = fs.realpathSync(link);
        if (!real.startsWith(`${store}/`) || reached.has(real)) continue;
        reached.add(real);
        visit(path.join(store, path.relative(store, real).split("/")[0]!, "node_modules"));
      }
    }
  };
  for (const modules of fs.globSync(
    ["node_modules", "{apps,packages,extensions}/*/node_modules", "scripts/node_modules"],
    { cwd: tree },
  )) {
    visit(path.join(tree, modules));
  }
  const kept = new Set([...reached].map((real) => path.relative(store, real).split("/")[0]));
  for (const entry of fs.readdirSync(store)) {
    if (!kept.has(entry)) fs.rmSync(path.join(store, entry), { recursive: true, force: true });
  }
  const hoisted = path.join(store, "node_modules");
  for (const name of fs.existsSync(hoisted) ? fs.globSync("{*,@*/*}", { cwd: hoisted }) : []) {
    if (!fs.existsSync(path.join(hoisted, name))) fs.rmSync(path.join(hoisted, name));
  }
  for (const file of fs.globSync("**/*.map", { cwd: store })) {
    fs.rmSync(path.join(store, file), { force: true });
  }
};

/** Brings the library Node needs and some systems lack, and answers the notice that goes with it. */
const addLibraries = async (
  tree: string,
  compiled: Compiled,
  [patchelfArch, patchelfSum]: readonly [string, string],
) => {
  const patchelf = await fetched(
    `https://github.com/NixOS/patchelf/releases/download/${PATCHELF}/patchelf-${PATCHELF}-${patchelfArch}.tar.gz`,
    patchelfSum,
  );
  run("tar", ["-xzf", patchelf, "-C", CACHE, "./bin/patchelf"]);
  fs.mkdirSync(path.join(tree, "lib"));
  run(path.join(CACHE, "bin/patchelf"), [
    "--set-rpath",
    "$ORIGIN/../lib",
    path.join(tree, "bin/node"),
  ]);
  executable(compiled.file("libatomic.so.1"), path.join(tree, "lib/libatomic.so.1"));
  const [gcc = "", version = ""] = read(compiled.file("libatomic-source")).split(" ");
  return [
    `libatomic.so.1 comes unchanged from Ubuntu 20.04, under the GNU GPL version 3 with the GCC Runtime Library Exception. Its complete source is ${gcc} ${version}: https://launchpad.net/ubuntu/+source/${gcc}/${version}\n\n${read(compiled.file("libatomic-copyright"))}\n\n${read(compiled.file("GPL-3"))}\n`,
  ];
};

/** Turns `tree` into the app that carries it: what runs goes where macOS keeps programs, and the tree links to it. */
const assembleApp = (tree: string, source: string, version: string, built: string) => {
  const app = path.join(path.dirname(tree), "Unblock.app");
  const contents = path.join(app, "Contents");
  const resources = path.join(contents, "Resources");
  const programs = path.join(contents, "MacOS");
  fs.mkdirSync(resources, { recursive: true });
  fs.mkdirSync(programs);
  fs.renameSync(tree, path.join(resources, "app"));
  const bin = path.join(resources, "app/bin");
  for (const name of ["node", "unblock"]) {
    fs.renameSync(path.join(bin, name), path.join(programs, name));
    fs.symlinkSync(`../../../MacOS/${name}`, path.join(bin, name));
  }
  fs.symlinkSync("../Resources/app/bin/un", path.join(programs, "un"));
  fs.writeFileSync(path.join(contents, "Info.plist"), infoPlist({ version, build: built }));
  compileIcon(path.join(source, "assets/app-icons"), resources);
  addSounds(path.join(source, "apps/app/sounds"), resources);
  return app;
};

const isTarget = (system: string): system is keyof typeof TARGETS => system in TARGETS;

const build = async (commit: string, version: string, out: string) => {
  const system = `${process.platform}-${process.arch}`;
  if (!isTarget(system)) throw new BuildError("This builds on Linux or macOS, x64 or arm64.");
  const target = TARGETS[system];
  const source = path.join(CACHE, "source");
  const full = path.join(CACHE, "tree.tar");
  exportTree(commit, source, full);
  fs.rmSync(full);
  if (parse(`v${version}`) && !fs.existsSync(path.join(source, "LICENSE"))) {
    throw new BuildError(
      "Unblock has no LICENSE, so nobody may use a release of it. Add one at the root first.",
    );
  }
  const compiled =
    "patchelf" in target
      ? await compileOnLinux(source, target)
      : compileOnMac(source, target.triple);

  const name = `unblock-${version}`;
  const stage = path.join(CACHE, "stage");
  const tree = path.join(stage, name);
  fs.rmSync(stage, { recursive: true, force: true });
  const server = path.join(tree, "server.tar.gz");
  exportTree(commit, tree, server, [
    ...[...SHIPPED, ...FOR_INSTALL].filter((each) => fs.existsSync(path.join(source, each))),
    ":(exclude)**/test/**",
    ":(exclude)**/tests/**",
    ":(exclude)**/*.test.ts",
  ]);

  const nodeName = `node-v${NODE}-${system}`;
  const unpacked = path.join(CACHE, "node");
  const node = path.join(unpacked, nodeName);
  if (!fs.existsSync(node)) {
    fs.mkdirSync(unpacked, { recursive: true });
    const archive = await fetched(
      `https://nodejs.org/dist/v${NODE}/${nodeName}.tar.xz`,
      target.node,
    );
    run("tar", ["-xJf", archive, "-C", unpacked]);
  }
  const { packageManager } = JSON.parse(
    fs.readFileSync(path.join(tree, "package.json"), "utf8"),
  ) as { packageManager: string };
  if (packageManager !== `pnpm@${PNPM}`) {
    throw new BuildError(
      `This build pins pnpm ${PNPM}, and package.json asks for ${packageManager}.`,
    );
  }
  const pnpm = await fetched(
    `https://registry.npmjs.org/@pnpm/exe.${system}/-/exe.${system}-${PNPM}.tgz`,
    target.pnpm,
  );
  run("tar", ["-xzf", pnpm, "-C", unpacked, "package/pnpm"]);
  const install = (cwd: string, ...only: ReadonlyArray<string>) =>
    run(
      path.join(unpacked, "package/pnpm"),
      [
        "install",
        "--frozen-lockfile",
        ...only,
        "--config.ignore-scripts=true",
        "--package-import-method=copy",
        `--store-dir=${path.join(CACHE, "pnpm")}`,
        "--reporter=silent",
      ],
      {
        cwd,
        env: {
          PATH: `${path.join(node, "bin")}:${process.env.PATH}`,
          npm_config_cache: path.join(CACHE, "npm"),
          npm_config_update_notifier: "false",
        },
      },
    );
  install(tree, "--prod");
  for (const file of FOR_INSTALL) fs.rmSync(path.join(tree, file));
  prune(tree);
  install(source, "--filter=@unblock/monorepo");
  run(path.join(node, "bin/node"), [
    path.join(source, "scripts/download/bundle.ts"),
    tree,
    path.join(tree, "dist"),
  ]);

  fs.mkdirSync(path.join(tree, "bin"));
  executable(path.join(node, "bin/node"), path.join(tree, "bin/node"));
  executable(compiled.file("unblock"), path.join(tree, "bin/unblock"));
  executable(path.join(source, "scripts/download/un.sh"), path.join(tree, "bin/un"));
  const libraries = "patchelf" in target ? await addLibraries(tree, compiled, target.patchelf) : [];
  if ("patchelf" in target) {
    fs.copyFileSync(
      path.join(source, "assets/app-icons/unblock-1024.png"),
      path.join(tree, "icon.png"),
    );
  }

  const metadata = JSON.parse(
    fs.readFileSync(compiled.file("metadata.json"), "utf8"),
  ) as Parameters<typeof crateParts>[0];
  fs.writeFileSync(
    path.join(tree, "NOTICES"),
    [
      "Unblock includes the software below, under these licences.\n",
      ...libraries,
      `${"=".repeat(78)}\nNode.js ${NODE}${libraries.length > 0 ? ", changed only to find lib/libatomic.so.1" : ""}\n\n${read(path.join(node, "LICENSE"))}\n`,
      noticesOf([
        ...npmParts(path.join(tree, "node_modules")),
        ...crateParts(metadata, compiled.hostPath),
        {
          name: "MynaUI icons",
          licence: "MIT",
          texts: noticesIn(path.join(source, "apps/app/icons"), 0),
        },
        {
          name: "File icons from @pierre/trees and T3 Code",
          licence: "Apache-2.0 AND MIT",
          texts: noticesIn(path.join(source, "assets/files"), 0),
        },
        {
          name: "three.js, meshoptimizer and Draco in the model viewer",
          licence: "MIT AND Apache-2.0",
          texts: noticesIn(path.join(source, "apps/app/assets/model-viewer"), 0),
        },
        {
          name: "Geist",
          licence: "OFL-1.1",
          texts: [read(path.join(source, "apps/app/fonts/Geist-LICENSE.txt"))],
        },
        {
          name: "OpenMono and Nerd Fonts icons",
          licence: "OFL-1.1 AND MIT AND Apache-2.0 AND CC-BY-4.0 AND Unlicense",
          texts: [read(path.join(source, "apps/app/fonts/OpenMono-LICENSE.txt"))],
        },
        {
          name: "Code from T3 Code, OpenCode and Effect in Unblock",
          licence: "MIT",
          texts: ["apps", "packages", "extensions"].flatMap((each) =>
            noticesIn(path.join(tree, each), 1),
          ),
        },
      ]),
    ].join("\n"),
  );

  const updates = {
    api: REPOSITORY.replace("https://github.com/", "https://api.github.com/repos/"),
    files: `${REPOSITORY}/releases/download`,
  };
  const serverSha256 = digest(fs.readFileSync(server));
  fs.writeFileSync(
    path.join(tree, "release.json"),
    `${JSON.stringify({ version, commit, updates, serverSha256 })}\n`,
  );

  fs.mkdirSync(out, { recursive: true });
  const time = run("git", ["log", "-1", "--format=%ct", commit]).trim();
  const unpackedBytes = Number(run("du", ["-sk", tree]).split("\t")[0]) * 1024;
  const file = path.join(
    out,
    `${name}-${system}${"patchelf" in target ? ".tar.gz" : ".app.tar.gz"}`,
  );
  if ("patchelf" in target) {
    run("tar", [
      "--sort=name",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      `--mtime=@${time}`,
      "--use-compress-program=gzip -9n",
      "-C",
      stage,
      "-cf",
      file,
      name,
    ]);
    fs.copyFileSync(path.join(source, "scripts/download/install.sh"), path.join(out, "install.sh"));
  } else {
    // Not signed yet, and named so that nothing takes it for a release: package-mac.sh makes the disk image.
    const app = assembleApp(tree, source, version, time);
    run("tar", ["-czf", file, "-C", path.dirname(app), path.basename(app)]);
  }
  return {
    file,
    version,
    commit,
    bytes: fs.statSync(file).size,
    unpacked: unpackedBytes,
  };
};

try {
  const { values } = parseArgs({
    options: {
      commit: { type: "string", default: "HEAD" },
      version: { type: "string" },
      out: { type: "string", default: path.join(CACHE, "out") },
      help: { type: "boolean" },
    },
  });
  if (values.help) console.log(USAGE);
  else {
    if (values.version !== undefined && parse(`v${values.version}`) === undefined) {
      throw new BuildError(`${values.version} is not a release version.`);
    }
    const commit = run("git", ["rev-parse", "--verify", `${values.commit}^{commit}`]).trim();
    const version = values.version ?? versionBetween(commit);
    console.log(JSON.stringify(await build(commit, version, path.resolve(values.out)), null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
