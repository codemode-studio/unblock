import * as fs from "node:fs";
import * as path from "node:path";

import { Rolldown } from "vite-plus/pack";

/** Fetched once by the person's own copy, which says where it is, so its name stays an import. */
const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";
/** What `ws` looks for and works without. */
const OPTIONAL = ["bufferutil", "utf-8-validate"];

interface Manifest {
  readonly entry?: string;
  readonly offers?: ReadonlyArray<string>;
}

const json = <T>(file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as T;

/** Every module `specifier` opens: itself, and what is under it when it names a whole package. */
const opened = (specifier: string, folder: string) => {
  const { name, exports } = json<{
    readonly name: string;
    readonly exports: Readonly<Record<string, unknown>>;
  }>(path.join(folder, "package.json"));
  const closed = Object.keys(exports).filter((key) => exports[key] === null);
  const found = new Map<string, string>();
  for (const [key, target] of Object.entries(exports)) {
    if (typeof target !== "string" || !/\.[jt]s$/.test(target)) continue;
    const [before = "", after] = target.split("*");
    const files =
      after === undefined ? [target] : fs.globSync(`${before}**/*${after}`, { cwd: folder });
    for (const file of files) {
      if (file.endsWith(".test.ts") || !fs.existsSync(path.join(folder, file))) continue;
      const inside = path.relative(before, file).slice(0, -(after?.length ?? 0));
      const subpath = after === undefined ? key : key.replace("*", () => inside);
      const imported = path.posix.join(name, subpath);
      if (closed.some((pattern) => path.matchesGlob(subpath, pattern.replace("*", "**")))) continue;
      if (imported !== specifier && !imported.startsWith(`${specifier}/`)) continue;
      found.set(imported, path.join(folder, file));
    }
  }
  return found;
};

/** What the extensions in `tree` load, and every module one from outside the bundle shares with them. */
const read = (tree: string) => {
  const extensions = new Map<string, string>();
  const shared = new Map<string, string>();
  const share = (specifier: string, from: string) => {
    const name = specifier
      .split("/")
      .slice(0, specifier.startsWith("@") ? 2 : 1)
      .join("/");
    const own = path.join(from, "package.json");
    const folder =
      fs.existsSync(own) && json<{ readonly name?: string }>(own).name === name
        ? from
        : path.join(from, "node_modules", name);
    for (const [each, file] of opened(specifier, fs.realpathSync(folder))) shared.set(each, file);
  };
  for (const name of ["effect", "@unblock/sdk", "@unblock/contracts"]) {
    share(name, path.join(tree, "apps/cli"));
  }
  for (const id of fs.readdirSync(path.join(tree, "extensions"))) {
    const folder = path.join(tree, "extensions", id);
    if (!fs.existsSync(path.join(folder, "extension.json"))) continue;
    const manifest = json<Manifest>(path.join(folder, "extension.json"));
    extensions.set(id, path.join(folder, manifest.entry ?? "src/index.ts"));
    for (const offer of manifest.offers ?? []) share(offer, folder);
  }
  return { extensions, shared };
};

/** A file name for `specifier` that stays its own where capitals don't count. */
const fileOf = (specifier: string) =>
  specifier.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`).replaceAll("/", ".");

/**
 * Writes the kernel, its CLI and the built-in extensions of `tree` into `out` as a few files, which
 * load faster than the thousands they come from. `tree` stays beside them, for the programs they
 * start from its source and for extensions of a space.
 */
export const bundle = async (tree: string, out: string) => {
  const root = fs.realpathSync(tree);
  const cli = (file: string) => path.join(root, "apps/cli/src", file);
  const { extensions, shared } = read(root);
  const names = new Map([...shared.keys()].map((specifier) => [specifier, fileOf(specifier)]));
  const quoted = JSON.stringify;
  const bundled = [
    `import { fileURLToPath } from "node:url";`,
    `export const extensions = new Map([`,
    ...[...extensions].map(([id, entry]) => `[${quoted(id)}, () => import(${quoted(entry)})],`),
    `]);`,
    `const files = new Map(${quoted([...names])});`,
    `export const moduleUrl = (specifier) => {`,
    `  const file = files.get(specifier);`,
    `  return file && new URL(\`./\${file}.js\`, import.meta.url).href;`,
    `};`,
    `export const folder = import.meta.dirname;`,
    `export const main = fileURLToPath(new URL("./main.js", import.meta.url));`,
  ].join("\n");

  const loads = new Map<string, { always: ReadonlyArray<string>; later: ReadonlyArray<string> }>();
  const loadedWith = (entries: Iterable<string>) => {
    const seen = new Set<string>();
    const left = [...entries];
    for (let id = left.pop(); id !== undefined; id = left.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      left.push(...(loads.get(id)?.always ?? []));
    }
    return seen;
  };
  const groups = new Map<string, string>();

  const up = path.relative(fs.realpathSync(path.dirname(out)), root);
  const fromOut = (file: string) =>
    quoted(path.posix.join("..", up, path.relative(root, file)).replace(/^(?!\.)/, "./"));
  const source: Rolldown.Plugin = {
    name: "unblock-source",
    transform(code, id) {
      if (id === cli("bundled.ts")) return { code: bundled, moduleType: "js" };
      if (!path.isAbsolute(id) || !/\bimport\.meta\.|\b__(?:dir|file)name\b/.test(code)) {
        return undefined;
      }
      const url = `new URL(${fromOut(id)}, import.meta.url)`;
      const toPath = `process.getBuiltinModule("node:url").fileURLToPath`;
      const folder = `${toPath}(new URL(${fromOut(path.dirname(id))}, import.meta.url))`;
      return code
        .replace(/\bimport\.meta\.main\b/g, "false")
        .replace(/\bimport\.meta\.(url|dirname|filename)\b/g, (_, part: string) =>
          part === "url" ? `${url}.href` : part === "dirname" ? folder : `${toPath}(${url})`,
        )
        .replace(/\b__dirname\b/g, folder)
        .replace(/\b__filename\b/g, `${toPath}(${url})`);
    },
    buildEnd() {
      for (const id of this.getModuleIds()) {
        const info = this.getModuleInfo(id);
        if (info) loads.set(id, { always: info.importedIds, later: info.dynamicallyImportedIds });
      }
      const boot = loadedWith([cli("main.ts")]);
      const command = loadedWith([cli("cli.ts")]);
      const kernel = loadedWith(loads.get(cli("fast-serve.ts"))?.later ?? []);
      const extension = loadedWith(extensions.values());
      for (const id of loads.keys()) {
        const running = kernel.has(id) ? "kernel" : extension.has(id) && "extensions";
        const used = [command.has(id) && "cli", running].filter(Boolean).join("-");
        const group = boot.has(id) ? "boot" : used;
        if (group && id !== cli("main.ts")) groups.set(id, group);
      }
    },
  };

  fs.rmSync(out, { recursive: true, force: true });
  const build = await Rolldown.rolldown({
    cwd: root,
    input: {
      main: cli("main.ts"),
      ...Object.fromEntries([...names].map(([name, file]) => [file, shared.get(name)!])),
    },
    platform: "node",
    external: [CLAUDE_SDK, ...OPTIONAL],
    plugins: [source],
    treeshake: false,
    preserveEntrySignatures: "allow-extension",
    onLog(level, log) {
      if (log.code === "CIRCULAR_DEPENDENCY" || log.code === "EVAL") return;
      if (level === "warn") throw new Error(log.message);
    },
  });
  const { output } = await build.write({
    dir: path.resolve(out),
    format: "esm",
    comments: { annotation: false, jsdoc: false, legal: true },
    entryFileNames: "[name].js",
    chunkFileNames: "[name]-[hash].js",
    codeSplitting: {
      includeDependenciesRecursively: false,
      groups: [{ name: (id) => groups.get(id) ?? null, debugName: "loaded together" }],
    },
  });
  await build.close();
  fs.writeFileSync(path.join(out, "package.json"), `{"type":"module"}\n`);
  return output.filter((each) => each.type === "chunk");
};

if (import.meta.main) {
  const [tree, out] = process.argv.slice(2);
  if (tree === undefined || out === undefined) {
    console.error("Usage: node scripts/download/bundle.ts <tree> <folder>");
    process.exit(1);
  }
  const chunks = await bundle(tree, out);
  console.log(`${chunks.length} files, ${chunks.reduce((sum, { code }) => sum + code.length, 0)}`);
}
