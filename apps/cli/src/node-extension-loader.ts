import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ExtensionManifest } from "@unblock/contracts/extension";
import { ExtensionLoader } from "@unblock/kernel";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// An extension must share the kernel's copy of these packages: service keys
// and Schema classes only match within one module instance.
const HOST_PACKAGES = ["effect", "@unblock/sdk", "@unblock/contracts"];
const LINKED_PACKAGES = [...HOST_PACKAGES, "@types/node"];
const ATTEMPT = "unblock-attempt";

const isHostPackage = (specifier: string) =>
  HOST_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));

const HERE = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

/** Finds a package the way Node does from `from`, and returns its real folder. */
const packageFolder = (name: string, from = HERE): string => {
  for (let directory = from; ; directory = NodePath.dirname(directory)) {
    const candidate = NodePath.join(directory, "node_modules", name);
    if (NodeFS.existsSync(candidate)) return NodeFS.realpathSync(candidate);
    if (directory === NodePath.dirname(directory)) throw new Error(`Cannot find ${name}.`);
  }
};

const packageName = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const ownName = (folder: string): unknown => {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(folder, "package.json"), "utf8")).name;
  } catch {
    return undefined;
  }
};

/** The modules built-in extensions offer, each with the real folder of the extension offering it. */
export const offeredModules = (builtinDirectory: string) => {
  const offered = new Map<string, string>();
  for (const id of NodeFS.readdirSync(builtinDirectory)) {
    const folder = NodePath.join(builtinDirectory, id);
    const manifest = NodePath.join(folder, "extension.json");
    if (!NodeFS.existsSync(manifest)) continue;
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ExtensionManifest))(
      NodeFS.readFileSync(manifest, "utf8"),
    );
    if (Option.isNone(decoded)) continue;
    for (const module of decoded.value.offers ?? []) {
      offered.set(module, NodeFS.realpathSync(folder));
    }
  }
  return offered;
};

const offeredBy = (offered: ReadonlyMap<string, string>, specifier: string) => {
  for (const [module, folder] of offered) {
    if (specifier === module || specifier.startsWith(`${module}/`)) return folder;
  }
  return undefined;
};

/**
 * Links the packages an extension imports, those built-in extensions offer,
 * and Node's types, into `directory`, a `node_modules` above the extensions,
 * so a type checker or an editor resolves them to the same files the loader
 * gives the extension.
 */
export const linkHostPackages = (directory: string, builtinDirectory: string) =>
  Effect.sync(() => {
    const folders = new Map(LINKED_PACKAGES.map((name) => [name, packageFolder(name)]));
    for (const [module, extension] of offeredModules(builtinDirectory)) {
      const name = packageName(module);
      folders.set(name, ownName(extension) === name ? extension : packageFolder(name, extension));
    }
    for (const [name, folder] of folders) {
      const link = NodePath.join(directory, name);
      try {
        if (NodeFS.readlinkSync(link) === folder) continue;
      } catch {}
      NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
      NodeFS.rmSync(link, { force: true, recursive: true });
      NodeFS.symlinkSync(folder, link, "dir");
    }
  });

/**
 * Writes the package.json that makes every file under the space at `spaceDir`
 * an ES module, unless the space has one. Without it, Node and the type
 * checker take the module kind from whatever project the home sits in.
 */
export const declareEsModules = (spaceDir: string) =>
  Effect.sync(() => {
    const file = NodePath.join(spaceDir, "package.json");
    try {
      NodeFS.writeFileSync(file, '{"type":"module","private":true}\n', { flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  });

/** The TypeScript compiler this kernel was installed with. */
export const typechecker = () => ({
  command: process.execPath,
  args: [NodePath.join(packageFolder("typescript"), "bin", "tsc")],
});

const roots = new Set<string>();
const rootOf = (url: string) => {
  for (const root of roots) {
    if (url.startsWith(root)) return root;
  }
  return undefined;
};

let offered: ReadonlyMap<string, string> = new Map();
let installed = false;
const installHooks = () => {
  if (installed) return;
  installed = true;
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      const root = parent === undefined ? undefined : rootOf(parent);
      if (parent === undefined || root === undefined) return nextResolve(specifier, context);
      if (isHostPackage(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }
      const offering = offeredBy(offered, specifier);
      if (offering !== undefined) {
        const from = NodeURL.pathToFileURL(NodePath.join(offering, "package.json")).href;
        return nextResolve(specifier, { ...context, parentURL: from });
      }

      // Node caches modules by URL. Carrying the attempt onto the extension's
      // own files makes a reload read them again.
      const resolved = nextResolve(specifier, context);
      if (!parent.includes(`${ATTEMPT}=`) || !resolved.url.startsWith(root)) return resolved;
      if (resolved.url.includes("/node_modules/")) return resolved;
      const attempt = new URL(parent).searchParams.get(ATTEMPT);
      if (attempt === null) return resolved;
      const url = new URL(resolved.url);
      url.searchParams.set(ATTEMPT, attempt);
      return { ...resolved, url: url.href };
    },
  });
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const layer = (builtinDirectory: string) =>
  Layer.sync(ExtensionLoader.ExtensionLoader, () => {
    offered = offeredModules(builtinDirectory);
    installHooks();

    return ExtensionLoader.ExtensionLoader.of({
      load: ({ root, entry, attempt }) =>
        Effect.tryPromise({
          try: () => {
            const realRoot = NodeFS.realpathSync(root);
            roots.add(NodeURL.pathToFileURL(realRoot + NodePath.sep).href);
            const url = NodeURL.pathToFileURL(
              NodePath.join(realRoot, NodePath.relative(root, entry)),
            );
            url.searchParams.set(ATTEMPT, String(attempt));
            return import(url.href) as Promise<{ readonly default?: unknown }>;
          },
          catch: (error) =>
            new ExtensionLoader.ExtensionLoadError({
              reason: `Could not load ${NodePath.relative(root, entry)}: ${describe(error)}`,
            }),
        }).pipe(
          Effect.flatMap((module) =>
            Extension.isExtension(module.default)
              ? Effect.succeed(module.default)
              : Effect.fail(
                  new ExtensionLoader.ExtensionLoadError({
                    reason: `${NodePath.relative(root, entry)} must default-export Extension.make(...).`,
                  }),
                ),
          ),
        ),
    });
  });
