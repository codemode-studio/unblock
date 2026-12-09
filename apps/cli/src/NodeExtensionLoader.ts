import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ExtensionLoader } from "@ade/kernel";
import { Extension } from "@ade/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// An extension must share the kernel's copy of these packages: service keys
// and Schema classes only match within one module instance.
const HOST_PACKAGES = /^(effect|@ade\/(sdk|contracts))(\/|$)/;
const ATTEMPT = "ade-attempt";

const roots = new Set<string>();
const rootOf = (url: string) => [...roots].find((root) => url.startsWith(root));

let installed = false;
const installHooks = () => {
  if (installed) return;
  installed = true;
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      const root = parent === undefined ? undefined : rootOf(parent);
      if (parent === undefined || root === undefined) return nextResolve(specifier, context);
      if (HOST_PACKAGES.test(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: import.meta.url });
      }

      // Node caches modules by URL. Carrying the attempt onto the extension's
      // own files makes a reload read them again.
      const resolved = nextResolve(specifier, context);
      const attempt = new URL(parent).searchParams.get(ATTEMPT);
      if (attempt === null || !resolved.url.startsWith(root)) return resolved;
      if (resolved.url.includes("/node_modules/")) return resolved;
      const url = new URL(resolved.url);
      url.searchParams.set(ATTEMPT, attempt);
      return { ...resolved, url: url.href };
    },
  });
};

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const layer = Layer.sync(ExtensionLoader.ExtensionLoader, () => {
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
