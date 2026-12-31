import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Bundled from "./bundled.ts";

// An extension must share its process's copy of these packages: service keys
// and Schema classes only match within one module instance.
export const HOST_PACKAGES = ["effect", "@unblock/sdk", "@unblock/contracts"];
export const ATTEMPT = "unblock-attempt";

const isHostPackage = (specifier: string) =>
  HOST_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));

const offeredBy = (offered: ReadonlyMap<string, string>, specifier: string) => {
  for (const [module, folder] of offered) {
    if (specifier === module || specifier.startsWith(`${module}/`)) return folder;
  }
  return undefined;
};

const roots = new Set<string>();
const rootOf = (url: string) => {
  for (const root of roots) {
    if (url.startsWith(root)) return root;
  }
  return undefined;
};

/** Makes the files under the real folder `root` an extension's, and returns it as a URL. */
export const addRoot = (root: string) => {
  const url = NodeURL.pathToFileURL(root + NodePath.sep).href;
  roots.add(url);
  return url;
};

let offered: ReadonlyMap<string, string> = new Map();
let installed = false;
/** Resolves what extensions import: the host packages, and the modules in `modules`, from the folders that offer them. */
export const installHooks = (modules: ReadonlyMap<string, string>) => {
  offered = modules;
  if (installed) return;
  installed = true;
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      const root = parent === undefined ? undefined : rootOf(parent);
      if (parent === undefined || root === undefined) return nextResolve(specifier, context);
      const bundled = Bundled.moduleUrl(specifier);
      if (bundled !== undefined) return { url: bundled, format: "module", shortCircuit: true };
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
