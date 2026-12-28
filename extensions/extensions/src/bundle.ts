import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The files of one version of an extension, as one text that is the same wherever they are. */
export interface File {
  readonly path: string;
  readonly isProgram: boolean;
  readonly bytes: Uint8Array;
}

const MOST = 8 * 1024 * 1024;
const KEPT = 200 * 1024 * 1024;
const SETTINGS = "settings.json";
const Bundle = Schema.fromJsonString(
  Schema.Array(Schema.Tuple([Schema.String, Schema.Boolean, Schema.String])),
);
const TOKENS =
  /\b(?:gh[oprsu]_[A-Za-z0-9]{36}|github_pat_\w{40}|glpat-[\w-]{20}|npm_[A-Za-z0-9]{36}|sk-(?=[\w-]*\d)[\w-]{30}|xox[abeoprs]-[\w-]{20}|AKIA[A-Z0-9]{16}|AIza[\w-]{35})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

const byPath = (a: File, b: File) => (a.path < b.path ? -1 : 1);
const written = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`);

export const hashOf = (bytes: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export const pack = (files: ReadonlyArray<File>): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify(
      files
        .toSorted(byPath)
        .map((file) => [file.path, file.isProgram, Buffer.from(file.bytes).toString("base64")]),
    ),
  );

/** A path inside the extension on every system, and never in a repository of its own. */
const isInside = (path: string) =>
  !/[\\\0:]/.test(path) &&
  path.split("/").every((part) => !["", ".", ".."].includes(part) && !/^\.git$/i.test(part));

export const unpack = (bytes: Uint8Array): ReadonlyArray<File> | undefined => {
  const all = Schema.decodeUnknownOption(Bundle)(new TextDecoder().decode(bytes));
  if (Option.isNone(all) || !all.value.every(([path]) => isInside(path))) return undefined;
  return all.value.map(([path, isProgram, text]) => ({
    path,
    isProgram,
    bytes: Buffer.from(text, "base64"),
  }));
};

export const tooLarge = (files: ReadonlyArray<File>) =>
  files.reduce((size, { bytes }) => size + bytes.length, 0) > MOST
    ? `Its files take more than ${MOST / 1024 / 1024} MB, the most that syncs. Take out what it doesn't need and record the change.`
    : undefined;

/**
 * What to drop, oldest first, to stay under what kept files may take, and the room that is left
 * for more. Those that are needed always stay, however little room that leaves.
 */
export const tidy = (
  all: ReadonlyArray<{ readonly name: string; readonly size: number; readonly at: number }>,
  needed: ReadonlySet<string>,
) => {
  const room = all.reduce((left, { name, size }) => (needed.has(name) ? left - size : left), KEPT);
  let left = room;
  const drop: Array<string> = [];
  for (const { name, size } of all.toSorted((a, b) => b.at - a.at)) {
    if (needed.has(name)) continue;
    if (size > left) drop.push(name);
    else left -= size;
  }
  return { drop, room };
};

/** Why these files can't leave this computer, apart from the secrets the kernel keeps. */
export const problemWith = (files: ReadonlyArray<File>) => {
  const large = tooLarge(files);
  if (large !== undefined) return large;
  const outside = files.find(({ path }) => !isInside(path));
  if (outside !== undefined)
    return `Other computers can't have a file named ${outside.path}. Rename it and record the change.`;
  const leaking = files.find(({ bytes }) => TOKENS.test(Buffer.from(bytes).toString()));
  return leaking && secretIn(leaking);
};

export const secretIn = ({ path }: File) =>
  `${path} has a secret in it, so it stays on this computer. Take the secret out and record the change.`;

export const settingsOf = (files: ReadonlyArray<File>): Record<string, unknown> => {
  const file = files.find(({ path }) => path === SETTINGS);
  if (file === undefined) return {};
  try {
    const settings: unknown = JSON.parse(Buffer.from(file.bytes).toString());
    return Predicate.isObject(settings) ? { ...settings } : {};
  } catch {
    return {};
  }
};

/** The files with another `project` in their settings.json, written as workflows.add writes it. */
export const withProject = (files: ReadonlyArray<File>, project: unknown) =>
  files.map((file) =>
    file.path === SETTINGS ? { ...file, bytes: written({ ...settingsOf(files), project }) } : file,
  );

/** The repository a workflow that is on its way names in place of its project's folder. */
export const repositoryOf = (files: ReadonlyArray<File>) => {
  const { project } = settingsOf(files);
  return Predicate.isObject(project) && typeof project["repository"] === "string"
    ? project["repository"]
    : undefined;
};

export const nameOf = (files: ReadonlyArray<File>) => {
  const file = files.find(({ path }) => path === "extension.json");
  if (file === undefined) return undefined;
  try {
    const { name } = Object(JSON.parse(Buffer.from(file.bytes).toString()));
    return typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
};

/** Writes the files into `folder`, new, and refuses two that are one file here. */
export const writeInto = async (folder: string, files: ReadonlyArray<File>) => {
  await NodeFS.rm(folder, { recursive: true, force: true });
  await NodeFS.mkdir(folder, { recursive: true });
  for (const { path, isProgram, bytes } of files) {
    const target = NodePath.join(folder, ...path.split("/"));
    await NodeFS.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFS.writeFile(target, bytes, { flag: "wx", mode: isProgram ? 0o755 : 0o644 });
  }
};

/** The files in `folder`, made by `stageImport`, which leaves only plain files and folders. */
export const readFrom = async (folder: string): Promise<ReadonlyArray<File>> => {
  const entries = await NodeFS.readdir(folder, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const file = NodePath.join(entry.parentPath, entry.name);
        const { mode } = await NodeFS.stat(file);
        return {
          path: NodePath.relative(folder, file).split(NodePath.sep).join("/"),
          isProgram: (mode & 0o111) !== 0,
          bytes: await NodeFS.readFile(file),
        };
      }),
  );
};
