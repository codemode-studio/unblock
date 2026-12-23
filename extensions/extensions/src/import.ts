import { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const ImportKind = Schema.Literals(["folder", "git", "github"]);
export const GitProtocol = Schema.Literals(["https", "ssh"]);
export type GitProtocol = typeof GitProtocol.Type;

const githubRepository = /^([a-z0-9][a-z0-9-]{0,38})\/([\w.-]+?)(?:\.git)?$/i;
const githubUrl = /^https:\/\/github\.com\/([^/]+\/[^/]+?)\/?$/i;
const scpCandidate = /^[^@/\s]+@[^@/\s]+:/;
const scpPassword = /^[^@:/\s]+:[^@/\s]*@[^@/\s]+:/;
const scpUrl = /^([^@:/\s]+)@(\[[^\]@/\s]+\]|[^@:/\s[\]]+):(.*)$/;
const sshUser = /^[a-z0-9_][a-z0-9._+-]*$/i;
const hostName = /^[a-z0-9][a-z0-9._-]*$/i;
const pathSegment = /^[a-z0-9._+-]+$/i;
const sshHomeSegment = /^~(?:[a-z0-9_][a-z0-9._-]*)?$/i;
const invalidGitUrl =
  "Enter an HTTPS or SSH Git URL, like https://host/team/repo.git or git@host:team/repo.git.";
/** A branch or tag name Git accepts that cannot read as an option or another kind of revision. */
const refName = /^(?![-/.])(?!.*(?:\.\.|\/\/|\/\.|@\{))[^\s\p{Cc}~^:?*[\\]{1,200}(?<![/.])$/u;
const fail = (reason: string) => new Command.Failure({ reason });
const manifest = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionManifest));
const isId = Schema.is(ExtensionId);

const isValidHost = (host: string) => {
  if (host.startsWith("[") && host.endsWith("]")) {
    return (
      /^\[[0-9a-f:.]+\]$/i.test(host) && URL.parse(`ssh://${host}`)?.hostname === host.toLowerCase()
    );
  }
  return hostName.test(host);
};

const validateSshPath = (rawPath: string) => {
  if (rawPath.startsWith("//") || rawPath.includes("::")) return fail(invalidGitUrl);
  if (/[?#]/.test(rawPath)) return fail("Remove the query or fragment from the URL.");
  const cleanPath = rawPath.replace(/\/+$/, "");
  const relative = cleanPath.replace(/^\/+/, "");
  if (!relative) return fail("Include the repository path in the URL.");
  if (cleanPath.startsWith("-") || relative.startsWith("-")) return fail(invalidGitUrl);
  const segments = relative.split("/");
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    if (segment === "" || segment === "." || segment === "..") return fail(invalidGitUrl);
    if (index === 0 && sshHomeSegment.test(segment)) continue;
    if (!pathSegment.test(segment)) return fail(invalidGitUrl);
  }
  const repository = relative.replace(/\.git$/i, "");
  const name = repository.split("/").at(-1);
  if (!name) return fail("Include the repository path in the URL.");
  return { cleanPath, repository, name };
};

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
    protocol: "https" as const,
  };
});

const fromGit = Effect.fnUntraced(function* (source: string) {
  if (source === "" || source.startsWith("-") || /\p{Cc}/u.test(source)) {
    return yield* fail(invalidGitUrl);
  }
  if (!source.includes("://") && scpPassword.test(source)) {
    return yield* fail("Remove the password from the SSH URL. Use an SSH key instead.");
  }
  const scp = source.includes("://") ? null : scpUrl.exec(source);
  if (scp) {
    const [, user = "", host = "", rawPath = ""] = scp;
    if (!sshUser.test(user) || !isValidHost(host)) return yield* fail(invalidGitUrl);
    const parsed = validateSshPath(rawPath);
    if (parsed instanceof Command.Failure) return yield* parsed;
    return {
      id: yield* idFrom(parsed.name),
      title: `Import ${host}/${parsed.repository} from Git`,
      url: `${user}@${host}:${parsed.cleanPath}`,
      protocol: "ssh" as const,
    };
  }
  const url = URL.parse(source);
  if (!url) return yield* fail(invalidGitUrl);
  if (url.protocol !== "https:" && url.protocol !== "ssh:") {
    return yield* fail("Only HTTPS and SSH Git URLs are supported.");
  }
  const prefix = `${url.protocol}//`;
  if (!source.toLowerCase().startsWith(prefix)) return yield* fail(invalidGitUrl);
  const afterScheme = source.slice(prefix.length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const rawPath =
    authorityEnd !== -1 && afterScheme[authorityEnd] === "/" ? afterScheme.slice(authorityEnd) : "";
  if (url.protocol === "https:") {
    if (url.username || url.password || authority.includes("@")) {
      return yield* fail(
        "Remove the username or token from the URL. Use SSH or a public HTTPS URL instead.",
      );
    }
    if (!isValidHost(url.hostname)) return yield* fail(invalidGitUrl);
    if (url.search || url.hash || /[?#]/.test(source)) {
      return yield* fail("Remove the query or fragment from the URL.");
    }
    const path = url.pathname.replace(/\/+$/, "");
    const repository = path.replace(/\.git$/i, "");
    const name = repository.split("/").at(-1);
    if (!name) return yield* fail("Include the repository path in the URL.");
    return {
      id: yield* idFrom(name),
      title: `Import ${url.host}${repository} from Git`,
      url: `${url.origin}${path}`,
      protocol: "https" as const,
    };
  }
  if (authority.includes("@")) {
    const userinfo = authority.slice(0, authority.lastIndexOf("@"));
    if (userinfo.includes(":") || url.password) {
      return yield* fail("Remove the password from the SSH URL. Use an SSH key instead.");
    }
    if (!sshUser.test(userinfo)) return yield* fail(invalidGitUrl);
  }
  if (!isValidHost(url.hostname)) return yield* fail(invalidGitUrl);
  if (url.search || url.hash || /[?#]/.test(source)) {
    return yield* fail("Remove the query or fragment from the URL.");
  }
  const parsed = validateSshPath(rawPath);
  if (parsed instanceof Command.Failure) return yield* parsed;
  const userPrefix = url.username ? `${url.username}@` : "";
  return {
    id: yield* idFrom(parsed.name),
    title: `Import ${url.host}/${parsed.repository} from Git`,
    url: `ssh://${userPrefix}${url.host}${parsed.cleanPath}`,
    protocol: "ssh" as const,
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
      if (URL.canParse(source) || scpCandidate.test(source)) return yield* fromGit(source);
      return yield* fail("Enter an absolute folder path or an HTTPS or SSH Git URL.");
  }
});

export const importRef = (ref: string | undefined) => {
  const name = ref?.trim();
  if (!name) return Effect.succeed(undefined);
  return refName.test(name)
    ? Effect.succeed(name)
    : Effect.fail(fail("Enter the name of a branch or tag, like main or v1.2.0."));
};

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
