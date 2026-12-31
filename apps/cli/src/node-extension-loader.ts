import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ExtensionManifest } from "@unblock/contracts/extension";
import { ExtensionLoader } from "@unblock/kernel";
import { Extension } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Bundled from "./bundled.ts";
import { addRoot, ATTEMPT, HOST_PACKAGES, installHooks } from "./extension-modules.ts";

const LINKED_PACKAGES = [...HOST_PACKAGES, "@types/node"];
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

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const layer = (builtinDirectory: string) =>
  Layer.sync(ExtensionLoader.ExtensionLoader, () => {
    const offered = offeredModules(builtinDirectory);
    installHooks(offered);

    return ExtensionLoader.ExtensionLoader.of({
      isolation: Effect.map(
        Effect.promise(() => import("./isolated/process.ts")),
        ({ hold }) => hold()?.by,
      ),
      load: ({ root, entry, attempt, isolated }) => {
        if (isolated !== undefined) {
          return Effect.promise(() => import("./isolated/host.ts")).pipe(
            Effect.flatMap(({ isolate }) => isolate({ root, entry, offered, ...isolated })),
          );
        }
        return Effect.tryPromise({
          try: () => {
            const bundled =
              NodePath.dirname(root) === builtinDirectory
                ? Bundled.extensions.get(NodePath.basename(root))
                : undefined;
            if (bundled !== undefined) return bundled();
            const realRoot = NodeFS.realpathSync(root);
            addRoot(realRoot);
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
        );
      },
    });
  });
