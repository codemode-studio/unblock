import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";

import { ExtensionManifest } from "@unblock/contracts/extension";
import { LocaleCatalog, LocaleCode } from "@unblock/contracts/locale";
import { Command, Extensions } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { firstLine, run } from "./run.ts";

export const Problem = Schema.Struct({
  file: Schema.String,
  line: Schema.optional(Schema.Number),
  message: Schema.String,
});
export type Problem = typeof Problem.Type;

const IMPORTABLE = ["effect", "@unblock/sdk", "@unblock/contracts"];
const importRule = (offered: ReadonlyArray<string>) =>
  `An extension imports only Node's built-in modules, @unblock/sdk, @unblock/contracts, effect, ${offered.length === 0 ? "" : `what built-in extensions offer (${offered.join(", ")}) `}and its own files. It never imports the kernel.`;
const DIAGNOSTIC = /^(.+?)\((\d+),\d+\): error (TS\d+: .*)$/;
const MODULE_NOT_FOUND =
  /^TS(?:2307|2591|2882): Cannot find (?:module|name|module or type declarations for side-effect import of) '([^']+)'/;
const PULLED_IN_BY =
  /^\s+(?:Imported|Referenced) via (["'])(.+?)\1 from file '(.+?)'(?: with packageId '[^']*')?$/;
const LIBRARY = /^\s+(?:Default library|Library referenced via)/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

const COMPILER_OPTIONS = [
  "--ignoreConfig",
  "--noEmit",
  "--pretty",
  "false",
  "--strict",
  "--target",
  "esnext",
  "--module",
  "nodenext",
  "--moduleDetection",
  "force",
  "--types",
  "node",
  "--allowImportingTsExtensions",
  "--verbatimModuleSyntax",
  "--erasableSyntaxOnly",
  "--exactOptionalPropertyTypes",
  "--noUncheckedIndexedAccess",
  "--skipLibCheck",
  "--explainFiles",
];

const TYPECHECK_LIMIT = "2 minutes";

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));
const decodeLocaleCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(LocaleCatalog));
const isLocaleCode = Schema.is(LocaleCode);

const isImportable = (offered: ReadonlyArray<string>, specifier: string) =>
  NodeModule.isBuiltin(specifier) ||
  specifier.startsWith("./") ||
  specifier.startsWith("../") ||
  [...IMPORTABLE, ...offered].some(
    (name) => specifier === name || specifier.startsWith(`${name}/`),
  );

