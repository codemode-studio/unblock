import { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const ImportKind = Schema.Literals(["folder", "git", "github"]);

const githubRepository = /^([a-z0-9][a-z0-9-]{0,38})\/([\w.-]+?)(?:\.git)?$/i;
const githubUrl = /^https:\/\/github\.com\/([^/]+\/[^/]+?)\/?$/i;
const fail = (reason: string) => new Command.Failure({ reason });
const manifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));
const isId = Schema.is(ExtensionId);

const idFrom = (name: string) => {
  const id = name.toLowerCase();
  return isId(id)
    ? Effect.succeed(id)
    : Effect.fail(
        fail(
          "The repository or folder name must start with a letter and contain only letters, numbers and hyphens.",
        ),
      );
};

const fromFolder = Effect.fnUntraced(function* (source: string) {
  const path = yield* Path.Path;
  if (!path.isAbsolute(source)) return yield* fail("Enter an absolute folder path.");
  const id = yield* idFrom(path.basename(source));
  return { id, title: `Import ${id}`, folder: path.resolve(source) };
});

const fromGitHub = Effect.fnUntraced(function* (source: string) {
  const match = githubRepository.exec(githubUrl.exec(source)?.[1] ?? source);
  if (!match?.[1] || !match[2]) {
    return yield* fail("Enter a GitHub repository as owner/repo or https://github.com/owner/repo.");
  }
  const repository = `${match[1]}/${match[2]}`;
  return {
    id: yield* idFrom(match[2]),
    title: `Import ${repository} from GitHub`,
    url: `https://github.com/${repository}.git`,
  };
});

const fromGit = Effect.fnUntraced(function* (source: string) {
  const url = URL.parse(source);
  if (!url) return yield* fail("Enter an HTTPS Git URL, like https://host/team/repo.git.");
  if (url.protocol !== "https:") return yield* fail("Only HTTPS Git URLs are supported.");
  if (url.username || url.password) {
    return yield* fail(
      "Remove the username or token from the URL. Only public repositories are supported.",
    );
  }
  if (url.search || url.hash) return yield* fail("Remove the query or fragment from the URL.");
  const path = url.pathname.replace(/\/+$/, "");
  const repository = path.replace(/\.git$/i, "");
  const name = repository.split("/").at(-1);
  if (!name) return yield* fail("Include the repository path in the URL.");
  return {
    id: yield* idFrom(name),
    title: `Import ${url.host}${repository} from Git`,
    url: `${url.origin}${path}`,
  };
});

export const importSource = Effect.fnUntraced(function* (
  input: string,
  kind?: typeof ImportKind.Type,
) {
  const path = yield* Path.Path;
  const source = input.trim();
  switch (kind) {
    case "folder":
      return yield* fromFolder(source);
    case "git":
      return yield* fromGit(source);
    case "github":
      return yield* fromGitHub(source);
    case undefined:
      if (path.isAbsolute(source)) return yield* fromFolder(source);
      if (githubUrl.test(source)) return yield* fromGitHub(source);
      if (URL.canParse(source)) return yield* fromGit(source);
      return yield* fail("Enter an absolute folder path or an HTTPS Git URL.");
  }
});

export const stageImport = Effect.fnUntraced(function* (source: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs
    .lstat(source)
    .pipe(Effect.mapError(() => fail("Couldn’t open the extension folder.")));
  if (root.type !== "Directory")
    return yield* fail("Choose an extension folder. Files and symbolic links aren’t supported.");
  const config = yield* fs.lstat(path.join(source, "extension.json")).pipe(Effect.option);
  if (config._tag === "None" || config.value.type !== "File") {
    return yield* fail("Choose the folder or repository that contains extension.json.");
  }
  const files = new Set<string>();
  const folders = [""];
  let bytes = 0n;
  let count = 0;
  for (const folder of folders) {
    let created = false;
    for (const name of yield* fs.readDirectory(path.join(source, folder))) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const relative = path.join(folder, name);
      const from = path.join(source, relative);
      const info = yield* fs.lstat(from);
      count++;
      if (info.type === "File") bytes += info.size;
      if (count > 4096 || bytes > 32n * 1024n * 1024n) {
        return yield* fail("Choose an extension with at most 4,096 entries and 32 MB of files.");
      }
      if (info.type === "Directory") {
        folders.push(relative);
      } else if (info.type === "File") {
        if (!created) {
          yield* fs.makeDirectory(path.join(target, folder), { recursive: true });
          created = true;
        }
        yield* fs.copyFile(from, path.join(target, relative));
        files.add(relative);
      } else {
        return yield* fail(
          "Extensions can only contain regular files and folders. Remove symbolic links and special files first.",
        );
      }
    }
  }
  const info = yield* fs.readFileString(path.join(target, "extension.json")).pipe(
    Effect.flatMap(manifest),
    Effect.mapError(() =>
      fail("The extension needs a valid extension.json with a name and version."),
    ),
  );
  for (const entry of [
    info.entry ?? "src/index.ts",
    ...(info.views ?? []).map((view) => view.entry),
  ]) {
    if (!files.has(path.normalize(entry)))
      return yield* fail("Each extension entry must point to a file inside its folder.");
  }
});