const packageName = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a view does not parse. It is compiled and never run. */
const viewSyntax = (source: string) => {
  try {
    void new NodeVM.Script(`(function (require, module, exports) {${source}\n})`, {
      filename: "view.js",
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const line = /^view\.js:(\d+)/.exec(error.stack ?? "")?.[1];
    return { message: String(error), ...(line === undefined ? {} : { line: Number(line) }) };
  }
};

/**
 * Finds the problems an agent can act on in the extension at `root`: its
 * manifest, a `.git` inside it, what it pulls in, its types against the SDK,
 * and whether it activates. Activation runs apart from the live version.
 */
export const check = Effect.fnUntraced(function* (id: string, root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extensions = yield* Extensions.Extensions;
  const problems: Array<Problem> = [];
  const realRoot = yield* fs.realPath(root);
  const isInside = (folder: string, file: string) => file.startsWith(`${folder}${path.sep}`);
  /** The extension's own file at `file`, under the path the agent knows it by. */
  const own = (file: string) => {
    const folder = [realRoot, root].find((candidate) => isInside(candidate, file));
    if (folder === undefined) return undefined;
    const relative = path.relative(folder, file);
    return relative.split(path.sep).includes("node_modules")
      ? undefined
      : path.join(root, relative);
  };

  const manifestFile = path.join(root, "extension.json");
  const manifest = yield* fs.readFileString(manifestFile).pipe(
    Effect.mapError(() => "extension.json is missing."),
    Effect.flatMap((text) =>
      decodeManifest(text).pipe(
        Effect.mapError((error) => `extension.json is invalid: ${firstLine(error.message)}`),
      ),
    ),
    Effect.result,
  );
  if (manifest._tag === "Failure") problems.push({ file: manifestFile, message: manifest.failure });
  const entry = path.resolve(
    root,
    (manifest._tag === "Success" ? manifest.success.entry : undefined) ?? "src/index.ts",
  );

  const offered: Array<string> = [];
  for (const { source, directory } of extensions.sources) {
    if (source !== "builtin") continue;
    for (const folder of yield* fs.readDirectory(directory)) {
      const builtIn = yield* fs
        .readFileString(path.join(directory, folder, "extension.json"))
        .pipe(Effect.flatMap(decodeManifest), Effect.option);
      if (builtIn._tag === "Some") offered.push(...(builtIn.value.offers ?? []));
    }
  }
  const IMPORT_RULE = importRule(offered);

  const entries = yield* fs.readDirectory(root, { recursive: true });
  for (const relative of entries.toSorted()) {
    const segments = relative.split(path.sep);
    if (segments.at(-1) !== ".git" || segments.includes("node_modules")) continue;
    problems.push({
      file: path.join(root, relative),
      message:
        "An extension cannot hold a Git repository: the space's repository records its files. Remove this .git.",
    });
  }

  const localesFolder = path.join(root, "locales");
  const hasLocales = yield* fs.stat(localesFolder).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (hasLocales) {
    const localeNames = yield* fs
      .readDirectory(localesFolder)
      .pipe(Effect.catch(() => Effect.succeed<Array<string>>([])));
    let hasEnglish = false;
    for (const name of localeNames.toSorted()) {
      if (name.startsWith(".")) continue;
      const file = path.join(localesFolder, name);
      if (!name.endsWith(".json")) {
        problems.push({ file, message: "Locale catalogs must be .json files." });
        continue;
      }
      const code = name.slice(0, -5);
      if (!isLocaleCode(code)) {
        problems.push({ file, message: `${name} is not a valid locale code.` });
        continue;
      }
      if (code === "en") hasEnglish = true;
      const parsed = yield* fs.readFileString(file).pipe(
        Effect.mapError((error) => `Could not read ${name}: ${error.message}`),
        Effect.flatMap((text) =>
          decodeLocaleCatalog(text).pipe(
            Effect.mapError(
              () => "A locale catalog must be a flat JSON object mapping keys to strings.",
            ),
          ),
        ),
        Effect.result,
      );
      if (parsed._tag === "Failure") {
        problems.push({ file, message: parsed.failure });
      }
    }
    if (!hasEnglish) {
      problems.push({
        file: path.join(localesFolder, "en.json"),
        message: "locales/en.json is required as the baseline catalog.",
      });
    }
  }

  const validAsset = Effect.fnUntraced(function* (file: string, limit: number) {
    const resolved = yield* Effect.all([fs.realPath(root), fs.realPath(file), fs.stat(file)]).pipe(
      Effect.option,
    );
    if (resolved._tag === "None" || !resolved.value[1].startsWith(resolved.value[0] + path.sep)) {
      problems.push({
        file,
        message: "Extension assets must be files inside the extension folder.",
      });
      return false;
    }
    if (resolved.value[2].type !== "File" || resolved.value[2].size > BigInt(limit)) {
      problems.push({ file, message: `Expected a file of at most ${limit} bytes.` });
      return false;
    }
    return true;
  });
  const iconsFolder = path.join(root, "icons");
  const hasIcons = yield* fs.stat(iconsFolder).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (hasIcons) {
    const iconNames = yield* fs
      .readDirectory(iconsFolder)
      .pipe(Effect.catch(() => Effect.succeed<Array<string>>([])));
    for (const name of iconNames.toSorted()) {
      if (name.startsWith(".")) continue;
      const file = path.join(iconsFolder, name);
      if (!name.endsWith(".svg")) {
        problems.push({ file, message: "Extension icons must be .svg files." });
        continue;
      }
      const stem = name.slice(0, -4);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(stem)) {
        problems.push({ file, message: `${name} must use a lowercase kebab-case filename.` });
        continue;
      }
      if (!(yield* validAsset(file, 64 * 1024))) continue;
      const svg = yield* fs.readFileString(file).pipe(
        Effect.mapError((error) => `Could not read ${name}: ${error.message}`),
        Effect.result,
      );
      if (svg._tag === "Failure") {
        problems.push({ file, message: svg.failure });
      } else if (!svg.success.includes("<svg")) {
        problems.push({ file, message: `${name} must contain an <svg> element.` });
      }
    }
  }

  if (manifest._tag === "Success" && manifest.success.views !== undefined) {
    const resolvedRoot = path.resolve(root);
    const seen = new Set<string>();
    for (const view of manifest.success.views) {
      const viewId = view.id.trim();
      const viewEntry = view.entry.trim();
      if (!viewId.startsWith(id + ".") || seen.has(viewId)) {
        problems.push({
          file: manifestFile,
          message: `Duplicate or unqualified view id "${view.id}".`,
        });
        continue;
      }
      seen.add(viewId);
      const viewFile = path.resolve(resolvedRoot, viewEntry);
      if (
        !viewFile.startsWith(path.join(resolvedRoot, "views") + path.sep) ||
        !viewFile.endsWith(".js")
      ) {
        problems.push({
          file: manifestFile,
          message: `View "${viewId}" entry "${viewEntry}" must be a .js file inside the extension.`,
        });
        continue;
      }
      if (!(yield* fs.exists(viewFile))) {
        problems.push({
          file: viewFile,
          message: `View "${viewId}" entry "${viewEntry}" does not exist.`,
        });
      } else if (yield* validAsset(viewFile, 256 * 1024)) {
        const problem = viewSyntax(yield* fs.readFileString(viewFile));
        if (problem !== undefined) problems.push({ file: viewFile, ...problem });
      }
    }
  }

  const packageFolders: Array<string> = [];
  const types = new Set([...IMPORTABLE, "@types/node", ...offered.map(packageName)]);
  for (const name of types) {
    for (let directory = root; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, "node_modules", name);
      if (yield* fs.exists(candidate)) {
        packageFolders.push(yield* fs.realPath(candidate));
        break;
      }
      if (directory === path.dirname(directory)) break;
    }
  }

  const { command, args } = extensions.typechecker;
  const typecheck = yield* run(command, [...args, ...COMPILER_OPTIONS, entry], { cwd: root }).pipe(
    Effect.timeoutOrElse({
      duration: TYPECHECK_LIMIT,
      orElse: () =>
        Effect.fail(
          new Command.Failure({
            reason: `The type checker did not finish checking ${id} within ${TYPECHECK_LIMIT}. If the machine is busy, run extensions.check again; if not, look for a file in the extension that never ends, such as a named pipe.`,
          }),
        ),
    }),
  );
  const pulledIn = new Map<string, { library: boolean; by: Array<[string, string]> }>();
  let current: { library: boolean; by: Array<[string, string]> } | undefined;
  let diagnostics = 0;
  for (const line of typecheck.stdout.split("\n")) {
    const diagnostic = DIAGNOSTIC.exec(line);
    if (diagnostic !== null) {
      diagnostics += 1;
      const file = own(path.resolve(realRoot, diagnostic[1] ?? ""));
      if (file === undefined) continue;
      const message = diagnostic[3] ?? "";
      const missing = MODULE_NOT_FOUND.exec(message)?.[1];
      problems.push({
        file,
        line: Number(diagnostic[2]),
        message:
          missing === undefined || isImportable(offered, missing)
            ? message
            : `Imports "${missing}". ${IMPORT_RULE}`,
      });
    } else if (/^\S/.test(line)) {
      current = { library: false, by: [] };
      pulledIn.set(path.resolve(realRoot, line), current);
    } else if (current !== undefined) {
      const reason = PULLED_IN_BY.exec(line);
      if (reason !== null)
        current.by.push([reason[2] ?? "", path.resolve(realRoot, reason[3] ?? "")]);
      if (LIBRARY.test(line)) current.library = true;
    }
  }
  for (const [file, { library, by }] of pulledIn) {
    if (library) continue;
    const inPackage = packageFolders.some((folder) => isInside(folder, file));
    const ownFile = inPackage ? undefined : own(file);
    if (ownFile !== undefined) {
      if (DECLARATION_FILE.test(file)) {
        problems.push({
          file: ownFile,
          message: `An extension cannot declare modules or types in a declaration file. ${IMPORT_RULE}`,
        });
      }
      continue;
    }
    for (const [specifier, importer] of by) {
      const importerFile = own(importer);
      if (importerFile !== undefined && !(inPackage && isImportable(offered, specifier))) {
        problems.push({ file: importerFile, message: `Imports "${specifier}". ${IMPORT_RULE}` });
      }
    }
  }
  if (typecheck.exitCode !== 0 && diagnostics === 0) {
    problems.push({
      file: entry,
      message: firstLine(typecheck.stdout || typecheck.stderr) || "The type checker failed.",
    });
  }

  if (manifest._tag === "Success") {
    const activation = yield* Effect.result(extensions.tryActivate(id, root));
    if (activation._tag === "Failure") {
      const { reason } = activation.failure;
      const frame = new RegExp(
        `${escape(realRoot)}/([^\\s?:)]+)(?:\\?[^\\s:)]*)?:(\\d+):\\d+`,
      ).exec(reason);
      problems.push(
        frame === null
          ? { file: entry, message: firstLine(reason) }
          : {
              file: path.join(root, frame[1] ?? ""),
              line: Number(frame[2]),
              message: firstLine(reason),
            },
      );
    }
  }

  return problems;
});
